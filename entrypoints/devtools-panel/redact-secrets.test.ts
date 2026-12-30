/**
 * Secrets planted in catalogs and track content, looked for in every trace that
 * leaves the panel redacted: shared under each choice of its two switches, or
 * exported without payloads.
 */

import { gunzipSync, gzipSync } from 'node:zlib'
import { readMoqtrace, type Trace, type TraceEvent, writeMoqtrace } from '@moqtap/trace'
import { describe, expect, it } from 'vitest'
import type { LibraryClient } from '@/src/account/library'
import { exportedTrace } from './export-trace'
import { type CatalogTracks, redactTrace, type ShareContent } from './redact-trace'
import { shareTrace } from './share-trace'

const enc = new TextEncoder()
const KEY = 'KeyMark'
const CREDENTIAL = 'CredMark'
const HEADER = 'HeadMark'

const CONTENTS: ShareContent[] = [false, true].flatMap((payloads) =>
  [false, true].map((auth) => ({ payloads, auth })),
)

const url = `https://u:${CREDENTIAL}@h.example/p?t=${CREDENTIAL}#${CREDENTIAL}`
const entry = {
  name: 'v',
  packaging: 'cmaf',
  isLive: true,
  trackBaseKey: KEY,
  token: CREDENTIAL,
  authInfo: { cat: CREDENTIAL },
  connectionUri: url,
  connectionURI: url,
}
const contentProtections = [
  { refID: '1', drmSystem: { laURL: { url }, certURL: { url }, authzURL: { url } } },
]

/** A catalog and a delta of each draft, with the protections before the tracks and after */
const DOCUMENTS: object[] = [
  ...[1, '1', 'draft-01', 'draft-02', 'draft-03'].flatMap((version) => [
    { version, contentProtections, tracks: [entry] },
    { version, tracks: [entry], contentProtections },
  ]),
  { deltaUpdate: true, addTracks: [entry], cloneTracks: [entry] },
  { deltaUpdate: [{ op: 'add', tracks: [entry] }], contentProtections },
  { generatedAt: 1, contentProtections, deltaUpdate: [{ op: 'update', tracks: [entry] }] },
]

type Place = 'object' | 'stream' | 'error'

/** A trace holding `bytes` as an object of alias 9, as a stream that does not frame, or behind an error */
function holding(bytes: Uint8Array, place: Place): Trace {
  const at = { streamId: 6n, groupId: 0n, objectId: 0n }
  const payload = { type: 'object-payload', ...at, size: bytes.length, payload: bytes }
  const media = { streamId: 6n, groupId: 0n, objectId: 1n }
  const events = [
    { type: 'stream-opened', streamId: 6n, direction: 1, streamType: 0, trackAlias: 9n },
    ...(place === 'object'
      ? [{ type: 'object-header', ...at, publisherPriority: 0, objectStatus: 0 }, payload]
      : place === 'stream'
        ? [payload]
        : [
            { type: 'object-header', ...media, publisherPriority: 0, objectStatus: 0 },
            { type: 'object-payload', ...media, size: 1, payload: new Uint8Array([1]) },
            { type: 'error', streamId: 6n, errorCode: 0, reason: 'x', raw: bytes },
          ]),
  ]
  return {
    header: {
      protocol: 'moq-transport-22',
      perspective: 'observer',
      detail: 'headers+data',
      startTime: 0,
    },
    events: events.map((e, seq) => ({ ...e, seq, timestamp: 0 }) as unknown as TraceEvent),
  }
}

/** Every byte string and text of a trace, decompressed where it is gzip */
function textOf(trace: Trace): string {
  const parts: string[] = []
  const walk = (v: unknown): void => {
    if (v instanceof Uint8Array) {
      parts.push(Buffer.from(v).toString('latin1').replaceAll('\0', ''))
      if (v[0] === 0x1f && v[1] === 0x8b) {
        try {
          parts.push(gunzipSync(v).toString('latin1'))
        } catch {
          parts.push('damaged gzip')
        }
      }
    } else if (typeof v === 'string') {
      parts.push(v)
      if (/^(?:[0-9a-f]{2})+$/.test(v)) parts.push(Buffer.from(v, 'hex').toString('latin1'))
    } else if (v !== null && typeof v === 'object') Object.values(v).forEach(walk)
  }
  walk(trace.events)
  return parts.join('\n')
}

const KNOWN: CatalogTracks = { aliases: new Set([9n]), requests: new Set() }

async function leaks(
  bytes: Uint8Array,
  where: string,
  places: readonly Place[] = ['object'],
  known: readonly boolean[] = [false, true],
): Promise<string[]> {
  const out: string[] = []
  for (const place of places) {
    const trace = holding(bytes, place)
    for (const isKnown of known) {
      const catalogs = isKnown ? KNOWN : undefined
      for (const content of CONTENTS) {
        const text = textOf(await redactTrace(trace, content, '22', new Set(), catalogs))
        const marks = [KEY, ...(content.auth && content.payloads ? [] : [CREDENTIAL])]
        if (marks.some((m) => text.includes(m)) || text.includes('damaged gzip')) {
          out.push(`${where} as ${place}, known ${isKnown}: ${JSON.stringify(content)}`)
        }
      }
      const exported = textOf(await exportedTrace(trace, false, '22', new Set()))
      if (exported.includes(KEY) || exported.includes(CREDENTIAL)) out.push(`${where}, exported`)
    }
  }
  return out
}

const ALL: readonly Place[] = ['object', 'stream', 'error']

describe('secrets of a catalog', () => {
  const texts = DOCUMENTS.map((d) => JSON.stringify(d))

  it('are left out of a whole catalog, plain, compressed or behind framing', async () => {
    const found: string[] = []
    for (const text of texts) {
      const plain = enc.encode(text)
      const wide = new Uint8Array(Buffer.from(text, 'utf16le'))
      const damaged = plain.slice()
      damaged[12] = 0xff
      const forms: Record<string, Uint8Array> = {
        plain,
        wide,
        damaged,
        gzip: new Uint8Array(gzipSync(plain)),
        framed: new Uint8Array([0x10, 9, 0, 0, ...plain]),
        'framed gzip': new Uint8Array([0x10, 9, 0, 0, ...gzipSync(plain)]),
      }
      for (const [form, bytes] of Object.entries(forms)) {
        // An object holds no framing, so gzip inside one is not looked for.
        const places = form === 'framed gzip' ? ALL.slice(1) : ALL
        found.push(...(await leaks(bytes, `${form} ${text.slice(0, 40)}`, places)))
      }
    }
    expect(found).toEqual([])
  }, 60_000)

  it('are left out of a catalog cut off anywhere', async () => {
    const found: string[] = []
    for (const text of texts) {
      for (let end = 1; end < text.length; end += 3) {
        found.push(...(await leaks(enc.encode(text.slice(0, end)), `${end} ${text.slice(0, 40)}`)))
      }
    }
    expect(found).toEqual([])
  }, 60_000)

  it('are left out of a compressed catalog cut off before or after compression', async () => {
    const found: string[] = []
    for (const text of texts) {
      const packed = new Uint8Array(gzipSync(text))
      for (let end = 3; end < packed.length; end += 40) {
        found.push(...(await leaks(packed.slice(0, end), `gzip cut at ${end}`)))
      }
      for (let end = 1; end < text.length; end += 60) {
        const cut = new Uint8Array(gzipSync(text.slice(0, end)))
        found.push(...(await leaks(cut, `cut at ${end}, gzip`)))
      }
    }
    expect(found).toEqual([])
  }, 60_000)

  it('are left out of any piece of a track known to be a catalog', async () => {
    const found: string[] = []
    for (const text of texts) {
      for (let from = 1; from < text.length; from += 9) {
        found.push(...(await leaks(enc.encode(text.slice(from)), `from ${from}`, ALL, [true])))
      }
    }
    // Compressed in a way MSF does not define
    const other = new Uint8Array([0x0b, 0x02, ...enc.encode(KEY)])
    found.push(...(await leaks(other, 'other compression', ALL, [true])))
    expect(found).toEqual([])
  }, 60_000)

  it('leave the rest of a catalog, and media that looks like a bracket, in place', async () => {
    const text = JSON.stringify(DOCUMENTS[0])
    const content = { payloads: true, auth: false }
    const kept = async (bytes: Uint8Array, catalogs?: CatalogTracks) =>
      (await redactTrace(holding(bytes, 'object'), content, '22', new Set(), catalogs)).events.some(
        (e) => e.type === 'object-payload',
      )
    expect(await kept(enc.encode(text), KNOWN)).toBe(true)
    expect(await kept(new Uint8Array(gzipSync(text)), KNOWN)).toBe(true)
    expect(await kept(new Uint8Array([0x7b, 0x9a, 0x01, 0xff, 0x22]))).toBe(true)
    expect(await kept(new Uint8Array([0x5b, 0x31, 0x01, 0xff, 0x22]))).toBe(true)
    expect(await kept(new Uint8Array([0x5b, 0x31, 0x01, 0xff, 0x22]), KNOWN)).toBe(false)
  })
})

describe('payloads that are not catalogs', () => {
  const OFF = { payloads: true, auth: false }
  const ON = { payloads: true, auth: true }
  const packed = (text: string) => new Uint8Array(gzipSync(text))

  /** The payload as it leaves, decompressed; null when it is dropped */
  async function sent(bytes: Uint8Array, content: ShareContent): Promise<string | null> {
    const out = await redactTrace(holding(bytes, 'object'), content, '22')
    const e = out.events.find((x) => x.type === 'object-payload') as
      | { payload: Uint8Array; size: number }
      | undefined
    if (e === undefined) return null
    expect(e.size).toBe(e.payload.length)
    return new TextDecoder().decode(e.payload[0] === 0x1f ? gunzipSync(e.payload) : e.payload)
  }

  it.each([
    ['a dated log', '[2026-12-30T10:00:00Z] started\n[2026-12-30T10:00:01Z] {"a":1}\n'],
    ['a log with thread ids', '[12] started\n[3] stopped'],
    ['a log with levels', '[test] a\n[fatal] b\n[network] c\n[error] d'],
    ['newline-delimited JSON', '{"a":1}\n{"b":[2]}\r\n\n[3]\n'],
  ])('%s is kept, whatever the switches', async (_what, text) => {
    for (const content of [OFF, ON]) {
      expect(await sent(enc.encode(text), content)).toBe(text)
      expect(await sent(packed(text), content)).toBe(text)
    }
  })

  it('newline-delimited JSON loses its secrets line by line', async () => {
    const line = (o: object) => JSON.stringify(o)
    const text = [{ a: 1 }, { token: CREDENTIAL, trackBaseKey: KEY }, DOCUMENTS[0]!, { b: 2 }]
      .map(line)
      .join('\n')
    for (const bytes of [enc.encode(text), packed(text)]) {
      const off = (await sent(bytes, OFF))!
      expect(off).not.toContain(CREDENTIAL)
      expect(off).not.toContain(KEY)
      expect(off.split('\n').map((l) => Object.keys(JSON.parse(l)))[3]).toEqual(['b'])
      const on = (await sent(bytes, ON))!
      expect(on).toContain(CREDENTIAL)
      expect(on).not.toContain(KEY)
    }
    const found: string[] = []
    for (let end = 1; end < text.length; end += 2) {
      found.push(...(await leaks(enc.encode(text.slice(0, end)), `lines to ${end}`, ALL, [false])))
    }
    expect(found).toEqual([])
  }, 60_000)

  it('with authorization on, only what may hold a content key is dropped', async () => {
    const cut = '{"token":"' + CREDENTIAL + '","tracks":[{"name":"v'
    expect(await sent(enc.encode(cut), ON)).toBe(cut)
    expect(await sent(packed(cut), ON)).toBe(cut)
    expect(await sent(enc.encode(cut), OFF)).toBeNull()
    expect(await sent(enc.encode(`{"tracks":[{"trackBaseKey":"${KEY}`), ON)).toBeNull()
    expect(await sent(enc.encode(`{"a":1}\n{"trackBaseKey":"${KEY}`), ON)).toBeNull()
    // A damaged name may hide one.
    const damaged = enc.encode(`{"trackBaseKey":"${KEY}"}`)
    damaged[4] = 0xff
    expect(await sent(damaged, ON)).toBeNull()
    expect(await sent(packed(cut).slice(0, 40), ON)).toBeNull()
  })

  it('text in doubt is dropped with authorization off', async () => {
    for (const text of ['[1, 2', '["a", ', '{"a": 1', '[{"a":1}, x]', '{"a":1}\n"b"', '{"a":1}\n{"b":']) {
      expect(await sent(enc.encode(text), OFF)).toBeNull()
      expect(await sent(enc.encode(text), ON)).toBe(text)
    }
  })
})

describe('properties that carry content', () => {
  const DRAFTS = Array.from({ length: 17 }, (_, i) => String(i + 7).padStart(2, '0'))
  const hex = (b: Uint8Array) => Buffer.from(b).toString('hex')
  const header = enc.encode(`{"title":"${HEADER}"}`)
  const secret = enc.encode(`{"token":"${HEADER}"}`)
  const cmaf = new Uint8Array([0, 0, 0, 40, ...enc.encode(`ftypcmf2${HEADER}moov`)])
  const avcC = enc.encode(`\u0001d${HEADER}`)

  /** One property as a block: type, length, value */
  const block = (draft: string, type: number, value: Uint8Array) =>
    new Uint8Array([
      // Under 0x80, one byte from draft-17 on; two as a QUIC integer above 63.
      ...(type < 64 || Number(draft) >= 17 ? [type] : [0x40, type]),
      value.length,
      ...value,
    ])

  function trace(draft: string, type: number, value: Uint8Array, asHex: boolean): Trace {
    const own = block(draft, type, value)
    const nested = block(draft, 0x0b, own)
    const field = Number(draft) >= 17 ? 'track_properties' : 'track_extensions'
    const raw = (b: Uint8Array) => (asHex ? hex(b) : b)
    const message = {
      type: 'subscribe_ok',
      [field]: {
        unknown: [{ id: `0x${type.toString(16)}`, length: value.length, raw_hex: hex(value) }],
        immutable_properties: raw(own),
      },
    }
    const object = { groupId: 0n, objectId: 0n, publisherPriority: 0, objectStatus: 0 }
    const datagram = { type: 'stream-opened', streamId: 8n, direction: 1, streamType: 1 }
    const events = [
      { type: 'control', direction: 1, messageType: 4, streamId: 0n, message, raw: own },
      { type: 'stream-opened', streamId: 6n, direction: 1, streamType: 0, trackAlias: 3n },
      { type: 'object-header', streamId: 6n, ...object, properties: own },
      { type: 'object-header', streamId: 6n, ...object, objectId: 1n, properties: nested },
      { ...datagram, headerRaw: new Uint8Array([1, 3, 0, 0, own.length, ...own]) },
      { type: 'object-header', streamId: 8n, ...object, properties: own },
      {
        type: 'object-payload',
        streamId: 6n,
        groupId: 0n,
        objectId: 0n,
        size: 1,
        payload: new Uint8Array([1]),
      },
    ]
    return {
      header: {
        protocol: `moq-transport-${draft}`,
        perspective: 'observer',
        detail: 'full',
        startTime: 0,
      },
      events: events.map((e, seq) => ({ ...e, seq, timestamp: 0 }) as unknown as TraceEvent),
    }
  }

  /** Whether the value is in the trace, for each choice of the switches, then in an export without payloads */
  async function shown(draft: string, type: number, value: Uint8Array): Promise<boolean[][]> {
    return Promise.all(
      [true, false].map(async (asHex) => {
        const t = trace(draft, type, value, asHex)
        const control = new Set([0n])
        const traces = await Promise.all([
          ...CONTENTS.map((content) => redactTrace(t, content, draft, control)),
          exportedTrace(t, false, draft, control),
        ])
        return traces.map((x) => textOf(x).includes(HEADER))
      }),
    )
  }
  const both = (...row: boolean[]) => [row, row]

  it.each(DRAFTS)('go with the payloads: draft-%s', async (draft) => {
    // payloads off, off with auth, on, on with auth, exported without payloads
    expect(await shown(draft, 0x7b, header)).toEqual(both(false, false, true, true, false))
    expect(await shown(draft, 0x0d, cmaf)).toEqual(both(false, false, true, true, false))
    expect(await shown(draft, 0x0f, cmaf)).toEqual(both(false, false, true, true, false))
    expect(await shown(draft, 0x7b, secret)).toEqual(both(false, false, false, true, false))
  })

  it("leave a codec's own configuration and the message around them", async () => {
    expect(await shown('22', 0x0d, avcC)).toEqual(both(true, true, true, true, true))
    const out = await redactTrace(trace('22', 0x7b, header, true), CONTENTS[0]!, '22')
    const message = (out.events[0] as { message?: unknown }).message
    expect(message).toMatchObject({
      type: 'subscribe_ok',
      track_properties: { unknown: [{ id: '0x7b', raw_hex: '00'.repeat(header.length) }] },
    })
  })

  it('drop a property block that does not decode, without payloads', async () => {
    const t = trace('22', 0x7b, header, true)
    const events = t.events.map((e) =>
      e.type === 'object-header' ? { ...e, properties: enc.encode(`\u007f\u007f${HEADER}`) } : e,
    ) as TraceEvent[]
    const out = await redactTrace({ ...t, events }, CONTENTS[0]!, '22')
    expect(textOf(out)).not.toContain(HEADER)
  })
})

it('holds in the bytes uploaded', async () => {
  let bytes = new Uint8Array()
  const library = {
    upload: async (_org: string, b: Uint8Array) => {
      bytes = b.slice()
      return { id: 'T' }
    },
    shareWithOrg: async () => ({}),
  } as unknown as LibraryClient
  const cut = JSON.stringify(DOCUMENTS[0]).slice(0, 150)
  await shareTrace(library, {
    trace: holding(enc.encode(cut), 'object'),
    draft: '22',
    content: { payloads: true, auth: false },
    controlStreams: new Set(),
    catalogs: KNOWN,
    orgId: 'O',
    title: null,
    audience: { kind: 'org' },
  })
  expect(textOf(readMoqtrace(bytes))).not.toContain(CREDENTIAL)
  expect(cut).toContain(CREDENTIAL)
  expect(writeMoqtrace(readMoqtrace(bytes)).length).toBeGreaterThan(0)
})

/** Catalogs, timelines and CMAF headers of MSF-02 and CMSF-02 in the panel */

import { gzipSync } from 'node:zlib'
import type { AnyStream } from '@moqtap/codec'
import { encodeSubgroupStream } from '@moqtap/codec/draft22'
import type { CatalogDraft } from '@moqtap/media/catalog'
import { describe, expect, it } from 'vitest'
import { decodeControlMessage, encodeControlMessage } from '@/src/codec/control-message'
import { catalogTracksOf, locateCatalogStreams, SessionCatalogs, type TrackPackaging, trackKey } from './catalogs'
import { type CmafObjectRecord, SessionCmaf } from './cmaf'
import {
  inflateBudget,
  propertyBytes,
  sessionProperties,
  type TrackProperties,
  unpackPayload,
} from './msf-properties'
import type { StreamObject } from './stream-framing'
import { cmsfDraftOf, readTimelineObject, templateOf, timelineStateOf } from './timelines'
import type { SessionEntry, StreamEntry, TrackEntry } from './use-inspector'

const text = new TextEncoder()
const json = (value: unknown) => text.encode(JSON.stringify(value))

/** MSF_COMPRESSION as an object's property block: type 0x78, then the value */
const compressed = (value: number) => new Uint8Array([0x40, 0x78, value])

function subgroup(alias: number, group: number, payloads: Uint8Array[]) {
  return encodeSubgroupStream({
    type: 'subgroup',
    headerType: 0x10,
    trackAlias: BigInt(alias),
    groupId: BigInt(group),
    subgroupId: 0n,
    publisherPriority: 0,
    objects: payloads.map((payload, i) => ({
      type: 'object',
      byteOffset: 0,
      payloadByteOffset: 0,
      objectId: BigInt(i),
      payloadLength: payload.length,
      payload,
      extensionData: new Uint8Array(0),
    })),
  } as unknown as AnyStream)
}

function track(name: string, alias: number, namespace = 'live'): TrackEntry {
  return {
    subscribeId: String(alias),
    trackAlias: String(alias),
    trackNamespace: [namespace],
    trackName: name,
    fullName: `${namespace} / ${name}`,
    direction: 'tx',
    via: 'subscribe',
    status: 'active',
    colorIndex: 0,
  } as unknown as TrackEntry
}

function session(...tracks: TrackEntry[]) {
  const bytes = new Map<number, Uint8Array>()
  const s = {
    sessionId: 's',
    draft: '22',
    streams: new Map<number, StreamEntry>(),
    datagramGroups: new Map(),
    tracks: new Map(tracks.map((t) => [t.subscribeId, t])),
  } as unknown as SessionEntry
  const put = (streamId: number, alias: number, data: Uint8Array) => {
    bytes.set(streamId, data)
    s.streams.set(streamId, {
      streamId,
      direction: 'rx',
      closed: true,
      finished: true,
      byteCount: data.length,
      chunkCount: 1,
      contentType: 'json',
      trackAlias: alias,
    } as unknown as StreamEntry)
  }
  return { s, bytes, put }
}

function pump(
  reader: SessionCatalogs,
  t: ReturnType<typeof session>,
  properties?: TrackProperties,
): void {
  for (const ref of reader.sync(t.s, properties)) {
    reader.ingest(ref, t.bytes.get(ref.streamId) ?? null, '22')
  }
}

const VIDEO = {
  name: 'v',
  packaging: 'loc',
  isLive: true,
  role: 'video',
  codec: 'avc1.64001f',
  bitrate: 1,
  framerate: 30,
}
const CATALOG = { version: 'draft-02', generatedAt: 1, tracks: [VIDEO] }
const delta = (...deltaUpdate: unknown[]) => ({ generatedAt: 2, deltaUpdate })

describe('MSF-02 catalogs', () => {
  const read = (...objects: unknown[]) => {
    const t = session(track('catalog', 9))
    t.put(1, 9, subgroup(9, 0, objects.map(json)))
    const reader = new SessionCatalogs()
    pump(reader, t)
    return reader.views()[0]!
  }

  it('reads a catalog and its deltas with no problem', () => {
    const view = read(
      CATALOG,
      delta({ op: 'add', tracks: [{ name: 'c', packaging: 'catalog', isLive: true }] }),
      delta({ op: 'update', tracks: [{ parentName: 'v', bitrate: 5 }] }),
    )
    expect(view.objects.map((o) => [o.outcome, o.problems])).toEqual([
      ['applied', []],
      ['applied', []],
      ['applied', []],
    ])
    expect(view.state.candidates).toEqual(['msf-02', 'cmsf-02'])
    expect(view.tracks.map((x) => [x.name, x.bitrate])).toEqual([
      ['v', 5],
      ['c', null],
    ])
  })

  it('gives the problems of a delta under the draft of its catalog', () => {
    const view = read(CATALOG, {
      deltaUpdate: [{ op: 'add', tracks: [{ ...VIDEO, name: 'w', framerate: undefined }] }],
    })
    expect(view.objects[1]!.problems.map((p) => [p.id, p.spec.revision])).toEqual([
      ['catalog.track.framerate.missing', '02'],
      ['catalog.delta.generatedAt.missing', '02'],
    ])
  })

  it('says a later draft is not supported, and blames none of its deltas', () => {
    const view = read(
      { ...CATALOG, version: 'draft-03' },
      delta({ op: 'remove', tracks: [{ name: 'x', y: 1 }] }),
    )
    expect(view.objects.map((o) => o.problems.map((p) => p.id))).toEqual([
      ['catalog.root.version.later'],
      ['catalog.root.version.later'],
    ])
    expect(view.incomplete).toEqual([])
    // Not "Not applied", which blames the publisher.
    expect(view.objects.map((o) => o.outcome)).toEqual(['skipped', 'skipped'])
    // A broken catalog after one of a later draft is still refused.
    const broken = read({ ...CATALOG, version: 'draft-03' }, { version: 'draft-02', tracks: 1 })
    expect(broken.objects.map((o) => o.outcome)).toEqual(['skipped', 'refused'])
  })

  it('names its catalog tracks for sharing', () => {
    const t = session(track('catalog', 9), track('more', 8), track('v', 7))
    expect(catalogTracksOf(t.s)).toEqual({ aliases: new Set([9n]), requests: new Set([9n]) })
  })

  it('reads the catalogs a catalog refers to', () => {
    const t = session(track('catalog', 9), track('more', 8))
    const link = { name: 'more', packaging: 'catalog', isLive: true }
    t.put(1, 9, subgroup(9, 0, [json({ ...CATALOG, tracks: [link] })]))
    t.put(2, 8, subgroup(8, 0, [json(CATALOG)]))
    const reader = new SessionCatalogs()
    pump(reader, t)
    expect(reader.declared()).toEqual(new Set([trackKey('live', 'more')]))
    expect(locateCatalogStreams(t.s, reader.declared())).toHaveLength(2)
    pump(reader, t)
    expect(reader.views().map((v) => [v.name, v.tracks.map((x) => x.name)])).toEqual([
      ['catalog', ['more']],
      ['more', ['v']],
    ])
  })
})

describe('MSF_COMPRESSION', () => {
  const key = trackKey('live', 'catalog')
  const gzip: TrackProperties = new Map([[key, [{ type: 0x78n, value: 1n }]]])
  const packed = new Uint8Array(gzipSync(json(CATALOG)))

  it('decompresses a catalog as its track says, even when that is learnt later', () => {
    const t = session(track('catalog', 9))
    t.put(1, 9, subgroup(9, 0, [packed]))
    const reader = new SessionCatalogs()
    pump(reader, t)
    expect(reader.views()[0]!.objects[0]!.kind).toBe('invalid')
    pump(reader, t, gzip)
    const [view] = reader.views()
    expect(view!.objects).toMatchObject([{ outcome: 'applied', problems: [], size: packed.length }])
    expect(reader.sync(t.s, gzip)).toEqual([])
  })

  it('says why a payload does not decompress', () => {
    const t = session(track('catalog', 9))
    t.put(1, 9, subgroup(9, 0, [json(CATALOG)]))
    const reader = new SessionCatalogs()
    pump(reader, t, gzip)
    expect(reader.views()[0]!.unreadable).toEqual([
      "Object 0 of group 0 can't be read: it is not GZIP.",
    ])
  })

  it('takes the object property over the track property', () => {
    const block = compressed(1)
    const data = new Uint8Array([...block, ...packed])
    const obj = {
      offset: 0,
      objectId: 0,
      propertiesOffset: 0,
      propertiesLength: block.length,
      payloadOffset: block.length,
      payloadLength: packed.length,
    } as StreamObject
    // draft-16 and before write the type as a QUIC variable-length integer.
    expect(unpackPayload(data, obj, '15', { algorithm: 'none' })).toEqual({ bytes: json(CATALOG) })
    data[2] = 2
    expect(unpackPayload(data, obj, '15', { algorithm: 'gzip' })).toEqual({
      reason: 'its MSF_COMPRESSION is 2, which MSF-02 does not define',
    })
  })

  it('stops decompressing payloads that swell once a session has had its share', () => {
    const bomb = new Uint8Array(gzipSync(new Uint8Array(17 * 1024 * 1024)))
    const at = (payload: Uint8Array) =>
      ({ offset: 0, objectId: 0, payloadOffset: 0, payloadLength: payload.length }) as StreamObject
    const budget = inflateBudget()
    const read = (payload: Uint8Array) =>
      unpackPayload(payload, at(payload), '22', { algorithm: 'gzip' }, budget)
    const reasons = Array.from({ length: 6 }, () => (read(bomb) as { reason: string }).reason)
    const over = 'it decompresses to more than 16 MiB'
    const capped = 'it decompresses to over 100 times its size, as others here did'
    expect(reasons).toEqual([over, over, over, over, capped, capped])
    expect(read(packed)).toEqual({ bytes: json(CATALOG) })
  }, 30_000)
})

/** What a catalog of `draft` says of a track */
function described(raw: Record<string, unknown>, draft: CatalogDraft): TrackPackaging {
  const claim = {
    catalog: trackKey('live', 'catalog'),
    catalogName: 'live / catalog',
    track: {
      packaging: null,
      eventType: null,
      depends: [],
      dependsRenderGroups: [],
      initRef: null,
      initData: null,
      initProperty: null,
      maxGrpSapStartingType: null,
      maxObjSapStartingType: null,
      ...raw,
      raw,
    },
    publish: false,
    drafts: [draft],
  }
  return { ...claim, claims: [claim] } as unknown as TrackPackaging
}

describe('MSF-02 timelines', () => {
  it('reads media and event timelines by the rules of MSF-02', () => {
    const media = described({ packaging: 'mediatimeline', dependsRenderGroups: [1] }, 'msf-02')
    const state = timelineStateOf(track('m', 3), trackKey('live', 'm'), media)!
    expect(state).toMatchObject({ kind: 'media', timelineDraft: 'msf-02', dependsGroups: [1] })
    const full = { ...state, objectCount: 0, undecodable: [] }
    expect(readTimelineObject(json([[0, [0, 0], 1]]), full)).toMatchObject({
      kind: 'media',
      problems: [],
    })
    const event = { ...full, kind: 'event' as const }
    expect(readTimelineObject(json([{ L: [0, 0], data: 'x' }]), event)).toMatchObject({
      kind: 'event',
      problems: [],
    })
  })

  it('decompresses a timeline as its track says', () => {
    const timeline = track('m', 3)
    const key = trackKey('live', 'm')
    const packaging = new Map([[key, described({ packaging: 'mediatimeline' }, 'msf-02')]])
    const read = (payload: Uint8Array) => {
      const reader = new SessionCmaf()
      reader.properties = new Map([[key, [{ type: 0x78n, value: 1n }]]])
      reader.draft = '22'
      const obj = { offset: 0, objectId: 0, payloadOffset: 0, payloadLength: payload.length }
      return reader.timelineView('s:1', obj, payload, reader.timelineState(timeline, packaging)!)
    }
    const records = json([[0, [0, 0], 1]])
    expect(read(new Uint8Array(gzipSync(records)))).toMatchObject({ kind: 'media', problems: [] })
    expect(read(records)).toEqual({ kind: 'invalid', problems: [], reason: 'it is not GZIP' })
  })

  it('reads a template, and names CMSF-02', () => {
    const p = described({ packaging: 'loc', template: [0, 2000, [0, 0], [1, 0], 0, 2000] }, 'cmsf-02')
    expect(templateOf(p)).toMatchObject({ problems: [] })
    expect(templateOf(p)?.template).not.toBeNull()
    expect(cmsfDraftOf(p)).toBe('cmsf-02')
  })
})

const hex = (h: string) => new Uint8Array(Buffer.from(h, 'hex'))

// @moqtap/test-vectors, cmsf/draft01/objects: a header with track_ID 1, and an
// Object of it whose first sample is a sync sample.
const HEADER = hex(
  '0000001866747970636d663200000000636d663269736f36000001e56d6f6f760000006c6d766864000000000000000000000000000003e8000000000001000001000000000000000000000000010000000000000000000000000000000100000000000000000000000000004000000000000000000000000000000000000000000000000000000000000002000001497472616b0000005c746b6864000000030000000000000000000000010000000000000000000000000000000000000000000000000001000000000000000000000000000000010000000000000000000000000000400000000000000000000000000000e56d646961000000206d64686400000000000000000000000000015f900000000055c400000000002168646c72000000000000000076696465000000000000000000000000000000009c6d696e6600000014766d68640000000100000000000000000000002464696e660000001c6472656600000000000000010000000c75726c20000000010000005c7374626c000000107374736400000000000000000000001073747473000000000000000000000010737473630000000000000000000000147374737a000000000000000000000000000000107374636f0000000000000000000000286d766578000000207472657800000000000000010000000100000bb80000000001010000',
)
const SYNC = hex(
  '000000686d6f6f66000000106d6668640000000000000001000000507472616600000014746668640002002000000001010100000000001474666474010000000000000000000000000000207472756e000002050000000200000070020000000000000400000004000000106d646174a0a0a0a0a1a1a1a1',
)

describe('a CMAF header in a Track property', () => {
  it('is read from the property, and not called missing without it', () => {
    const video = track('v', 1)
    const key = trackKey('live', 'v')
    const claim = described(
      { packaging: 'cmaf', initRef: 'i', initProperty: { scope: 'track', type: 0x0d } },
      'cmsf-02',
    )
    const reader = new SessionCmaf()
    const init = () => reader.trackState(video, new Map([[key, claim]]))!.init
    expect(init()).toEqual({ status: 'none', reason: 'property', type: 0x0d })
    expect(reader.problems([video], new Map([[key, claim]]))).toEqual([])
    reader.properties = new Map([[key, [{ type: 0x0dn, bytes: new Uint8Array([1, 2, 3]) }]]])
    expect(init()).toEqual({ status: 'unparsed', size: 3 })
  })

  it('reads the objects of a track whose SUBSCRIBE_OK carries it', () => {
    const video = track('v', 1)
    const key = trackKey('live', 'v')
    const claim = described(
      { packaging: 'cmaf', initRef: 'i', initProperty: { scope: 'track', type: 0x0d } },
      'cmsf-02',
    )
    const message = (msg: Record<string, unknown>, direction: 'tx' | 'rx') => {
      const result = decodeControlMessage(encodeControlMessage(msg, '22'), '22')
      if (!result.ok) throw new Error(`could not decode ${msg.type}`)
      return { timestamp: 0, direction, streamId: 4, messageType: msg.type, decoded: result.value }
    }
    const t = session(video)
    t.put(5, 1, subgroup(1, 0, [SYNC]))
    t.s.messages = [
      message(
        {
          type: 'subscribe',
          request_id: 4n,
          required_request_id_delta: 0n,
          track_namespace: ['live'],
          track_name: 'v',
          parameters: {},
        },
        'tx',
      ),
      message(
        {
          type: 'subscribe_ok',
          track_alias: 1n,
          parameters: {},
          track_properties: {
            unknown: [
              { id: '0xd', length: HEADER.length, raw_hex: Buffer.from(HEADER).toString('hex') },
            ],
          },
        },
        'rx',
      ),
    ] as unknown as SessionEntry['messages']
    const packaging = new Map([[key, claim]])
    const reader = new SessionCmaf()
    reader.draft = '22'
    reader.properties = sessionProperties(t.s)
    expect(reader.properties.get(key)).toEqual([{ type: 0x0dn, bytes: HEADER }])
    for (const ref of reader.sync(t.s, packaging)) {
      reader.ingest(ref, t.bytes.get(ref.streamId!) ?? null, '22')
    }
    const state = reader.trackState(video, packaging)!
    expect(state.init).toMatchObject({ status: 'known', size: HEADER.length })
    expect(state.objectCount).toBe(1)
    expect(reader.problems([video], packaging)).toEqual([])
    // The same object is checked against the header: its track_ID is 1.
    const other = HEADER.slice()
    const tkhd = Buffer.from(other).indexOf('tkhd')
    other[tkhd + 19] = 2
    const wrong = new SessionCmaf()
    wrong.draft = '22'
    wrong.properties = new Map([[key, [{ type: 0x0dn, bytes: other }]]])
    for (const ref of wrong.sync(t.s, packaging)) {
      wrong.ingest(ref, t.bytes.get(ref.streamId!) ?? null, '22')
    }
    expect(wrong.problems([video], packaging).length).toBeGreaterThan(0)
  })

  it('is found inside Immutable Properties', () => {
    const bytes = new Uint8Array([1])
    const inner = [{ type: 0x0fn, bytes }]
    expect(propertyBytes([{ type: 0x0bn, properties: inner }], 0x0f)).toBe(bytes)
    expect(propertyBytes(undefined, 0x0f)).toBeNull()
  })
})

describe('a CMSF-02 SAP timeline against its media', () => {
  const sapTrack = track('sap', 2)
  const video = track('v', 1, 'other')
  const declared = new Map([
    [trackKey('other', 'v'), described({ packaging: 'cmaf' }, 'cmsf-02')],
    [
      trackKey('live', 'sap'),
      described(
        { packaging: 'eventtimeline', eventType: 'org.ietf.moq.cmsf.sap', depends: ['v'] },
        'cmsf-02',
      ),
    ],
  ])

  /** What the panel says when the timeline gives `said` and the object reads as `media` */
  function mismatch(
    said: [number, number],
    media: { sapType: number; floor: number },
    packaging = declared,
  ) {
    const reader = new SessionCmaf()
    const t = session(video, sapTrack)
    t.put(5, 2, subgroup(2, 0, [json([{ L: [0, 1], data: said }])]))
    for (const ref of reader.sync(t.s, packaging)) {
      reader.ingest(ref, t.bytes.get(ref.streamId!) ?? null, '22')
    }
    const record = {
      source: 's:6',
      offset: 0,
      groupId: 0,
      objectId: 1,
      payloadLength: 1,
      trackIds: [],
      findings: [],
      sap: { sapType: media.sapType, candidates: [], source: null },
      sync: null,
      eptMs: [media.floor, media.floor + 1],
      eptFloorMs: media.floor,
      frameMismatch: null,
      conflicting: false,
    } as unknown as CmafObjectRecord
    const logs = (reader as unknown as { cmafLogs: Map<string, unknown> }).cmafLogs
    logs.set(trackKey('other', 'v'), {
      signature: '',
      objectCount: 1,
      byLocation: new Map([['0:1', record]]),
      readings: new Map(),
    })
    return reader
      .problems([video, sapTrack], packaging)
      .filter((p) => p.id === 'timeline.sap.media-mismatch')
      .map((p) => p.spec?.label)
  }

  it('is not compared with a track only another catalog declares', () => {
    const wrong = { sapType: 1, floor: 40 }
    const other = described({ packaging: 'cmaf' }, 'cmsf-02')
    const elsewhere = { ...other.claims[0]!, catalog: trackKey('other', 'catalog') }
    const key = trackKey('other', 'v')
    const only = { ...other, ...elsewhere, claims: [elsewhere] } as TrackPackaging
    expect(mismatch([1, 41], wrong, new Map([...declared, [key, only]]))).toEqual([])
    const both = { ...other, claims: [elsewhere, other.claims[0]!] } as TrackPackaging
    expect(mismatch([1, 41], wrong, new Map([...declared, [key, both]]))).toEqual([
      'CMSF-02 3.8.1',
    ])
  })

  it('compares with the time rounded down, by SAP type', () => {
    expect(mismatch([1, 40], { sapType: 1, floor: 40 })).toEqual([])
    expect(mismatch([1, 41], { sapType: 1, floor: 40 })).toEqual(['CMSF-02 3.8.1'])
    expect(mismatch([0, 39], { sapType: 0, floor: 40 })).toEqual(['CMSF-02 3.8.1'])
    expect(mismatch([2, 39], { sapType: 2, floor: 40 })).toEqual([])
    expect(mismatch([2, 41], { sapType: 2, floor: 40 })).toEqual(['CMSF-02 3.8.1'])
    expect(mismatch([3, 99], { sapType: 3, floor: 40 })).toEqual([])
    expect(mismatch([2, 40], { sapType: 1, floor: 40 })).toEqual(['CMSF-02 3.8.1'])
  })
})

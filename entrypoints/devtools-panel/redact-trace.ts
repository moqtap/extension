/**
 * What leaves the machine when a trace is shared: the share dialog's "payloads" and "auth" toggles, both off by default.
 *
 * - **Payloads off:** every object-payload event is dropped, and `detail`
 *   falls to `headers` (or `control`, which carries no stream events either;
 *   see src/trace/detail.ts). The server refuses a trace that carries an
 *   event its level excludes, so this is all or nothing. Every control
 *   message and error event loses its wire bytes, which SPEC.md gates at
 *   `full`, above the payloads.
 *   Properties that carry content go too: an event timeline's header data and
 *   CMAF headers (see redact-properties.ts).
 * - **Auth off:**
 *   - each control message's wire bytes go through the draft's own
 *     `redactAuthTokens`, which zero-fills every Authorization Token value in
 *     place. Bytes the redactor cannot vouch for (no codec for the draft, a
 *     frame that does not fully decode, or an `incomplete` result) are dropped
 *     instead of shipped
 *   - the decoded message map loses the same values: `token_value` is
 *     zero-filled (bytes from a decoder, or the hex string a live capture
 *     holds) or dropped (anything else), draft-07's `authorization_info` is
 *     replaced, and the query of any `path` is removed; a message whose
 *     `path` had a query loses its wire bytes as well, since the query is in
 *     them
 *   - any object event on a control or request stream is dropped; its
 *     messages are in the control events
 *   - the session URL loses its query and fragment, where sites put tokens
 * - **Catalogs (payloads on):** MSF/CMSF catalogs are found by shape, on any
 *   track. Their `trackBaseKey` is always replaced; with auth off, so are
 *   their `token`s, `authInfo` values and the query and fragment of their
 *   `connectionUri` (`connectionURI` in MSF-02) and DRM system URLs. Other JSON payloads get the same
 *   fields replaced by name. A gzip payload is decompressed, redacted and
 *   recompressed, newline-delimited JSON is redacted line by line. A payload
 *   that may hold such a field but cannot be redacted (gzip that does not
 *   decompress or exceeds 16 MiB decompressed, JSON that does not parse, text
 *   that is not UTF-8) loses its payload event and keeps its header, as does
 *   an unframed stream that holds gzip. With auth on, only what may hold a
 *   `trackBaseKey` counts. On a track known to be a catalog, whatever does
 *   not read as JSON goes. The
 *   bytes of an error event on a data stream, or on no stream it names, are
 *   treated as such a stream's.
 * - A trace keeps the wire bytes of its control messages and error events
 *   only while it holds every byte `full` requires (src/trace/detail.ts).
 *
 * The result is a new trace; the panel's own session is untouched.
 */

import type { AuthRedaction } from '@moqtap/codec/draft20'
import { redactAuthTokens as r07 } from '@moqtap/codec/draft07'
import { redactAuthTokens as r08 } from '@moqtap/codec/draft08'
import { redactAuthTokens as r09 } from '@moqtap/codec/draft09'
import { redactAuthTokens as r10 } from '@moqtap/codec/draft10'
import { redactAuthTokens as r11 } from '@moqtap/codec/draft11'
import { redactAuthTokens as r12 } from '@moqtap/codec/draft12'
import { redactAuthTokens as r13 } from '@moqtap/codec/draft13'
import { redactAuthTokens as r14 } from '@moqtap/codec/draft14'
import { redactAuthTokens as r15 } from '@moqtap/codec/draft15'
import { redactAuthTokens as r16 } from '@moqtap/codec/draft16'
import { redactAuthTokens as r17 } from '@moqtap/codec/draft17'
import { redactAuthTokens as r18 } from '@moqtap/codec/draft18'
import { redactAuthTokens as r19 } from '@moqtap/codec/draft19'
import { redactAuthTokens as r20 } from '@moqtap/codec/draft20'
import { redactAuthTokens as r21 } from '@moqtap/codec/draft21'
import { redactAuthTokens as r22 } from '@moqtap/codec/draft22'
import { redactAuthTokens as r23 } from '@moqtap/codec/draft23'
import { redactCatalogText, redactJsonText } from '@moqtap/media/catalog'
import { fitDetail } from '@/src/trace/detail'
import type { SupportedDraft } from '@/src/types/common'
import {
  blank,
  type Withhold,
  withheldFrom,
  withholdFromMessage,
  withoutPayloads,
  withPayloads,
} from './redact-properties'
import type {
  ObjectHeaderEvent,
  ObjectPayloadEvent,
  Trace,
  TraceEvent,
} from '@moqtap/trace'

/** Keyed by `SupportedDraft`, so a new draft fails to compile until it is listed. */
const REDACTORS: Record<SupportedDraft, (bytes: Uint8Array) => AuthRedaction> =
  {
    '07': r07,
    '08': r08,
    '09': r09,
    '10': r10,
    '11': r11,
    '12': r12,
    '13': r13,
    '14': r14,
    '15': r15,
    '16': r16,
    '17': r17,
    '18': r18,
    '19': r19,
    '20': r20,
    '21': r21,
    '22': r22,
    '23': r23,
  }

export interface ShareContent {
  /** Object payloads (media, application data). Default off. */
  readonly payloads: boolean
  /** Authorization tokens and URL queries. Default off. */
  readonly auth: boolean
}

export const DEFAULT_SHARE_CONTENT: ShareContent = {
  payloads: false,
  auth: false,
}

/** Draft-07's free-text authorization parameter. */
const REDACTED_TEXT = '[redacted]'

/** `scheme://host/path`, without query or fragment. Unparseable input is dropped. */
export function stripQuery(url: string): string | undefined {
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname}`
  } catch {
    return undefined
  }
}

/**
 * The decoded message with every token value gone. `seen.query` is set when
 * a `path` carried a query: the wire bytes then hold it too, and the token
 * redactor does not know to remove it.
 */
export function scrubMessage(
  value: unknown,
  seen: { query: boolean } = { query: false },
): unknown {
  if (Array.isArray(value)) return value.map((v) => scrubMessage(v, seen))
  if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value))
    return value
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === 'token_value') {
      if (v instanceof Uint8Array) out[k] = new Uint8Array(v.length)
      else if (typeof v === 'string') out[k] = '0'.repeat(v.length)
    } else if (k === 'authorization_info' && typeof v === 'string')
      out[k] = REDACTED_TEXT
    else if (k === 'path' && typeof v === 'string' && v.includes('?')) {
      out[k] = v.slice(0, v.indexOf('?'))
      seen.query = true
    } else out[k] = scrubMessage(v, seen)
  }
  return out
}

function redactRaw(
  raw: Uint8Array | undefined,
  draft: SupportedDraft | null,
): Uint8Array | undefined {
  if (raw === undefined || raw.length === 0) return raw
  if (draft === null) return undefined
  const r = REDACTORS[draft](raw)
  // "Nothing found" in a frame that did not decode is not "nothing there".
  if (r.incomplete || !r.decoded) return undefined
  return new Uint8Array(r.bytes)
}

/**
 * A pattern for `"name":` in bytes read as Latin-1, allowing a NUL beside
 * each character (UTF-16) and any character written as a JSON `\uXXXX` escape.
 */
function fieldPattern(names: readonly string[]): RegExp {
  const nul = '\\x00*'
  const hex = (d: string) => (/[a-f]/.test(d) ? `[${d}${d.toUpperCase()}]` : d)
  const char = (c: string) => {
    const code = c.charCodeAt(0).toString(16).padStart(4, '0')
    const escape = ['\\\\', 'u', ...Array.from(code, hex)].join(nul)
    return `(?:${c}|${escape})`
  }
  const spelled = names.map((n) => Array.from(n, char).join(nul))
  return new RegExp(`"${nul}(?:${spelled.join('|')})${nul}"[\\s\\x00]*:`)
}

/** Field names only a catalog or its secrets carry, for payloads that do not parse. */
const CATALOG_FIELD = fieldPattern([
  'tracks',
  'publishTracks',
  'deltaUpdate',
  'addTracks',
  'removeTracks',
  'cloneTracks',
  'trackBaseKey',
  'token',
  'authInfo',
  'connectionUri',
  'connectionURI',
  'contentProtections',
  'drmSystem',
  'laURL',
  'certURL',
  'authzURL',
])

/**
 * Fields the redactor replaces: the content key always, the credentials with
 * `credentials`. `drmSystem` holds the DRM system URLs, which are also named
 * for text that starts inside one.
 */
const KEY_FIELDS = ['trackBaseKey']
const CREDENTIAL_FIELDS = [
  'token',
  'authInfo',
  'connectionUri',
  'connectionURI',
  'drmSystem',
  'laURL',
  'certURL',
  'authzURL',
]
const SECRET_FIELD = fieldPattern(KEY_FIELDS)
const SECRET_OR_CREDENTIAL_FIELD = fieldPattern([
  ...KEY_FIELDS,
  ...CREDENTIAL_FIELDS,
])

/** gzip's magic and its one compression method, deflate. */
const GZIP = [0x1f, 0x8b, 0x08]

/**
 * Whether a payload could be a catalog: gzip, or text whose first character
 * past byte-order marks and white space opens a JSON object or array.
 */
function catalogCandidate(bytes: Uint8Array): 'gzip' | 'json' | null {
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip'
  let i = 0
  for (;;) {
    if (bytes[i] === 0xef && bytes[i + 1] === 0xbb && bytes[i + 2] === 0xbf)
      i += 3
    else if (
      i < bytes.length &&
      ' \t\n\r'.includes(String.fromCharCode(bytes[i]!))
    )
      i++
    else break
  }
  return bytes[i] === 0x7b || bytes[i] === 0x5b ? 'json' : null
}

/**
 * Whether bytes that do not parse still start as JSON text does: a brace and a
 * member name, or a bracket and a value, in text without control characters.
 * NULs count as part of UTF-16.
 */
function startsAsJson(bytes: Uint8Array): boolean {
  const text = new TextDecoder('latin1')
    .decode(bytes.subarray(0, 128))
    .replace(/^(?:\xef\xbb\xbf|\s)+/, '')
    .replaceAll('\0', '')
  // Control characters tell media from text.
  if (/[\x01-\x08\x0b\x0c\x0e-\x1f]/.test(text)) return false
  // After a number or a word, `[2026-01-31]` and `[1] text` are log lines.
  return /^(?:\{\s*(?:["}]|$)|\[\s*(?:$|[[{"]|(?:-?[\d.eE+]*|t(?:r(?:ue?)?)?|f(?:a(?:l(?:se?)?)?)?|n(?:u(?:ll?)?)?)\s*(?:$|,|\]\s*(?:$|[,\]}]))))/.test(
    text,
  )
}

/** Whether `needle` occurs anywhere in `bytes`. */
function contains(bytes: Uint8Array, needle: readonly number[]): boolean {
  let at = bytes.indexOf(needle[0]!)
  while (at >= 0 && at + needle.length <= bytes.length) {
    if (needle.every((b, k) => bytes[at + k] === b)) return true
    at = bytes.indexOf(needle[0]!, at + 1)
  }
  return false
}

/** Decompressed size beyond which a gzip payload is dropped unread. */
const MAX_INFLATED = 16 * 1024 * 1024

async function gunzip(bytes: Uint8Array): Promise<Uint8Array | undefined> {
  try {
    const reader = new Blob([bytes as BlobPart])
      .stream()
      .pipeThrough(new DecompressionStream('gzip'))
      .getReader()
    const chunks: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > MAX_INFLATED) {
        await reader.cancel().catch(() => {})
        return undefined
      }
      chunks.push(value)
    }
    const out = new Uint8Array(total)
    let at = 0
    for (const c of chunks) {
      out.set(c, at)
      at += c.length
    }
    return out
  } catch {
    return undefined
  }
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart])
    .stream()
    .pipeThrough(new CompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/**
 * JSON with its secrets replaced: `bytes` itself when nothing changed, null
 * when it does not parse or is not UTF-8.
 */
function redactJson(
  bytes: Uint8Array,
  credentials: boolean,
): Uint8Array | null {
  const redacted =
    redactCatalogText(bytes, { credentials }) ??
    redactJsonText(bytes, { credentials })
  if (redacted === null) return null
  const out = new TextEncoder().encode(redacted)
  if (out.length === bytes.length && out.every((b, k) => b === bytes[k]))
    return bytes
  return out
}

/**
 * Whether bytes that are not JSON may hold a catalog's secrets: they name one,
 * or (`framed` false) they hold gzip, whose content cannot be read.
 */
function mayHoldSecret(
  bytes: Uint8Array,
  credentials: boolean,
  framed: boolean,
): boolean {
  if (!framed && contains(bytes, GZIP)) return true
  const secret = credentials ? SECRET_OR_CREDENTIAL_FIELD : SECRET_FIELD
  return secret.test(new TextDecoder('latin1').decode(bytes))
}

/** Whether bytes are UTF-8, but for a character cut off at the end. */
function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
    return true
  } catch {
    return false
  }
}

/**
 * Whether text that opens as JSON but does not parse may hold a secret. With
 * `credentials` any piece of a catalog may; without, only one that names a
 * content key, or whose damaged bytes may hide the name.
 */
function mayBeCatalogPiece(
  bytes: Uint8Array,
  credentials: boolean,
  framed: boolean,
): boolean {
  if (mayHoldSecret(bytes, credentials, framed)) return true
  if (!credentials) return startsAsJson(bytes) && !isUtf8(bytes)
  return (
    startsAsJson(bytes) ||
    CATALOG_FIELD.test(new TextDecoder('latin1').decode(bytes))
  )
}

/**
 * Newline-delimited JSON with each line redacted: `bytes` itself when nothing
 * changed, null when it is something else. Every line is an object or an
 * array; the last may be cut off, if it holds no secret.
 */
function redactLines(
  bytes: Uint8Array,
  credentials: boolean,
): Uint8Array | null {
  if (!isUtf8(bytes)) return null
  const lines: Uint8Array[] = []
  for (let at = 0; at < bytes.length; ) {
    const end = bytes.indexOf(0x0a, at)
    const next = end < 0 ? bytes.length : end + 1
    lines.push(bytes.subarray(at, next))
    at = next
  }
  const blank = (line: Uint8Array) =>
    line.every((b) => b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d)
  const filled = lines.flatMap((line, i) => (blank(line) ? [] : [i]))
  if (filled.length < 2) return null
  let changed = false
  for (const i of filled) {
    const line = lines[i]!
    if (catalogCandidate(line) !== 'json') return null
    const out = redactJson(line, credentials)
    if (out === null) {
      if (i !== filled.at(-1) || mayBeCatalogPiece(line, credentials, true))
        return null
    } else if (out !== line) {
      lines[i] = out
      changed = true
    }
  }
  if (!changed) return bytes
  const joined = new Uint8Array(lines.reduce((n, line) => n + line.length, 0))
  let at = 0
  for (const line of lines) {
    joined.set(line, at)
    at += line.length
  }
  return joined
}

/**
 * Text that opens as JSON, redacted: `bytes` itself when nothing changed,
 * `undefined` when it cannot be vouched for.
 */
function redactText(
  bytes: Uint8Array,
  credentials: boolean,
  framed: boolean,
  catalog: boolean,
): Uint8Array | undefined {
  const redacted = redactJson(bytes, credentials)
  if (redacted !== null) return redacted
  if (catalog) return undefined
  return (
    redactLines(bytes, credentials) ??
    (mayBeCatalogPiece(bytes, credentials, framed) ? undefined : bytes)
  )
}

/**
 * A gzip payload redacted and recompressed: `bytes` itself when nothing
 * changed, `undefined` when it cannot be vouched for.
 */
async function redactGzip(
  bytes: Uint8Array,
  credentials: boolean,
  catalog: boolean,
): Promise<Uint8Array | undefined> {
  const plain = await gunzip(bytes)
  if (plain === undefined) return undefined
  const kind = catalogCandidate(plain)
  if (kind === null)
    return catalog || mayHoldSecret(plain, credentials, false)
      ? undefined
      : bytes
  if (kind === 'gzip') return undefined
  const redacted = redactText(plain, credentials, false, catalog)
  if (redacted === undefined) return undefined
  return redacted === plain ? bytes : gzip(redacted)
}

/**
 * One object payload, ready to share: unchanged, with the redacted payload
 * and size, or `undefined` (drop it) when it may hold catalog secrets that
 * cannot be redacted. `credentials` is the auth toggle off. `framed` is false
 * for a payload with no object header, which is a whole stream. `catalog` says
 * its track is a catalog: then only what was read and redacted is kept.
 */
export async function redactCatalogPayload(
  e: ObjectPayloadEvent,
  credentials: boolean,
  framed = true,
  catalog = false,
): Promise<ObjectPayloadEvent | undefined> {
  const bytes = e.payload
  if (bytes === undefined || bytes.length === 0) return e
  const kind = catalogCandidate(bytes)
  if (kind === null)
    return catalog || mayHoldSecret(bytes, credentials, framed)
      ? undefined
      : e
  const out =
    kind === 'gzip'
      ? await redactGzip(bytes, credentials, catalog)
      : redactText(bytes, credentials, framed, catalog)
  if (out === bytes) return e
  return out && { ...e, payload: out, size: out.length }
}

/**
 * An error event with its bytes treated as a payload with no object header:
 * kept, redacted, or dropped from the event.
 */
async function redactErrorBytes(
  e: TraceEvent,
  credentials: boolean,
  catalog: boolean,
): Promise<TraceEvent> {
  const { raw, ...rest } = e as TraceEvent & { raw?: Uint8Array }
  if (raw === undefined) return e
  const out = await redactCatalogPayload(
    { type: 'object-payload', seq: 0, timestamp: 0, streamId: 0n, groupId: 0n, objectId: 0n, size: raw.length, payload: raw },
    credentials,
    false,
    catalog,
  )
  return (out?.payload ? { ...rest, raw: out.payload } : rest) as TraceEvent
}

/** The event without its wire bytes. */
function withoutRaw(e: TraceEvent): TraceEvent {
  if ((e as { raw?: unknown }).raw === undefined) return e
  const { raw: _raw, ...rest } = e as TraceEvent & { raw?: Uint8Array }
  return rest as TraceEvent
}

/**
 * The events with every property value `withhold` names zero-filled, in the
 * object's header, in the datagram header bytes that repeat it, and in the
 * control message, which then loses its wire bytes.
 */
function withholdProperties(
  events: readonly TraceEvent[],
  draft: string | null,
  withhold: Withhold,
): TraceEvent[] {
  /** What each datagram's object loses, by stream id; null for all of it */
  const lost = new Map<bigint, Uint8Array[] | null>()
  const datagram = new Set<bigint>()
  for (const e of events) {
    if (e.type === 'stream-opened' && e.streamType === 1) {
      datagram.add(BigInt(e.streamId))
    }
  }
  const out = events.map((e) => {
    if (e.type === 'control') {
      const c = e as TraceEvent & { message: unknown }
      const message = withholdFromMessage(c.message, draft, withhold)
      return message === c.message ? e : withoutRaw({ ...c, message } as TraceEvent)
    }
    if (e.type !== 'object-header') return e
    const { properties, ...rest } = e as ObjectHeaderEvent
    const values = properties ? withheldFrom(properties, draft, withhold) : []
    if (datagram.has(BigInt(e.streamId))) lost.set(BigInt(e.streamId), values)
    if (!properties || values?.length === 0) return e
    const kept = values && blank(properties, values)
    return (kept ? { ...rest, properties: kept } : rest) as TraceEvent
  })
  return out.map((e) => {
    if (e.type !== 'stream-opened' || e.streamType !== 1 || !e.headerRaw) return e
    // Without its object, what the header bytes hold is not known.
    const values = lost.get(BigInt(e.streamId))
    const unread = values === undefined && withhold(null, e.headerRaw)
    if (values?.length === 0 || (values === undefined && !unread)) return e
    const { headerRaw, ...rest } = e
    const kept = values && blank(headerRaw, values)
    return (kept ? { ...rest, headerRaw: kept } : rest) as TraceEvent
  })
}

/** The tracks the panel knows to be catalogs, as a trace's streams name them. */
export interface CatalogTracks {
  /** Track aliases, for subgroups and datagrams */
  readonly aliases: ReadonlySet<bigint>
  /** Request ids, for fetch streams */
  readonly requests: ReadonlySet<bigint>
}

const NO_CATALOGS: CatalogTracks = { aliases: new Set(), requests: new Set() }

/**
 * `controlStreams` are the ids of the session's control and request streams
 * as the panel knows them. The trace adds the ones it names itself: every
 * stream a control message carries a `streamId` for, which is each draft-17+
 * request stream, including one the panel never marked. An imported trace
 * has no panel markers at all. On a stream of one of `catalogs`, content that
 * cannot be read and redacted is left out whatever it looks like.
 */
export async function redactTrace(
  trace: Trace,
  content: ShareContent,
  draft: string | null,
  controlStreams: ReadonlySet<bigint> = new Set(),
  catalogs: CatalogTracks = NO_CATALOGS,
): Promise<Trace> {
  const known =
    draft !== null && Object.prototype.hasOwnProperty.call(REDACTORS, draft)
      ? (draft as SupportedDraft)
      : null
  const catalogStreams = new Set<bigint>()
  for (const e of trace.events) {
    if (e.type !== 'stream-opened') continue
    const { trackAlias, fetchRequestId } = e
    if (
      (trackAlias !== undefined && catalogs.aliases.has(BigInt(trackAlias))) ||
      (fetchRequestId !== undefined &&
        catalogs.requests.has(BigInt(fetchRequestId)))
    )
      catalogStreams.add(BigInt(e.streamId))
  }
  let events = withholdProperties(
    trace.events,
    draft,
    content.payloads
      ? withPayloads((bytes) => mayHoldSecret(bytes, !content.auth, false))
      : withoutPayloads,
  )
  const control = new Set(controlStreams)
  for (const e of events) {
    const id =
      e.type === 'control' ? (e as { streamId?: bigint }).streamId : undefined
    if (id !== undefined) control.add(BigInt(id))
  }
  const streamOf = (e: TraceEvent) => (e as { streamId?: bigint }).streamId
  // An error on a data stream holds object bytes. One on no stream it names
  // may hold either kind (SPEC.md Event 6: an absent "sid" "means there was
  // no stream or none is known"), so both redactions apply to it.
  const dataError = (e: TraceEvent) => {
    const id = streamOf(e)
    return e.type === 'error' && id !== undefined && !control.has(BigInt(id))
  }
  const unplaced = (e: TraceEvent) => e.type === 'error' && streamOf(e) === undefined
  // An error's bytes dropped here leave nothing that says `full` lacks them.
  let errorBytesDropped = false
  const dropped = (before: TraceEvent, after: TraceEvent) => {
    if (
      (before as { raw?: unknown }).raw !== undefined &&
      (after as { raw?: unknown }).raw === undefined
    )
      errorBytesDropped = true
    return after
  }
  if (!content.payloads) {
    events = events
      .filter((e) => e.type !== 'object-payload')
      .map((e) => (e.type === 'control' || e.type === 'error' ? withoutRaw(e) : e))
  }
  if (!content.auth) {
    // SPEC.md Event 1 "st": "1 = datagram". A datagram's object is on no
    // control stream, whatever stream id the last stream-opened gave it.
    const datagram = new Set<bigint>()
    events = events.filter((e) => {
      if (e.type === 'stream-opened') {
        const id = BigInt(e.streamId)
        if (e.streamType === 1) datagram.add(id)
        else datagram.delete(id)
      }
      if (e.type !== 'object-payload' && e.type !== 'object-header') return true
      const id = BigInt(e.streamId)
      return datagram.has(id) || !control.has(id)
    })
    events = events.map((e) => {
      if (e.type === 'error' && !dataError(e)) {
        // A message that did not decode may still hold a token.
        const { raw, ...rest } = e as TraceEvent & { raw?: Uint8Array }
        const kept = redactRaw(raw, known)
        return dropped(e, (kept ? { ...rest, raw: kept } : rest) as TraceEvent)
      }
      if (e.type !== 'control') return e
      const c = e as TraceEvent & { message: unknown; raw?: Uint8Array }
      const seen = { query: false }
      const message = scrubMessage(c.message, seen)
      const raw = seen.query ? undefined : redactRaw(c.raw, known)
      return { ...c, message, raw } as TraceEvent
    })
  }
  if (content.payloads) {
    const credentials = !content.auth
    const onCatalog = (id: bigint | undefined) =>
      id !== undefined && catalogStreams.has(BigInt(id))
    // Objects with a header; a payload without one is a whole stream.
    const objectKey = (e: {
      streamId: bigint
      groupId: bigint
      objectId: bigint
    }) => `${e.streamId}/${e.groupId}/${e.objectId}`
    const headed = new Set<string>()
    for (const e of events) {
      if (e.type === 'object-header')
        headed.add(objectKey(e as ObjectHeaderEvent))
    }
    const redacted = await Promise.all(
      events.map(async (e) => {
        if (dataError(e) || unplaced(e))
          return dropped(
            e,
            await redactErrorBytes(e, credentials, onCatalog(streamOf(e))),
          )
        if (e.type !== 'object-payload') return e
        const p = e as ObjectPayloadEvent
        const out = await redactCatalogPayload(
          p,
          credentials,
          headed.has(objectKey(p)),
          onCatalog(p.streamId),
        )
        return out as TraceEvent | undefined
      }),
    )
    events = redacted.filter((e): e is TraceEvent => e !== undefined)
  }
  // With no object left, `control` sheds the stream events too.
  const fitted = fitDetail(events, dataError, { full: !errorBytesDropped })
  // `seq` stays dense after events are dropped.
  events = fitted.events.map((e, seq) => ({ ...e, seq }) as TraceEvent)

  const header = { ...trace.header, detail: fitted.detail }
  if (!content.auth && header.endpoint !== undefined) {
    const endpoint = stripQuery(header.endpoint)
    if (endpoint === undefined)
      delete (header as { endpoint?: string }).endpoint
    else (header as { endpoint?: string }).endpoint = endpoint
  }
  return { ...trace, header, events }
}

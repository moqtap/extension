/**
 * Track and Object Properties that carry content rather than describe it, for
 * a trace that leaves content out. A withheld value is zero-filled in place, so
 * the properties around it still read.
 */

import type { LocPropertyInput } from '@moqtap/media/loc'
import { hexToBytes } from './decoded'
import { decodeObjectProperties } from './stream-framing'

/** MSF_EVENT_TIMELINE_HEADER: an event timeline's header data (msf-02 12.3.1) */
const EVENT_TIMELINE_HEADER = 0x7bn
/** VIDEO_CONFIG and AUDIO_CONFIG (msf-02 12.2) */
const CONFIGS: ReadonlySet<bigint> = new Set([0x0dn, 0x0fn])
const IMMUTABLE_PROPERTIES = 0x0bn

/** Whether to withhold a value; `type` is null for a list that does not decode */
export type Withhold = (type: bigint | null, bytes: Uint8Array) => boolean

/** A CMAF header rather than a codec's own configuration: it holds a `moov` box, or starts with `ftyp`. */
function isCmafHeader(bytes: Uint8Array): boolean {
  const text = new TextDecoder('latin1').decode(bytes)
  return text.slice(4, 8) === 'ftyp' || text.includes('moov')
}

/**
 * What a trace without payloads leaves out: event timeline header data, CMAF
 * headers, and lists that do not decode, which may hold either. A codec's own
 * configuration and MSF_COMPRESSION describe the track and stay.
 */
export const withoutPayloads: Withhold = (type, bytes) =>
  type === null || type === EVENT_TIMELINE_HEADER || (CONFIGS.has(type) && isCmafHeader(bytes))

/** What a trace with payloads leaves out: header data in which `secret` may find something. */
export function withPayloads(secret: (bytes: Uint8Array) => boolean): Withhold {
  return (type, bytes) => (type === null || type === EVENT_TIMELINE_HEADER) && secret(bytes)
}

/** The values to withhold from decoded properties, inside Immutable Properties too. */
function withheld(properties: readonly LocPropertyInput[], withhold: Withhold): Uint8Array[] {
  return properties.flatMap((p) => {
    if (!p.bytes || p.bytes.length === 0) return []
    if (p.type !== IMMUTABLE_PROPERTIES) return withhold(p.type, p.bytes) ? [p.bytes] : []
    if (p.properties) return withheld(p.properties, withhold)
    return withhold(null, p.bytes) ? [p.bytes] : []
  })
}

/** `bytes` with every occurrence of `values` zero-filled; null when one is not there. */
export function blank(bytes: Uint8Array, values: readonly Uint8Array[]): Uint8Array | null {
  if (values.length === 0) return bytes
  const out = bytes.slice()
  for (const value of values) {
    let found = false
    for (let at = bytes.indexOf(value[0]!); at >= 0; at = bytes.indexOf(value[0]!, at + 1)) {
      if (at + value.length > bytes.length) break
      if (!value.every((b, k) => bytes[at + k] === b)) continue
      out.fill(0, at, at + value.length)
      found = true
    }
    if (!found) return null
  }
  return out
}

/** The values to withhold from a property block; null when the block has to go whole. */
export function withheldFrom(
  block: Uint8Array,
  draft: string | null,
  withhold: Withhold,
): Uint8Array[] | null {
  if (block.length === 0) return []
  // Draft-07 objects have no properties to decode.
  const decoded = draft === null || draft === '07' ? null : decodeObjectProperties(block, draft)
  if (!decoded?.ok) return withhold(null, block) ? null : []
  return withheld(decoded.value, withhold)
}

function withoutValues(block: Uint8Array, draft: string | null, withhold: Withhold): Uint8Array {
  const values = withheldFrom(block, draft, withhold)
  return (values && blank(block, values)) ?? new Uint8Array(block.length)
}

const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** `edit` on bytes, or on the hex a live capture holds; anything else is dropped. */
function editBytes(value: unknown, edit: (bytes: Uint8Array) => Uint8Array): unknown {
  if (value instanceof Uint8Array) return edit(value)
  if (typeof value === 'string' && /^(?:[0-9a-f]{2})*$/i.test(value)) {
    const bytes = hexToBytes(value)
    const out = edit(bytes)
    return out.every((b, i) => b === bytes[i]) ? value : toHex(out)
  }
  return undefined
}

function typeOf(id: unknown): bigint | null {
  if (typeof id !== 'string') return null
  try {
    return BigInt(id)
  } catch {
    return null
  }
}

/**
 * A decoded control message with its Track Properties' withheld values
 * zero-filled: the same object when there are none. The message's wire bytes
 * hold them too, and are the caller's to drop.
 */
export function withholdFromMessage(
  message: unknown,
  draft: string | null,
  withhold: Withhold,
): unknown {
  if (message === null || typeof message !== 'object') return message
  let out = message as Record<string, unknown>
  for (const field of ['track_properties', 'track_extensions']) {
    const list = out[field]
    if (list === null || typeof list !== 'object') continue
    let changed = false
    const edited = (value: unknown, edit: (bytes: Uint8Array) => Uint8Array) => {
      const after = editBytes(value, edit)
      const same =
        after === value ||
        (after instanceof Uint8Array &&
          value instanceof Uint8Array &&
          after.every((b, i) => b === value[i]))
      if (!same) changed = true
      return same ? value : after
    }
    const nested = (bytes: Uint8Array) => withoutValues(bytes, draft, withhold)
    const copy: Record<string, unknown> = { ...(list as Record<string, unknown>) }
    if (copy.immutable_properties !== undefined) {
      copy.immutable_properties = edited(copy.immutable_properties, nested)
    }
    if (Array.isArray(copy.unknown)) {
      copy.unknown = copy.unknown.map((entry: unknown) => {
        const { id, raw_hex } = (entry ?? {}) as { id?: unknown; raw_hex?: unknown }
        if (raw_hex === undefined) return entry
        const type = typeOf(id)
        const edit = (bytes: Uint8Array) =>
          type === IMMUTABLE_PROPERTIES
            ? nested(bytes)
            : withhold(type, bytes)
              ? new Uint8Array(bytes.length)
              : bytes
        return { ...(entry as object), raw_hex: edited(raw_hex, edit) }
      })
    }
    if (changed) out = { ...out, [field]: copy }
  }
  return out
}

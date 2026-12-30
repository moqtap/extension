/**
 * The MoQT properties MSF-02 gives a meaning on catalog, timeline and CMAF
 * tracks: MSF_COMPRESSION (msf-02 12.1), and VIDEO_CONFIG and AUDIO_CONFIG,
 * which may carry a CMAF header (msf-02 12.2, cmsf-02 3.1).
 */

import { gunzip, type GunzipError, type MsfCompression, readCompression } from '@moqtap/media/compression'
import type { LocPropertyInput } from '@moqtap/media/loc'
import type { TrackKey } from './catalogs'
import { decodeObjectProperties, type StreamObject } from './stream-framing'
import { trackPropertyLists } from './track-properties'
import type { SessionEntry } from './use-inspector'

/** Each track's Track Properties, every message's together. */
export type TrackProperties = ReadonlyMap<TrackKey, readonly LocPropertyInput[]>

export function sessionProperties(
  session: Pick<SessionEntry, 'messages' | 'tracks' | 'draft'>,
): TrackProperties {
  const out = new Map<TrackKey, LocPropertyInput[]>()
  for (const [key, lists] of trackPropertyLists(session)) {
    out.set(
      key,
      lists.flatMap((l) => l.properties),
    )
  }
  return out
}

/** The bytes of the property of a type, inside Immutable Properties too; null without one. */
export function propertyBytes(
  properties: readonly LocPropertyInput[] | undefined,
  type: number,
): Uint8Array | null {
  for (const p of properties ?? []) {
    if (p.type === BigInt(type) && p.bytes) return p.bytes
    const inner = propertyBytes(p.properties, type)
    if (inner) return inner
  }
  return null
}

/** What a track's own properties say of its objects' compression. */
export function trackCompression(
  properties: readonly LocPropertyInput[] | undefined,
): MsfCompression | null {
  return readCompression(properties ?? [])
}

/** A track's compression as text, to tell when it changes. */
export function compressionKey(c: MsfCompression | null): string {
  return c === null ? '' : c.algorithm === 'unsupported' ? String(c.value) : c.algorithm
}

const MAX_INFLATED = 16 * 1024 * 1024

const GUNZIP_ERRORS: Record<GunzipError, string> = {
  'not-gzip': 'it is not GZIP',
  damaged: 'its GZIP data is damaged or cut short',
  checksum: 'its GZIP checksum does not match',
  'too-large': 'it decompresses to more than 16 MiB',
}

/** What one session has spent on payloads that decompress to over 100 times their size. */
export interface InflateBudget {
  spent: number
}

export const inflateBudget = (): InflateBudget => ({ spent: 0 })

/** Past this, a payload may decompress to 100 times its size and no more. */
const BUDGET = 64 * 1024 * 1024
const RATIO = 100

export type UnpackedPayload = { bytes: Uint8Array } | { reason: string }

/**
 * An object's payload, decompressed as its own MSF_COMPRESSION says (msf-02
 * 12.1.2), else its track's (12.1.1).
 */
export function unpackPayload(
  data: Uint8Array,
  obj: StreamObject,
  draft: string | undefined,
  track: MsfCompression | null,
  budget: InflateBudget = inflateBudget(),
): UnpackedPayload {
  const payload = data.subarray(obj.payloadOffset, obj.payloadOffset + obj.payloadLength)
  let compression = track
  if (obj.propertiesOffset !== undefined && obj.propertiesLength && draft !== undefined) {
    const block = data.slice(obj.propertiesOffset, obj.propertiesOffset + obj.propertiesLength)
    const decoded = decodeObjectProperties(block, draft)
    if (decoded?.ok) compression = readCompression(decoded.value) ?? compression
  }
  if (compression === null || compression.algorithm === 'none') return { bytes: payload }
  if (compression.algorithm === 'unsupported') {
    return { reason: `its MSF_COMPRESSION is ${compression.value}, which MSF-02 does not define` }
  }
  // Decompressing is synchronous: many small payloads that swell would hold up the panel.
  const allowed = payload.length * RATIO
  const capped = budget.spent >= BUDGET && allowed < MAX_INFLATED
  const maxSize = capped ? allowed : MAX_INFLATED
  const result = gunzip(payload, { maxSize })
  const size = result.ok ? result.bytes.length : result.error === 'too-large' ? maxSize : 0
  if (size > allowed) budget.spent += size
  if (capped && !result.ok && result.error === 'too-large') {
    return { reason: 'it decompresses to over 100 times its size, as others here did' }
  }
  return result.ok ? { bytes: result.bytes } : { reason: GUNZIP_ERRORS[result.error] }
}

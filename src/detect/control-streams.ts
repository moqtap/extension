/**
 * Recognising control-plane streams from their opening bytes.
 *
 * Which streams carry control messages changed twice in the draft series, and
 * neither change is visible from the transport:
 *
 *   drafts 07–15  one bidirectional control stream; requests ride it
 *   draft 16      + SUBSCRIBE_NAMESPACE on its own bidirectional stream
 *   drafts 17+    control stream becomes a pair of *unidirectional* streams
 *                 ("Change control stream from bidi to a pair of uni streams",
 *                 draft-17 changelog #1510), and each request gets its own
 *                 bidirectional stream
 *
 * A stream's type is read from its leading varint together with its direction,
 * because the two directions number their types separately: in draft-22, 0x1D
 * is a SUBGROUP_HEADER on a unidirectional stream (draft-22 Section 6.4.1,
 * Table 2) and PUBLISH on a bidirectional one (draft-22 Section 9, Table 5).
 * Objects travel only on unidirectional streams, in every draft.
 */

import { getMessageIdMap } from '../codec/message-ids'
import { decodeVarintForDraft } from '../codec/varint'
import type { SupportedDraft } from '../types/common'

/**
 * Message types that open a request stream (draft-21 §6.3). Named rather than
 * hardcoded so wire ids come from the draft's own map — they have moved, and
 * will move again: SUBSCRIBE_NAMESPACE is 0x11 in draft-17 and 0x50 in
 * draft-18+. Draft-17 lists only six of these (no SUBSCRIBE_TRACKS), which
 * falls out of its map not defining the message.
 */
export const REQUEST_STREAM_OPENERS = [
  'track_status',
  'subscribe',
  'publish',
  'fetch',
  'publish_namespace',
  'subscribe_namespace',
  'subscribe_tracks',
] as const

/**
 * Message types that open a control stream. Draft-17 collapsed CLIENT_SETUP
 * and SERVER_SETUP into a single SETUP, so all three appear here and the
 * draft's map decides which exist.
 */
export const CONTROL_STREAM_OPENERS = [
  'setup',
  'client_setup',
  'server_setup',
] as const

/**
 * Whether this draft spreads its control plane over multiple streams.
 *
 * Before draft-17 a session has exactly one control stream, and requests ride
 * it; draft-16 gives SUBSCRIBE_NAMESPACE a stream of its own.
 */
export function hasRequestStreams(draft: SupportedDraft): boolean {
  return Number(draft) >= 17
}

/** Wire ids for a set of message names, skipping any the draft doesn't define. */
function wireIds(draft: SupportedDraft, names: readonly string[]): Set<number> {
  const map = getMessageIdMap(draft)
  const ids = new Set<number>()
  for (const name of names) {
    const id = map.get(name)
    if (id != null) ids.add(Number(id))
  }
  return ids
}

const openerCache = new Map<
  SupportedDraft,
  { control: Set<number>; request: Set<number> }
>()

/** The messages that open a bidirectional stream of their own. */
function requestOpeners(draft: SupportedDraft): readonly string[] {
  if (hasRequestStreams(draft)) return REQUEST_STREAM_OPENERS
  // draft-16 Section 3.3: "This specification only specifies two uses of bidirectional
  // streams, the control stream, which begins with CLIENT_SETUP, and
  // SUBSCRIBE_NAMESPACE."
  return draft === '16' ? ['subscribe_namespace'] : []
}

const FETCH_HEADER = 0x05
/** draft-18 Section 11.5.1: a stream of this type carries padding. */
const PADDING = 0x132b3e28

/**
 * Whether `type` is one the draft gives a data stream.
 *
 * Drafts 12 to 17 name SUBGROUP_HEADER's types twice, in the table of
 * unidirectional streams and in the header's own section, and the two differ.
 * A type that either one names is data; one that neither names is unknown.
 *
 * From draft-16 the types with SUBGROUP_ID_MODE 0b11 (0x16, 0x17, 0x1E, 0x1F
 * and so on) have SUBGROUP_HEADER's form but are "invalid"
 * (draft-16 Section 10.4.2): still data, whose header then fails to decode.
 */
function isDataStreamType(type: number, draft: SupportedDraft): boolean {
  if (type === FETCH_HEADER) return true
  const n = Number(draft)
  const within = (from: number, to: number) => type >= from && type <= to
  // draft-07 Table 5, draft-08 to draft-10 Table 8
  if (n <= 10) return type === 0x04
  // draft-11 Table 9 and draft-11 Table 11
  if (n === 11) return within(0x08, 0x0d)
  // draft-12 and draft-13: Table 10 and Table 13, which has neither 0x16 nor 0x17
  if (n <= 13) return within(0x08, 0x0d) || within(0x10, 0x15) || within(0x18, 0x1d)
  // draft-14 Table 4, whose range covers 0x16 and 0x17 though Table 7 omits them
  if (n === 14) return within(0x10, 0x1d)
  // draft-15 Table 3, likewise, and Table 6, which adds the types without a priority
  if (n === 15) return within(0x10, 0x1d) || within(0x30, 0x35) || within(0x38, 0x3d)
  // draft-16 Section 10.4.2, as in draft-17: the form 0b00X1XXXX
  if (n <= 17) return type <= 0x3f && (type & 0x10) !== 0
  // draft-18 to draft-20 Table 3, draft-21 to draft-23 Table 2: 0b0XX1XXXX, and PADDING
  return type === PADDING || (type <= 0x7f && (type & 0x10) !== 0)
}

export function streamOpeners(draft: SupportedDraft) {
  let cached = openerCache.get(draft)
  if (!cached) {
    cached = {
      control: wireIds(draft, CONTROL_STREAM_OPENERS),
      request: wireIds(draft, requestOpeners(draft)),
    }
    openerCache.set(draft, cached)
  }
  return cached
}

/**
 * What a stream is, judged by its direction and opening bytes.
 *
 * 'unknown' means the draft gives the type no meaning in that direction: "an
 * unknown stream type" on a unidirectional stream (draft-22 Section 6.4.1), or a
 * bidirectional stream that begins "with any other message type"
 * (draft-22 Section 6.3).
 *
 * 'pending' means the leading varint is not complete yet. Clients routinely
 * split a message's type, length and body across separate writes, so one byte
 * of a two-byte varint must not be mistaken for a verdict.
 */
export type OpenerVerdict = 'control' | 'request' | 'data' | 'unknown' | 'pending'

export function classifyStreamOpener(
  lead: Uint8Array,
  draft: SupportedDraft,
  bidi: boolean,
): OpenerVerdict {
  let msgType: number
  try {
    ;[msgType] = decodeVarintForDraft(draft, lead, 0)
  } catch {
    return 'pending'
  }
  const openers = streamOpeners(draft)
  // The control stream is bidirectional through draft-16, unidirectional after.
  if (bidi !== hasRequestStreams(draft) && openers.control.has(msgType)) return 'control'
  if (bidi) return openers.request.has(msgType) ? 'request' : 'unknown'
  return isDataStreamType(msgType, draft) ? 'data' : 'unknown'
}

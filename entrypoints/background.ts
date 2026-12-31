/**
 * Background service worker — message relay, draft detection, control message
 * decoding, stream data storage, and trace recording.
 *
 * Receives raw stream events from content scripts, detects MoQT draft from
 * the first control stream bytes, decodes control messages with the appropriate
 * codec, writes stream data directly to IndexedDB, and forwards metadata
 * to connected DevTools panels.
 */

import {
  carriesObjectProperties,
  parseDatagramFraming,
  readStreamHeader,
} from '@/entrypoints/devtools-panel/stream-framing'
import {
  controlMessageLength,
  decodeControlMessage,
  getCodec,
  isIncomplete,
  receiveLimit,
} from '@/src/codec/control-message'
import { getMessageIdMap } from '@/src/codec/message-ids'
import {
  DECODE_ERROR_MESSAGE_TYPE,
  MAX_DECODE_ERROR_RAW,
} from '@/src/trace/decode-error'
import { TrackRegistry, type TrackFields } from '@moqtap/inspect'
import { detectAnnexB } from '@moqtap/media/annexb'
import type { PayloadMediaInfo } from '@moqtap/media/bmff'
import {
  detectContentType,
  detectPayloadMedia,
  detectStreamMedia,
  type StreamContentType,
} from '@/src/detect/content-detect'
import { decodeVarintForDraft } from '@/src/codec/varint'
import { classifyStreamOpener } from '@/src/detect/control-streams'
import {
  couldBeControlStream,
  detectFromControlStream,
  resolveNegotiatedProtocol,
  type DetectionResult,
  type NegotiatedProtocol,
} from '@/src/detect/draft-detect'
import type {
  BackgroundToPanelMsg,
  ContentToBackgroundMsg,
  ExclusionEntry,
  PanelToBackgroundMsg,
  WebTransportOptionsInfo,
} from '@/src/messaging/types'
import { base64ToBytes, bytesToBase64 } from '@/src/messaging/types'
import {
  appendStreamData,
  clearAllData,
  clearSessionData,
  flushStream,
  getKnownSessionIds,
  getSessionTabMap,
  loadStreamData,
  saveSessionTab,
  setAdditionalEvictionFn,
  startEvictionTimer,
} from '@/src/storage/chunk-store'
import {
  appendDatagram,
  clearAllDatagramData,
  clearDatagramData,
  evictStaleDatagramPages,
  flushDatagramHeap,
  getDatagramGroups,
  loadDatagramGroupData,
} from '@/src/storage/datagram-store'
import { startAccount } from '@/src/account/browser-account'
import { setWorkerScript, startCli, workerScriptRegistered } from '@/src/cli/browser-cli'
import { storageArea } from '@/src/account/stores'
import { readWorkersMsg } from '@/src/workers/messages'
import { TabReports } from '@/src/workers/reports'
import { WorkerHook } from '@/src/workers/registration'
import { openedSession, panelSessionOpened } from '@/src/messaging/session-opened'
import { isImpairPageMsg } from '@/src/impair/messages'
import {
  acceptAutoExclusion,
  bareOrigin,
  EXCLUSIONS_KEY,
  type ExclusionSender,
  readExclusions,
  withExclusion,
  withoutExclusion,
} from '@/src/storage/worker-exclusions'
import { type DatagramCodec, readDatagram } from '@/src/codec/datagram'
import { NONZERO_PADDING, readPadding } from '@/src/codec/padding'
import { createExtensionRecorder, DATAGRAM_SID_BASE } from '@/src/trace/index'
import type { SupportedDraft } from '@/src/types/common'
import type { CollectorStatus } from '@/src/intercept/collector-presence'
import type { TraceRecorder } from '@moqtap/trace'

interface TabState {
  sessions: Map<string, SessionRecord>
  /** Connections the page opened before DevTools that were never captured */
  missedConnections: number
}

interface SessionRecord {
  sessionId: string
  url: string
  createdAt: number
  /** Parseable subset of the WebTransport constructor options */
  options?: WebTransportOptionsInfo
  /**
   * The application protocol the server selected, once it is visible.
   *
   * Together with `options.protocols` (the offer) this is the WebTransport
   * version negotiation draft-21 §6.2 names, and for drafts 15+ it is the only
   * thing on the connection that says which draft this is.
   */
  negotiatedProtocol?: string
  /** Frame ID — 0 for main frame, non-zero for iframes */
  frameId: number
  collector?: CollectorStatus
  /** The session goes through the moqtap CLI. */
  cli?: true
  cliSession?: string
  streams: Map<number, StreamRecord>
  closed: boolean
  closedReason?: string
  /** Draft detection state */
  detection: DetectionResult | null
  detectedDraft: SupportedDraft | null
  /** Accumulated bytes per stream for buffered detection/decoding */
  streamBuffers: Map<number, { data: Uint8Array; direction: 'tx' | 'rx' }[]>
  /** Total bytes held in streamBuffers, against DETECTION_BUDGET_BYTES */
  detectionBytes: number
  /** Streams whose leading bytes proved they are not a control stream */
  detectionRuledOut: Set<number>
  /** Whether we've attempted detection on this session */
  detectionAttempted: boolean
  /**
   * Streams carrying control-plane messages, keyed by stream id.
   *
   * A map rather than a single id because the control plane stopped being one
   * stream in draft-17: the control stream became a pair of unidirectional
   * streams, and each request (SUBSCRIBE, PUBLISH, FETCH, …) gets its own
   * bidirectional stream. Through draft-16 this holds exactly one entry.
   */
  controlStreams: Map<number, ControlStreamState>
  /**
   * The MAX_CONTROL_MESSAGE_SIZE each side's SETUP advertised, keyed by the
   * direction that SETUP travelled. Drafts that have the option only.
   */
  maxControlMessageSize: { tx?: bigint; rx?: bigint }
  /** Trace recorder for this session (only if MoQT detected) */
  recorder: TraceRecorder | null
  /** Datagrams written to `recorder`; the next takes `DATAGRAM_SID_BASE` plus this */
  recordedDatagrams: bigint
  /** History of decoded control messages for replay */
  controlMessages: ControlMessageRecord[]
  /** Track registry: subscribeId -> track info */
  tracks: Map<string, TrackRecord>
  /** Keeps `tracks` up to date from the session's control messages */
  trackRegistry: TrackRegistry<TrackRecord>
  /** Whether stream data recording is active (default true) */
  streamRecording: boolean
  /** Stream IDs whose data should be discarded (cleared while still open) */
  discardedStreamIds: Set<number>
}

/** A stream carrying control-plane messages, with its own decode state. */
interface ControlStreamState {
  /**
   * 'control' is the session control stream — bidirectional through draft-16,
   * one unidirectional stream per direction from draft-17. 'request' is a
   * bidirectional stream carrying one request and its responses: every request
   * from draft-17, SUBSCRIBE_NAMESPACE in draft-16.
   */
  role: 'control' | 'request'
  /** Message type of the first decoded message, which names a request stream */
  firstMessageType?: string
  /**
   * Reassembly per direction: through draft-16 both directions share the one
   * control stream, and a draft-17+ request stream carries the request one
   * way and its responses the other.
   */
  tx: DirectionDecodeState
  rx: DirectionDecodeState
}

interface DirectionDecodeState {
  /** Leftover bytes of a message that spanned chunks */
  remainder: Uint8Array | null
  /**
   * Set once a message's Type and Length themselves would not read, or its
   * Length is over the receiver's limit before its body has arrived, so
   * there is no next message to find. A bad message inside its Length is
   * reported and skipped instead.
   */
  undecodable?: boolean
}

function newControlState(
  role: ControlStreamState['role'],
): ControlStreamState {
  return {
    role,
    tx: { remainder: null },
    rx: { remainder: null },
  }
}

/**
 * A track as the background knows it. Identical to the shared shape the
 * registry fills in — the panel's copy adds display-only fields on top.
 */
type TrackRecord = TrackFields

interface StreamRecord {
  streamId: number
  direction: 'tx' | 'rx'
  closed: boolean
  /** The stream ended with a FIN, not a reset or the page going away */
  finished?: boolean
  byteCount: number
  /** Bidirectional stream, as reported by the page-side hook */
  bidi?: boolean
  contentType?: StreamContentType
  trackAlias?: number
  /** Request id from a fetch stream's header — a fetch has no track alias */
  fetchRequestId?: number
  /** ISO BMFF media info from first object payload */
  mediaInfo?: PayloadMediaInfo
  /** RFC 6381 codec string when the payload is a raw elementary stream */
  codecString?: string
  /** An object in the first chunk carries an Object Properties block */
  objectProperties?: boolean
  firstDataAt?: number
  /** Whether a stream-opened event has been written to the trace recorder */
  openedRecorded?: boolean
  /** Opening bytes held while the stream's leading varint is incomplete */
  controlLead?: Uint8Array
  /** Its first captured bytes are the ones it opened with */
  sawOpening?: boolean
  /** The type it opened with, when the draft gives it no meaning in the stream's direction */
  unknownType?: number
  /** Set once the stream's opening bytes proved it is not control-plane */
  notControlPlane?: boolean
  /** Opening bytes held while the data stream header is incomplete */
  headerLead?: Uint8Array
  /** Set once the header was read, or proved not to be one */
  headerRead?: boolean
}

interface ControlMessageRecord {
  /**
   * Stream the message arrived on — names the request it belongs to in
   * draft-17+. Absent for a datagram.
   */
  streamId?: number
  direction: 'tx' | 'rx'
  timestamp: number
  decoded: string | null
  messageType: string
  raw: string
  /** Stack trace from the call site (tx messages only, ephemeral) */
  stack?: string
}

/** Per-tab state */
const tabStates = new Map<number, TabState>()

/** Connected DevTools panel ports, keyed by tabId */
const panelPorts = new Map<number, Browser.runtime.Port>()

/** Connected bridge ports (content script ISOLATED world), keyed by tabId → frameId → port */
const bridgePorts = new Map<number, Map<number, Browser.runtime.Port>>()

/** Tabs that have been activated (instrumentation forwarding enabled) */
const activatedTabs = new Set<number>()

function getTabState(tabId: number): TabState {
  let state = tabStates.get(tabId)
  if (!state) {
    state = { sessions: new Map(), missedConnections: 0 }
    tabStates.set(tabId, state)
  }
  return state
}

function sendTrackUpdate(tabId: number, sessionId: string, track: TrackRecord) {
  sendToPanel(tabId, {
    type: 'panel:track-update',
    sessionId,
    subscribeId: track.subscribeId,
    trackAlias: track.trackAlias,
    trackNamespace: track.trackNamespace,
    trackName: track.trackName,
    direction: track.direction,
    via: track.via,
    status: track.status,
    errorReason: track.errorReason,
    subscribedAt: track.subscribedAt,
    subscribeOkAt: track.subscribeOkAt,
    subscribeErrorAt: track.subscribeErrorAt,
    subscribeDoneAt: track.subscribeDoneAt,
  })
}

function sendToPanel(tabId: number, msg: BackgroundToPanelMsg) {
  const port = panelPorts.get(tabId)
  if (port) {
    try {
      port.postMessage(msg)
    } catch {
      panelPorts.delete(tabId)
    }
  }
}

// ── Batched panel notifications for high-frequency messages ──────
// Instead of sending one port.postMessage per stream chunk / datagram,
// we accumulate them and flush periodically.  This reduces the number
// of IPC messages from O(objects) to O(time / BATCH_INTERVAL), which
// prevents the panel from freezing when it returns from background.

const BATCH_INTERVAL = 50 // ms — 20 flushes/sec, barely perceptible latency
const pendingBatches = new Map<number, BackgroundToPanelMsg[]>()
let batchTimer: ReturnType<typeof setTimeout> | null = null

function queueForPanel(tabId: number, msg: BackgroundToPanelMsg) {
  let items = pendingBatches.get(tabId)
  if (!items) {
    items = []
    pendingBatches.set(tabId, items)
  }
  items.push(msg)
  if (!batchTimer) {
    batchTimer = setTimeout(flushPanelBatches, BATCH_INTERVAL)
  }
}

function flushPanelBatches() {
  batchTimer = null
  for (const [tabId, items] of pendingBatches) {
    if (items.length === 0) continue
    const batch = items.splice(0)
    sendToPanel(tabId, { type: 'panel:batch', items: batch })
  }
}

/**
 * Bytes of candidate stream data retained per session while trying to detect
 * MoQT, before we give up and release them.
 *
 * Without a ceiling this buffer never drains on a session that isn't MoQ at
 * all: detection never succeeds, so every chunk of every stream is retained
 * for the life of the session. The value is far above what detection needs —
 * MoQ clients send CLIENT_SETUP as their very first bytes — and only counts
 * bidirectional streams.
 */
const DETECTION_BUDGET_BYTES = 256 * 1024

/**
 * First few bytes of a stream, gathered across however many chunks they
 * arrived in — enough for couldBeControlStream to read the leading varint.
 * Clients routinely split a control message's type, length and body across
 * separate writes, so the first chunk alone can be a single byte.
 */
function leadingBytes(chunks: { data: Uint8Array }[], max = 9): Uint8Array {
  const out = new Uint8Array(max)
  let n = 0
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.data.length && n < max; i++) {
      out[n++] = chunk.data[i]
    }
    if (n >= max) break
  }
  return out.subarray(0, n)
}

/**
 * Bytes of a stream's opening we will hold while its leading varint is still
 * incomplete. A message type varint is at most 9 bytes — the longest MoQT
 * form, draft-17 §1.4.1 — so a stream that has not resolved within this is
 * not one we can classify.
 */
const MAX_OPENER_LEAD = 16

/**
 * Find or establish the control-plane state for a stream.
 *
 * Detection finds the first control stream. Others appear throughout the
 * session — from draft-17 a request stream per SUBSCRIBE, PUBLISH, FETCH and
 * so on, in draft-16 one per SUBSCRIBE_NAMESPACE — so an unclassified stream
 * is judged by its direction and opening bytes.
 *
 * Known limitation: a stream whose first chunk arrived before the draft was
 * known cannot be classified, because the ids to match against are
 * draft-specific. The spec allows a request stream to arrive before the
 * control stream, so such a stream is treated as data. In practice SETUP is
 * the first thing an endpoint writes.
 */
function controlStreamFor(
  session: SessionRecord,
  stream: StreamRecord,
  bytes: Uint8Array,
  isFirstChunk: boolean,
): ControlStreamState | null {
  const existing = session.controlStreams.get(stream.streamId)
  if (existing) return existing
  if (stream.notControlPlane) return null

  const draft = session.detectedDraft
  if (!draft) return null

  // Only a stream's opening bytes classify it: mid-stream payload could say
  // anything. `controlLead` is set only while a verdict is pending.
  const prior = stream.controlLead
  if (!isFirstChunk && !prior) return null

  const lead = prior ? concatBytes(prior, bytes) : bytes
  const verdict = classifyStreamOpener(lead, draft, stream.bidi === true)

  if (verdict === 'pending') {
    if (lead.length >= MAX_OPENER_LEAD) {
      stream.notControlPlane = true
      stream.controlLead = undefined
    } else {
      stream.controlLead = lead
    }
    return null
  }

  stream.controlLead = undefined
  if (verdict === 'data' || verdict === 'unknown') {
    stream.notControlPlane = true
    if (verdict === 'unknown' && stream.sawOpening)
      stream.unknownType = decodeVarintForDraft(draft, lead, 0)[0]
    return null
  }

  // Hand the earlier chunks to the decoder as this stream's reassembly
  // remainder, so bytes held back while classifying are not lost.
  const state = newControlState(verdict)
  // The opening bytes come from the side that opened the stream.
  state[stream.direction].remainder = prior ?? null
  session.controlStreams.set(stream.streamId, state)
  return state
}

/**
 * Read a data stream's header with the session's draft, holding the opening
 * bytes until the header is whole. True when it was read from this chunk.
 */
function readHeader(
  stream: StreamRecord,
  bytes: Uint8Array,
  draft: string | null | undefined,
): boolean {
  if (!draft) {
    // The first bytes are gone by the time a draft is known.
    stream.headerRead = true
    return false
  }
  const lead = stream.headerLead ? concatBytes(stream.headerLead, bytes) : bytes
  const header = readStreamHeader(lead, draft)
  if (header.state === 'pending') {
    stream.headerLead = lead
    return false
  }
  stream.headerLead = undefined
  stream.headerRead = true
  if (header.state === 'invalid') return false

  const framing = header.framing
  stream.trackAlias = framing.headerFields.trackAlias
  // Fetch streams identify their track by the request id in the header; only
  // subgroup streams carry an alias.
  stream.fetchRequestId = framing.headerFields.requestId
  if (carriesObjectProperties(framing)) stream.objectProperties = true

  const obj = framing.objects[0]
  if (obj) {
    const end = Math.min(obj.payloadOffset + obj.payloadLength, lead.length)
    if (end > obj.payloadOffset) {
      const payload = lead.subarray(obj.payloadOffset, end)
      const media = detectPayloadMedia(payload)
      if (media) {
        stream.contentType = 'fmp4'
        stream.mediaInfo = media
      } else {
        // Not a container — the object may be a raw codec frame
        const annexb = detectAnnexB(payload)
        if (annexb) {
          stream.contentType = annexb.codec
          stream.codecString = annexb.codecString
        }
      }
    }
  }
  return true
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a)
  out.set(b, a.length)
  return out
}

/**
 * What the transport negotiated for this session, as draft detection wants it.
 *
 * Both halves come from the page-side hook: the offer is the `protocols`
 * member of WebTransportOptions, captured when the page constructs the
 * session, and the selection is the session's `protocol` attribute, which
 * arrives later because it does not exist until `ready` resolves.
 */
function negotiatedFor(session: SessionRecord): NegotiatedProtocol {
  return {
    selected: session.negotiatedProtocol,
    offered: session.options?.protocols,
  }
}

/** Try to detect MoQT draft from accumulated bytes on a given stream.
 *  Returns track updates discovered during initial message decoding. */
function attemptDetection(
  session: SessionRecord,
  streamId: number,
): TrackRecord[] {
  if (session.detectionAttempted) return []

  const chunks = session.streamBuffers.get(streamId)
  if (!chunks || chunks.length === 0) return []

  // Concatenate chunks
  const totalLen = chunks.reduce((s, c) => s + c.data.length, 0)
  const buf = new Uint8Array(totalLen)
  let offset = 0
  for (const chunk of chunks) {
    buf.set(chunk.data, offset)
    offset += chunk.data.length
  }

  const result = detectFromControlStream(buf, negotiatedFor(session))

  // If detection returned 'unknown', this stream may not be the control stream.
  // Don't mark as attempted — another stream might be the control stream.
  if (result.protocol === 'unknown') return []

  session.detectionAttempted = true
  session.detection = result
  const state = newControlState('control')
  session.controlStreams.set(streamId, state)

  if (result.protocol === 'moqt') {
    session.detectedDraft = result.draft

    // Create trace recorder for MoQT sessions
    session.recorder = createExtensionRecorder(result.draft, session.url)

    // Through draft-16 both directions share one bidirectional stream, so the
    // chunks go in arrival order, each to its own direction's reassembly.
    const trackUpdates: TrackRecord[] = []
    for (const chunk of chunks) {
      trackUpdates.push(
        ...decodeControlBytes(session, streamId, state, chunk.data, chunk.direction)
          .trackUpdates,
      )
    }
    return trackUpdates
  }
  return []
}


/**
 * Record a control message that will not decode, beside the ones that did.
 * The bytes go with it so the violation can be read off the wire.
 */
function reportUndecodable(
  session: SessionRecord,
  streamId: number | undefined,
  bytes: Uint8Array,
  direction: 'tx' | 'rx',
  code: string | null,
  reason: string,
  datagram = false,
  /** The bytes parse and break a rule (SPEC.md Event 6 `"ek"` `"protocol"`) */
  protocol = false,
): ControlMessageRecord {
  const record: ControlMessageRecord = {
    ...(streamId !== undefined ? { streamId } : {}),
    direction,
    timestamp: Date.now(),
    decoded: JSON.stringify({
      ...(code !== null ? { code } : {}),
      reason,
      length: bytes.length,
      ...(datagram ? { datagram: true } : {}),
      ...(protocol ? { kind: 'protocol' } : {}),
    }),
    messageType: DECODE_ERROR_MESSAGE_TYPE,
    raw: bytesToBase64(bytes.subarray(0, MAX_DECODE_ERROR_RAW)),
  }
  session.controlMessages.push(record)
  return record
}

/**
 * Decode every complete control message in one direction's bytes on one
 * control-plane stream, reassembling messages that span chunks.
 *
 * Every control message declares its length, so one that will not decode is
 * reported and skipped and the next is read. Only bytes whose Type and Length
 * will not read stop the direction.
 */
function decodeControlBytes(
  session: SessionRecord,
  streamId: number,
  state: ControlStreamState,
  data: Uint8Array,
  direction: 'tx' | 'rx',
  stack?: string,
): { records: ControlMessageRecord[]; trackUpdates: TrackRecord[] } {
  const records: ControlMessageRecord[] = []
  const trackUpdates: TrackRecord[] = []
  const draft = session.detectedDraft
  if (!draft) return { records, trackUpdates }
  const dir = state[direction]
  if (dir.undecodable) return { records, trackUpdates }

  const buf =
    dir.remainder && dir.remainder.length > 0
      ? concatBytes(dir.remainder, data)
      : data
  dir.remainder = null
  const limit = receiveLimit(
    draft,
    session.maxControlMessageSize[direction === 'tx' ? 'rx' : 'tx'],
  )

  let offset = 0
  while (offset < buf.length) {
    const remaining = buf.subarray(offset)
    const frame = controlMessageLength(remaining, draft)
    if (frame === 'incomplete') break
    if (frame === 'invalid') {
      dir.undecodable = true
      records.push(
        reportUndecodable(
          session,
          streamId,
          remaining,
          direction,
          'INVALID_VARINT',
          'The message type or length does not read.',
        ),
      )
      return { records, trackUpdates }
    }
    if (frame > remaining.length) {
      // A Length over the limit fails from the header alone; waiting for its
      // body would hold every later byte, possibly for good.
      const header = decodeControlMessage(remaining, draft, limit)
      if (!header.ok && !isIncomplete(header.error)) {
        dir.undecodable = true
        records.push(
          reportUndecodable(
            session,
            streamId,
            remaining,
            direction,
            header.error.code,
            header.error.message,
          ),
        )
        return { records, trackUpdates }
      }
      break // wait for the rest of it
    }
    const message = remaining.subarray(0, frame)
    offset += frame

    let result: ReturnType<typeof decodeControlMessage>
    try {
      result = decodeControlMessage(message, draft, limit)
    } catch (e) {
      records.push(
        reportUndecodable(
          session,
          streamId,
          message,
          direction,
          'DECODER_THREW',
          e instanceof Error ? e.message : String(e),
        ),
      )
      continue
    }
    if (!result.ok) {
      records.push(
        reportUndecodable(
          session,
          streamId,
          message,
          direction,
          result.error.code,
          result.error.message,
        ),
      )
      continue
    }

    const msg = result.value
    const msgType =
      'type' in msg && typeof msg.type === 'string' ? msg.type : 'unknown'
    const record: ControlMessageRecord = {
      streamId,
      direction,
      timestamp: Date.now(),
      decoded: jsonSafe(msg),
      messageType: msgType,
      raw: bytesToBase64(message),
      stack: direction === 'tx' ? stack : undefined,
    }
    session.controlMessages.push(record)
    records.push(record)
    state.firstMessageType ??= msgType
    if (msgType === 'setup' && limit !== undefined) {
      const options = msg.options as { max_control_message_size?: bigint }
      session.maxControlMessageSize[direction] =
        options.max_control_message_size
    }

    // streamId matters from draft-17: responses there carry no request id,
    // so the request stream they arrive on is what identifies them.
    const trackUpdate = session.trackRegistry.apply(
      msgType,
      msg as unknown as Record<string, unknown>,
      { direction, streamId, timestamp: record.timestamp },
    )
    if (trackUpdate) trackUpdates.push(trackUpdate)

    if (session.recorder) {
      const wireId = getMessageIdMap(draft).get(msgType)
      session.recorder.record({
        type: 'control',
        seq: session.controlMessages.length - 1,
        timestamp: Math.round(performance.now() * 1000),
        direction: direction === 'tx' ? 0 : 1,
        messageType: wireId != null ? Number(wireId) : 0,
        message: msg as unknown as Record<string, unknown>,
        // Recorded so a reader can pair a draft-17+ response with its
        // request. Optional in the format, so older readers ignore it.
        streamId: BigInt(streamId),
      })
    }
  }

  // Save leftover bytes for reassembly with this direction's next chunk
  dir.remainder = offset < buf.length ? buf.slice(offset) : null

  return { records, trackUpdates }
}

/**
 * Safely JSON-stringify a decoded message, handling bigint and Uint8Array.
 *
 * Values that lose their type through JSON round-tripping are wrapped in
 * tagged objects so the panel can recover the original type:
 *   bigint       → { __t: "n", v: "<decimal>" }
 *   Uint8Array   → { __t: "b", v: "<hex>" }
 */
function jsonSafe(obj: unknown): string | null {
  try {
    return JSON.stringify(obj, (_key, value) => {
      if (typeof value === 'bigint') return { __t: 'n', v: value.toString() }
      if (value instanceof Uint8Array) {
        return {
          __t: 'b',
          v: Array.from(value)
            .map((b) => b.toString(16).padStart(2, '0'))
            .join(''),
        }
      }
      return value
    })
  } catch {
    return null
  }
}

/** Replay current state to a newly connected panel */
function replayState(tabId: number) {
  const state = tabStates.get(tabId)
  if (!state) return

  for (const session of state.sessions.values()) {
    sendToPanel(tabId, panelSessionOpened(session))

    if (session.negotiatedProtocol) {
      sendToPanel(tabId, {
        type: 'panel:session:protocol',
        sessionId: session.sessionId,
        protocol: session.negotiatedProtocol,
      })
    }

    // Replay detection result
    if (session.detection) {
      sendToPanel(tabId, {
        type: 'panel:detection',
        sessionId: session.sessionId,
        result: session.detection,
      })
    }

    // Replay control messages
    for (const msg of session.controlMessages) {
      sendToPanel(tabId, {
        type: 'panel:control-message',
        sessionId: session.sessionId,
        streamId: msg.streamId,
        direction: msg.direction,
        timestamp: msg.timestamp,
        decoded: msg.decoded,
        messageType: msg.messageType,
        raw: msg.raw,
        stack: msg.stack,
      })
    }

    // Replay track registry
    for (const track of session.tracks.values()) {
      sendTrackUpdate(tabId, session.sessionId, track)
    }

    // Replay stream recording state
    if (!session.streamRecording) {
      sendToPanel(tabId, {
        type: 'panel:stream-recording',
        sessionId: session.sessionId,
        recording: false,
      })
    }

    // Replay stream metadata (data is in memory buffer + IDB pages)
    for (const stream of session.streams.values()) {
      if (stream.byteCount > 0) {
        sendToPanel(tabId, {
          type: 'panel:stream:info',
          sessionId: session.sessionId,
          streamId: stream.streamId,
          direction: stream.direction,
          byteCount: stream.byteCount,
          contentType: stream.contentType ?? 'binary',
          trackAlias: stream.trackAlias,
          fetchRequestId: stream.fetchRequestId,
          mediaInfo: stream.mediaInfo,
          codecString: stream.codecString,
          objectProperties: stream.objectProperties,
          bidi: stream.bidi,
          unknownType: stream.unknownType,
          ...(session.controlStreams.has(stream.streamId)
            ? {
                isControl: true,
                controlRole: session.controlStreams.get(stream.streamId)!.role,
              }
            : {}),
          firstDataAt: stream.firstDataAt,
          closed: stream.closed,
          ...(stream.finished ? { finished: true } : {}),
        })
      }
    }

    // Replay datagram group metadata
    const dgGroups = getDatagramGroups(session.sessionId)
    for (const [gk, group] of dgGroups) {
      sendToPanel(tabId, {
        type: 'panel:datagram-group:info',
        sessionId: session.sessionId,
        groupKey: gk,
        trackAlias: group.trackAlias,
        groupId: group.groupId,
        direction: group.direction,
        byteCount: group.totalPayloadBytes,
        datagramCount: group.count,
        contentType: group.contentType,
        mediaInfo: group.mediaInfo,
        objectProperties: group.objectProperties,
        firstDataAt: group.firstTimestamp,
        closed: group.closed,
      })
    }

    if (session.closed) {
      sendToPanel(tabId, {
        type: 'panel:session:closed',
        sessionId: session.sessionId,
        reason: session.closedReason,
      })
    }
  }
}

/** Send activation signal to a tab's bridge content script via persistent port */
function activateTab(tabId: number) {
  if (activatedTabs.has(tabId)) return
  const framePorts = bridgePorts.get(tabId)
  if (!framePorts || framePorts.size === 0) return // Bridge not connected yet — will activate when it connects
  activatedTabs.add(tabId)
  for (const [frameId, port] of framePorts) {
    try {
      port.postMessage({ type: 'activate-tab' })
    } catch {
      framePorts.delete(frameId)
    }
  }
  if (framePorts.size === 0) {
    activatedTabs.delete(tabId)
    bridgePorts.delete(tabId)
  }
}

/** Handle bridge ready — page (re)loaded. Close stale sessions and re-activate.
 *  Only closes existing sessions when the main frame (frameId 0) reconnects,
 *  since that implies a full page navigation. Iframe reconnects don't affect
 *  sessions from other frames. */
function handleBridgeReady(tabId: number, frameId: number) {
  // Only main frame navigation should close existing sessions
  if (frameId === 0) {
    const existing = tabStates.get(tabId)
    if (existing) {
      for (const session of existing.sessions.values()) {
        if (!session.closed) {
          for (const stream of session.streams.values()) {
            if (!stream.closed) {
              stream.closed = true
              if (session.recorder) {
                session.recorder.recordStreamClosed(BigInt(stream.streamId))
              }
              queueForPanel(tabId, {
                type: 'panel:stream:closed',
                sessionId: session.sessionId,
                streamId: stream.streamId,
              })
            }
          }

          session.closed = true
          session.closedReason = 'page reloaded'
          if (session.recorder?.recording) {
            session.recorder.annotate('page-reload', {})
            session.recorder.finalize()
          }
          sendToPanel(tabId, {
            type: 'panel:session:closed',
            sessionId: session.sessionId,
            reason: 'page reloaded',
          })
        }
      }
      if (existing.missedConnections > 0) {
        existing.missedConnections = 0
        sendToPanel(tabId, { type: 'panel:instrumented', missedConnections: 0 })
      }
    }

    activatedTabs.delete(tabId)
  }

  if (panelPorts.has(tabId)) {
    if (activatedTabs.has(tabId)) {
      // Tab already activated — just activate the new frame's bridge directly
      const framePorts = bridgePorts.get(tabId)
      const framePort = framePorts?.get(frameId)
      if (framePort) {
        try {
          framePort.postMessage({ type: 'activate-tab' })
        } catch {
          /* port dead */
        }
      }
    } else {
      activateTab(tabId)
    }
  }
}

/** Handle a content-to-background message from the bridge port */
function handleContentMessage(
  message: ContentToBackgroundMsg,
  tabId: number,
  frameId: number,
  sender: ExclusionSender | undefined,
) {
  // bridge:ready is handled by the port connection itself; this guard keeps it
  // out of the switch below.
  if (message.type === 'bridge:ready') return

  const state = getTabState(tabId)

  switch (message.type) {
    case 'session:opened': {
      const tracks = new Map<string, TrackRecord>()
      const record: SessionRecord = {
        ...openedSession(message, frameId),
        streams: new Map(),
        closed: false,
        detection: null,
        detectedDraft: null,
        streamBuffers: new Map(),
        detectionBytes: 0,
        detectionRuledOut: new Set(),
        detectionAttempted: false,
        controlStreams: new Map(),
        maxControlMessageSize: {},
        recorder: null,
        recordedDatagrams: 0n,
        controlMessages: [],
        tracks,
        trackRegistry: new TrackRegistry(tracks, (fields) => ({ ...fields })),
        streamRecording: true,
        discardedStreamIds: new Set(),
      }
      state.sessions.set(message.sessionId, record)

      // Persist session→tab mapping so cleanupOrphanedData can identify
      // which tab owns this session even after a SW restart.
      saveSessionTab(message.sessionId, tabId)

      sendToPanel(tabId, panelSessionOpened(record))
      break
    }

    case 'session:protocol': {
      const session = state.sessions.get(message.sessionId)
      if (!session) break
      session.negotiatedProtocol = message.protocol

      sendToPanel(tabId, {
        type: 'panel:session:protocol',
        sessionId: message.sessionId,
        protocol: message.protocol,
      })

      // Usually this lands before a byte of SETUP is written — an application
      // cannot open a stream until `ready` resolves, and that is what makes
      // the pick visible. When it does not, detection has already run on
      // weaker evidence, and an authoritative answer that arrives late is
      // still worth taking: `via: 'unidentified'` means nothing named the
      // draft and the newest supported one was assumed.
      //
      // Only the label is corrected. Control messages already decoded stay
      // decoded as they were, so this deliberately does not fire once a
      // stronger reading is on record.
      if (
        session.detection?.protocol === 'moqt' &&
        session.detection.evidence.via === 'unidentified'
      ) {
        const resolved = resolveNegotiatedProtocol(negotiatedFor(session))
        if (
          resolved.ok &&
          resolved.draft &&
          resolved.draft !== session.detectedDraft
        ) {
          session.detection = {
            protocol: 'moqt',
            draft: resolved.draft,
            evidence: {
              via: 'negotiated-protocol',
              protocol: resolved.protocol,
              source: resolved.source,
            },
          }
          session.detectedDraft = resolved.draft
          sendToPanel(tabId, {
            type: 'panel:detection',
            sessionId: message.sessionId,
            result: session.detection,
          })
        }
      }
      break
    }

    case 'stream:data': {
      const session = state.sessions.get(message.sessionId)
      if (!session) break

      // Port uses structured clone for ArrayBuffer. Keep base64 string
      // fallback for robustness (e.g. if sendMessage is ever used).
      const bytes =
        typeof message.data === 'string'
          ? base64ToBytes(message.data)
          : new Uint8Array(message.data)

      let stream = session.streams.get(message.streamId)
      const isFirstChunk = !stream

      if (!stream) {
        stream = {
          streamId: message.streamId,
          direction: message.direction,
          closed: false,
          byteCount: 0,
          bidi: message.bidi,
          sawOpening: message.opens === true,
        }
        session.streams.set(message.streamId, stream)
      } else if (stream.bidi === undefined) {
        // A bidi stream's first chunk can be a read or a write, whichever the
        // page does first; take the flag from whichever arrives with it.
        stream.bidi = message.bidi
      }

      if (!stream.firstDataAt) stream.firstDataAt = Date.now()

      /**
       * True when this very message is what identified the control stream.
       *
       * The isControl marker rides first-chunk metadata, but detection rarely
       * lands on the first chunk: libraries commonly write a control message's
       * stream type, message type/length and body as separate writes, and
       * detection needs several bytes before it can decide. Without this the
       * marker is computed after detection has already stopped looking, and
       * the panel never learns which stream is the control stream — it shows
       * the raw stream id where it should say "MoQT Control".
       */
      let controlRoleLearned = false

      // Buffer stream data for detection, dropping each stream as soon as its
      // leading varint proves it is not a control stream — which is every
      // media stream, after two bytes. Deliberately not keyed on bidi/uni:
      // the control stream is bidirectional through draft-16 but a pair of
      // unidirectional streams from draft-17 on (§3.4 lists SETUP as
      // unidirectional stream type 0x2F00), so direction cannot stand in for
      // this test without breaking detection on one era or the other.
      if (
        !session.detectionAttempted &&
        !session.detectionRuledOut.has(message.streamId)
      ) {
        let chunks = session.streamBuffers.get(message.streamId)
        if (!chunks) {
          chunks = []
          session.streamBuffers.set(message.streamId, chunks)
        }
        chunks.push({ data: bytes, direction: message.direction })
        session.detectionBytes += bytes.length

        if (!couldBeControlStream(leadingBytes(chunks))) {
          session.detectionRuledOut.add(message.streamId)
          for (const chunk of chunks)
            session.detectionBytes -= chunk.data.length
          session.streamBuffers.delete(message.streamId)
        } else {
          const trackUpdates = attemptDetection(session, message.streamId)
          if (session.detection) {
            sendToPanel(tabId, {
              type: 'panel:detection',
              sessionId: message.sessionId,
              result: session.detection,
            })
            // Send detection-phase control messages to the panel
            // (replayState already ran before the buffer flush, so these
            // would otherwise never reach the panel)
            for (const msg of session.controlMessages) {
              sendToPanel(tabId, {
                type: 'panel:control-message',
                sessionId: message.sessionId,
                streamId: msg.streamId,
                direction: msg.direction,
                timestamp: msg.timestamp,
                decoded: msg.decoded,
                messageType: msg.messageType,
                raw: msg.raw,
                stack: msg.stack,
              })
            }
            for (const track of trackUpdates) {
              sendTrackUpdate(tabId, message.sessionId, track)
            }
            controlRoleLearned = session.controlStreams.has(message.streamId)
            // Detection consumed these; controlRemainder owns its own copy of
            // the leftover bytes, so nothing here is needed again.
            session.streamBuffers.clear()
            session.detectionBytes = 0
          } else if (session.detectionBytes > DETECTION_BUDGET_BYTES) {
            // Nothing decodable in the first quarter-megabyte of candidate
            // traffic. MoQ clients send SETUP as their first bytes, so this is
            // a plain WebTransport session — stop retaining data for a
            // detection that will never succeed.
            session.detectionAttempted = true
            session.streamBuffers.clear()
            session.detectionBytes = 0
          }
        }
      } else if (session.detectedDraft) {
        const wasKnown = session.controlStreams.has(message.streamId)
        const state = controlStreamFor(session, stream, bytes, isFirstChunk)
        if (state) {
          const { records, trackUpdates } = decodeControlBytes(
            session,
            message.streamId,
            state,
            bytes,
            message.direction,
            message.stack,
          )
          if (!wasKnown) controlRoleLearned = true
          for (const rec of records) {
            sendToPanel(tabId, {
              type: 'panel:control-message',
              sessionId: message.sessionId,
              streamId: rec.streamId,
              direction: rec.direction,
              timestamp: rec.timestamp,
              decoded: rec.decoded,
              messageType: rec.messageType,
              raw: rec.raw,
              stack: rec.stack,
            })
          }
          for (const track of trackUpdates) {
            sendTrackUpdate(tabId, message.sessionId, track)
          }
        }
      }

      // Skip data processing for control-plane streams when recording is
      // paused or the stream has been discarded (cleared while still open).
      const isControlStream = session.controlStreams.has(message.streamId)
      const skipData =
        !isControlStream &&
        (!session.streamRecording ||
          session.discardedStreamIds.has(message.streamId))

      // Bytes not kept break the run a header is read from.
      if (skipData) stream.headerRead = true
      if (!skipData) {
        // First-chunk processing: detect content type and parse stream framing
        let detectionUpdated = false
        if (isFirstChunk) stream.contentType = detectContentType(bytes)

        if (!isControlStream && !stream.headerRead) {
          if (stream.bidi || stream.unknownType !== undefined) {
            // Only unidirectional streams of a known type have a data header.
            if (!stream.controlLead) stream.headerRead = true
            if (stream.unknownType !== undefined) detectionUpdated = true
          } else if (stream.controlLead) {
            // Still possibly a control stream: hold the bytes until it is not.
            stream.headerLead = stream.controlLead
          } else if (
            readHeader(stream, bytes, session.detectedDraft) &&
            !isFirstChunk
          ) {
            detectionUpdated = true
          }
        }

        if (isFirstChunk) {
          // Fallback: if no framing available, try scanning raw bytes for BMFF
          if (!stream.mediaInfo && stream.contentType === 'fmp4') {
            stream.mediaInfo = detectStreamMedia(bytes) ?? undefined
          }
        }

        // Retry detection on subsequent chunks if first chunk failed.
        // Common cause: first chunk arrived before draft detection or was too
        // small (just MoQT header bytes with no payload).
        if (
          !isFirstChunk &&
          stream.contentType === 'binary' &&
          stream.byteCount < 16384
        ) {
          const media = detectStreamMedia(bytes)
          if (media) {
            stream.contentType = 'fmp4'
            stream.mediaInfo = media
            detectionUpdated = true
          } else {
            const ct = detectContentType(bytes)
            if (ct !== 'binary') {
              stream.contentType = ct
              if (ct === 'h264' || ct === 'h265') {
                stream.codecString = detectAnnexB(bytes)?.codecString
              }
              detectionUpdated = true
            }
          }
        }

        // Buffer in memory, auto-flush to IDB in 1MB pages
        appendStreamData(message.sessionId, message.streamId, bytes)
        stream.byteCount += bytes.length

        // Queue metadata-only notification for panel (batched)
        const panelMsg: BackgroundToPanelMsg = {
          type: 'panel:stream:data',
          sessionId: message.sessionId,
          streamId: message.streamId,
          direction: message.direction,
          byteLength: bytes.length,
          capturedAt: message.capturedAt,
          ...(isFirstChunk || detectionUpdated || controlRoleLearned
            ? {
                contentType: stream.contentType,
                trackAlias: stream.trackAlias,
                fetchRequestId: stream.fetchRequestId,
                mediaInfo: stream.mediaInfo,
                codecString: stream.codecString,
                objectProperties: stream.objectProperties,
                bidi: stream.bidi,
                unknownType: stream.unknownType,
                ...(isControlStream
                  ? {
                      isControl: true,
                      controlRole: session.controlStreams.get(message.streamId)
                        ?.role,
                    }
                  : {}),
              }
            : {}),
        }
        queueForPanel(tabId, panelMsg)

        // Record the stream in the trace, once. Gated on a per-stream flag
        // rather than isFirstChunk because the recorder only exists from the
        // moment MoQT is detected, and streams that were already flowing
        // before that would otherwise never get an opened event at all.
        if (session.recorder && !stream.openedRecorded) {
          stream.openedRecorded = true
          session.recorder.recordStreamOpened(
            BigInt(message.streamId),
            message.direction === 'tx' ? 0 : 1,
            // .moqtrace "st" is the MoQT data stream type (0=subgroup,
            // 1=datagram, 2=fetch) — not bidi/uni. We don't parse it yet.
            0,
          )
        }
      }

      break
    }

    case 'stream:created': {
      // Unistream creation stack — ephemeral, forward to panel but don't store
      sendToPanel(tabId, {
        type: 'panel:stream-created',
        sessionId: message.sessionId,
        streamId: message.streamId,
        stack: message.stack,
      })
      break
    }

    case 'stream:closed': {
      const session = state.sessions.get(message.sessionId)
      if (session) {
        const stream = session.streams.get(message.streamId)
        if (stream) {
          // A FIN after a reset or a teardown does not make the stream whole.
          if (!stream.closed) stream.finished = true
          stream.closed = true
        }
        session.discardedStreamIds.delete(message.streamId)
        // Flush remaining buffered data to IDB (data stays accessible for traces)
        flushStream(message.sessionId, message.streamId)

        if (session.recorder) {
          session.recorder.recordStreamClosed(BigInt(message.streamId))
        }
      }

      // Batch alongside stream:data so the panel sees the matching data
      // event first (data is queued, closed must follow the same path or
      // it can outrun a not-yet-flushed batch).
      const finished =
        session?.streams.get(message.streamId)?.finished === true
      queueForPanel(tabId, {
        type: 'panel:stream:closed',
        sessionId: message.sessionId,
        streamId: message.streamId,
        ...(finished ? { finished: true } : {}),
      })
      break
    }

    case 'stream:error': {
      const session = state.sessions.get(message.sessionId)
      if (session) {
        const stream = session.streams.get(message.streamId)
        if (stream) stream.closed = true
        session.discardedStreamIds.delete(message.streamId)
        // Flush remaining buffered data to IDB (data stays accessible for traces)
        flushStream(message.sessionId, message.streamId)

        if (session.recorder) {
          session.recorder.recordStreamClosed(BigInt(message.streamId))
          session.recorder.recordError(0, message.error)
        }
      }

      queueForPanel(tabId, {
        type: 'panel:stream:closed',
        sessionId: message.sessionId,
        streamId: message.streamId,
      })
      break
    }

    case 'session:closed': {
      const session = state.sessions.get(message.sessionId)
      if (session) {
        session.closed = true
        session.closedReason = message.reason

        // Flush datagram heap to IDB
        flushDatagramHeap(message.sessionId)

        if (session.recorder?.recording) {
          session.recorder.annotate('session-closed', {
            reason: message.reason,
          })
          session.recorder.finalize()
        }
      }

      sendToPanel(tabId, {
        type: 'panel:session:closed',
        sessionId: message.sessionId,
        reason: message.reason,
      })
      break
    }

    case 'datagram:data': {
      const session = state.sessions.get(message.sessionId)
      if (!session) break

      const bytes =
        typeof message.data === 'string'
          ? base64ToBytes(message.data)
          : new Uint8Array(message.data)

      // Skip when recording is paused
      if (!session.streamRecording) break

      // Every draft's codec decodes datagrams; the base Codec type doesn't
      // declare it.
      const draft = session.detectedDraft
      // draft-23 Section 11.5.2: "The receiver MUST discard all data received
      // in a padding datagram."
      const padding = readPadding(bytes, draft ?? undefined, 'datagram')
      if (padding?.nonzeroAt === null) break
      const read:
        | ReturnType<typeof readDatagram>
        | { ok: false; code: null; reason: string; protocol?: true } = padding
        ? { ok: false, code: null, reason: NONZERO_PADDING, protocol: true }
        : draft
          ? readDatagram(getCodec(draft) as unknown as DatagramCodec, bytes)
          : { ok: false, code: null, reason: "arrived before the session's draft was known" }
      if (!read.ok) {
        // Kept with its bytes and the reason, in the message list beside the
        // control bytes that do not decode, marked as a datagram.
        const record = reportUndecodable(
          session,
          undefined,
          bytes,
          message.direction,
          read.code,
          read.reason,
          true,
          'protocol' in read && read.protocol === true,
        )
        sendToPanel(tabId, {
          type: 'panel:control-message',
          sessionId: message.sessionId,
          direction: record.direction,
          timestamp: record.timestamp,
          decoded: record.decoded,
          messageType: record.messageType,
          raw: record.raw,
        })
        break
      }

      const dg = read.value
      const decoded = {
        trackAlias: Number(dg.trackAlias),
        groupId: Number(dg.groupId),
        objectId: Number(dg.objectId),
        publisherPriority: dg.publisherPriority,
        endOfGroup: dg.endOfGroup,
      }

      // Append to datagram heap store
      const appendResult = appendDatagram(
        message.sessionId,
        bytes,
        decoded,
        message.direction,
      )

      // First-datagram-in-group detection: detect content type from payload
      if (appendResult.isNewGroup && dg.payload.length > 0) {
        const ct = detectContentType(dg.payload)
        appendResult.group.contentType = ct
        if (ct === 'fmp4') {
          appendResult.group.mediaInfo =
            detectPayloadMedia(dg.payload) ?? undefined
        } else if (ct === 'h264' || ct === 'h265') {
          appendResult.group.codecString = detectAnnexB(dg.payload)?.codecString
        }
      }
      if (appendResult.isNewGroup) {
        const framing = parseDatagramFraming(bytes, draft ?? undefined)
        if (framing && carriesObjectProperties(framing)) {
          appendResult.group.objectProperties = true
        }
      }

      // Queue datagram notification for panel (batched)
      const panelMsg: BackgroundToPanelMsg = {
        type: 'panel:datagram:data',
        sessionId: message.sessionId,
        direction: message.direction,
        trackAlias: decoded.trackAlias,
        groupId: decoded.groupId,
        objectId: decoded.objectId,
        byteLength: bytes.length,
        isNewGroup: appendResult.isNewGroup,
        capturedAt: message.capturedAt,
        ...(appendResult.isNewGroup
          ? {
              contentType: appendResult.group.contentType,
              mediaInfo: appendResult.group.mediaInfo,
              codecString: appendResult.group.codecString,
              objectProperties: appendResult.group.objectProperties,
            }
          : {}),
        ...(decoded.endOfGroup ? { endOfGroup: true } : {}),
      }
      queueForPanel(tabId, panelMsg)

      // Record in trace
      if (session.recorder) {
        const sid = DATAGRAM_SID_BASE + session.recordedDatagrams++
        session.recorder.recordStreamOpened(sid, message.direction === 'tx' ? 0 : 1, 1, {
          trackAlias: BigInt(decoded.trackAlias),
          groupId: BigInt(decoded.groupId),
        })
        session.recorder.recordObjectHeader(
          sid,
          BigInt(decoded.groupId),
          BigInt(decoded.objectId),
          decoded.publisherPriority,
          0, // objectStatus
        )
      }

      break
    }

    case 'capture:missed': {
      // The page can post this itself; it only ever shows a reload hint.
      const n = message.connections
      if (!Number.isSafeInteger(n) || n <= 0) break
      state.missedConnections = Math.min(state.missedConnections + n, 1_000_000)
      sendToPanel(tabId, {
        type: 'panel:instrumented',
        missedConnections: state.missedConnections,
      })
      break
    }

    case 'worker:csp-recovered': {
      // The page can post this message itself, so nothing in it is trusted:
      // only the sending frame's own origin, as the browser reports it, is
      // ever written.
      const accepted = acceptAutoExclusion(message, sender)
      if (accepted === null) break
      persistExclusion(accepted.origin, 'auto', accepted.error)
      break
    }
  }
}

// ─── Worker origin exclusion list (browser.storage.local) ────────────

async function loadExclusions(): Promise<Record<string, ExclusionEntry>> {
  try {
    const result = await browser.storage.local.get(EXCLUSIONS_KEY)
    return readExclusions(result[EXCLUSIONS_KEY])
  } catch {
    return {}
  }
}

async function saveExclusions(
  exclusions: Record<string, ExclusionEntry>,
): Promise<void> {
  try {
    await browser.storage.local.set({ [EXCLUSIONS_KEY]: exclusions })
  } catch {
    /* storage not available */
  }
}

async function persistExclusion(
  origin: string,
  source: 'auto' | 'manual',
  error?: string,
): Promise<void> {
  const bare = bareOrigin(origin)
  if (bare === null) return
  const exclusions = await loadExclusions()
  await saveExclusions(
    withExclusion(exclusions, bare, { blockedAt: Date.now(), source, error }),
  )
}

async function removeExclusion(origin: string): Promise<void> {
  await saveExclusions(withoutExclusion(await loadExclusions(), origin))
}

/**
 * Clean up IDB data from sessions whose tabs no longer exist.
 * Unlike clearAllData(), this preserves data for tabs that are still open,
 * which is critical because the SW can restart after idle and must not
 * destroy data that connected DevTools panels still need.
 *
 * Uses a persisted sessionId→tabId mapping in IDB (written when each
 * session is opened) so we can positively identify which tab owns each
 * session and only delete data for tabs that are confirmed closed.
 * This avoids the race condition where panels reconnect after a SW
 * restart but haven't re-claimed their sessions yet.
 */
async function cleanupOrphanedData(): Promise<void> {
  const storedIds = await getKnownSessionIds()
  if (storedIds.size === 0) return

  // Read the persisted session→tab mapping from IDB
  const sessionTabMap = await getSessionTabMap()

  // Query the browser for currently open tabs
  let openTabIds: Set<number>
  try {
    const tabs = await browser.tabs.query({})
    openTabIds = new Set(
      tabs.map((t) => t.id).filter((id): id is number => id != null),
    )
  } catch {
    // Can't query tabs — be conservative, don't clean up anything
    return
  }

  for (const sessionId of storedIds) {
    const ownerTabId = sessionTabMap.get(sessionId)
    if (ownerTabId == null) {
      // No tab mapping — session predates the mapping feature, or the
      // mapping write didn't land. Be conservative: only clean up if
      // there are no open tabs at all.
      if (openTabIds.size === 0) {
        await clearSessionData(sessionId)
      }
      continue
    }
    if (!openTabIds.has(ownerTabId)) {
      // Owner tab no longer exists — safe to clean up
      await clearSessionData(sessionId)
    }
  }
}

export default defineBackground(() => {
  // Reclaim IDB storage from orphaned sessions (tabs that no longer exist).
  // We intentionally do NOT call clearAllData() here because the service worker
  // can restart after idle (~5 min), and wiping IDB would destroy live session
  // data that panels still need.
  cleanupOrphanedData().catch(() => {})

  // Start periodic eviction of backed pages from memory cache
  setAdditionalEvictionFn(evictStaleDatagramPages)
  startEvictionTimer()

  // Sign-in, tokens and the panel's account port (src/account). Registered
  // synchronously with the other listeners, so the bridge's sign-in callback
  // can wake a stopped worker.
  startAccount()
  // The moqtap CLI's loopback bridge and tab impairment (src/cli, src/impair).
  const toFrame = (tabId: number, frameId: number, msg: object) => {
    try {
      bridgePorts.get(tabId)?.get(frameId)?.postMessage(msg)
    } catch {
      // The frame is gone; its disconnect cleans up.
    }
  }
  const impair = startCli(toFrame, (any) => workers.setProfiles(any))
  const workers = new WorkerHook({
    store: storageArea(browser.storage.session),
    setScript: setWorkerScript,
    isRegistered: workerScriptRegistered,
    standDown: (tabId, frameId) => toFrame(tabId, frameId, { type: 'stand-down' }),
    hasProfile: (tabId) => impair.hasProfile(tabId),
    frames: (tabId) => bridgePorts.get(tabId)?.keys() ?? [],
    after: (ms, fn) => void setTimeout(fn, ms),
  })
  impair.onTab((tab) => workers.recheck(tab.tabId))
  const workerReports = new TabReports()
  const sendWorkers = (tabId: number) =>
    sendToPanel(tabId, { type: 'panel:workers', workers: workerReports.view(tabId, workers.active) })

  // Handle long-lived connections from bridge content scripts and DevTools panels
  browser.runtime.onConnect.addListener((port) => {
    // ── Bridge port (content script ISOLATED world → background) ─────
    if (port.name === 'moqtap-bridge') {
      const sender = port.sender as {
        tab?: { id?: number }
        frameId?: number
        url?: string
        origin?: string
      }
      const tabId = sender?.tab?.id
      if (!tabId) return
      const frameId = sender?.frameId ?? 0

      // Store port in per-tab, per-frame map
      let framePorts = bridgePorts.get(tabId)
      if (!framePorts) {
        framePorts = new Map()
        bridgePorts.set(tabId, framePorts)
      }
      framePorts.set(frameId, port)

      workerReports.documentGone(tabId, frameId)

      // Port connection itself signals bridge:ready (page loaded/reloaded)
      handleBridgeReady(tabId, frameId)
      impair.frameConnected(tabId, frameId)
      void impair.ready.then(() => workers.frameConnected(tabId, frameId))

      port.onMessage.addListener((message: ContentToBackgroundMsg) => {
        if (isImpairPageMsg(message)) {
          if (message.type === 'impair:opened') impair.opened(tabId, message.url)
          else if (message.type === 'impair:asking') impair.asking(tabId, frameId, message.on)
          else impair.failed(tabId, message.failure, message.url, message.startedAt ?? Date.now())
          return
        }
        if (message.type === 'workers') {
          const report = readWorkersMsg(message)
          if (report === null) return
          workerReports.report(tabId, frameId, report)
          sendWorkers(tabId)
          return
        }
        handleContentMessage(message, tabId, frameId, sender)
      })

      port.onDisconnect.addListener(() => {
        const fp = bridgePorts.get(tabId)
        if (fp?.get(frameId) === port) {
          fp.delete(frameId)
          if (fp.size === 0) bridgePorts.delete(tabId)
          impair.frameGone(tabId, frameId)
          workerReports.documentGone(tabId, frameId)
          sendWorkers(tabId)
        }

        // If this is an iframe (not main frame) and the tab is still alive,
        // the iframe was destroyed. Close any open sessions from this frame
        // since WebTransport won't fire a clean close event.
        if (frameId !== 0) {
          const state = tabStates.get(tabId)
          if (!state) return
          for (const session of state.sessions.values()) {
            if (session.frameId !== frameId || session.closed) continue
            for (const stream of session.streams.values()) {
              if (!stream.closed) {
                stream.closed = true
                if (session.recorder) {
                  session.recorder.recordStreamClosed(BigInt(stream.streamId))
                }
                queueForPanel(tabId, {
                  type: 'panel:stream:closed',
                  sessionId: session.sessionId,
                  streamId: stream.streamId,
                })
              }
            }
            session.closed = true
            session.closedReason = 'iframe removed'
            if (session.recorder?.recording) {
              session.recorder.annotate('iframe-removed', {})
              session.recorder.finalize()
            }
            sendToPanel(tabId, {
              type: 'panel:session:closed',
              sessionId: session.sessionId,
              reason: 'iframe removed',
            })
          }
        }
      })
      return
    }

    // ── Panel port (DevTools panel → background) ─────────────────────
    if (port.name !== 'moqtap-panel') return

    let connectedTabId: number | null = null
    const panelGone = (tabId: number) => {
      if (panelPorts.get(tabId) !== port) return
      panelPorts.delete(tabId)
      activatedTabs.delete(tabId)
      workers.panelClosed(tabId)
    }

    port.onMessage.addListener((msg: PanelToBackgroundMsg) => {
      switch (msg.type) {
        case 'panel:connect': {
          connectedTabId = msg.tabId
          panelPorts.set(msg.tabId, port)
          void workers.panelOpened(msg.tabId).then(() => sendWorkers(msg.tabId))

          // Activate the tab's content script (start forwarding intercepted events)
          activateTab(msg.tabId)

          // Replay any state we already have
          replayState(msg.tabId)

          sendToPanel(msg.tabId, {
            type: 'panel:instrumented',
            missedConnections: tabStates.get(msg.tabId)?.missedConnections ?? 0,
          })
          break
        }

        case 'panel:disconnect':
          if (connectedTabId !== null) {
            panelGone(connectedTabId)
            connectedTabId = null
          }
          break

        case 'panel:request-state':
          replayState(msg.tabId)
          break

        case 'panel:request-stream-data': {
          // Panel requests stream data — background reads from memory + IDB pages
          const { sessionId, streamId, requestId } = msg
          const replyTabId = connectedTabId
          if (replyTabId === null) break
          loadStreamData(sessionId, streamId)
            .then((bytes) => {
              sendToPanel(replyTabId, {
                type: 'panel:stream-data-response',
                requestId,
                data: bytes.length > 0 ? bytesToBase64(bytes) : null,
              })
            })
            .catch((err) => {
              console.error('[moqtap bg] loadStreamData failed:', err)
              sendToPanel(replyTabId, {
                type: 'panel:stream-data-response',
                requestId,
                data: null,
              })
            })
          break
        }

        case 'panel:clear':
          // Panel is clearing its state — clear IDB and in-memory state.
          // Drop all session records so future events from the content script
          // (which is still running) are silently ignored.
          clearAllData().catch(() => {})
          clearAllDatagramData()
          if (connectedTabId !== null) {
            const state = tabStates.get(connectedTabId)
            if (state) {
              state.sessions.clear()
            }
          }
          break

        case 'panel:set-stream-recording': {
          if (connectedTabId === null) break
          const state = tabStates.get(connectedTabId)
          const session = state?.sessions.get(msg.sessionId)
          if (session) {
            session.streamRecording = msg.recording
            sendToPanel(connectedTabId, {
              type: 'panel:stream-recording',
              sessionId: msg.sessionId,
              recording: msg.recording,
            })
          }
          break
        }

        case 'panel:request-datagram-group-data': {
          const { sessionId, groupKey, requestId } = msg
          const replyTabId = connectedTabId
          if (replyTabId === null) break
          loadDatagramGroupData(sessionId, groupKey)
            .then((bytes) => {
              sendToPanel(replyTabId, {
                type: 'panel:datagram-group-data-response',
                requestId,
                data: bytes.length > 0 ? bytesToBase64(bytes) : null,
              })
            })
            .catch((err) => {
              console.error('[moqtap bg] loadDatagramGroupData failed:', err)
              sendToPanel(replyTabId, {
                type: 'panel:datagram-group-data-response',
                requestId,
                data: null,
              })
            })
          break
        }

        case 'panel:clear-streams': {
          if (connectedTabId === null) break
          const state = tabStates.get(connectedTabId)
          const session = state?.sessions.get(msg.sessionId)
          if (session) {
            // Mark open non-control streams as discarded
            for (const stream of session.streams.values()) {
              if (
                !stream.closed &&
                !session.controlStreams.has(stream.streamId)
              ) {
                session.discardedStreamIds.add(stream.streamId)
              }
            }
            // Remove all stream records (except control stream)
            for (const streamId of [...session.streams.keys()]) {
              if (!session.controlStreams.has(streamId)) {
                session.streams.delete(streamId)
              }
            }
            // Clear stored stream data and datagrams from memory and IDB
            clearSessionData(msg.sessionId).catch(() => {})
            clearDatagramData(msg.sessionId).catch(() => {})

            sendToPanel(connectedTabId, {
              type: 'panel:streams-cleared',
              sessionId: msg.sessionId,
            })
          }
          break
        }

        case 'panel:request-exclusions': {
          loadExclusions().then((exclusions) => {
            if (connectedTabId !== null) {
              sendToPanel(connectedTabId, {
                type: 'panel:exclusion-list',
                exclusions,
              })
            }
          })
          break
        }

        case 'panel:add-exclusion': {
          persistExclusion(msg.origin, 'manual')
            .then(() => {
              return loadExclusions()
            })
            .then((exclusions) => {
              if (connectedTabId !== null) {
                sendToPanel(connectedTabId, {
                  type: 'panel:exclusion-list',
                  exclusions,
                })
              }
            })
          break
        }

        case 'panel:remove-exclusion': {
          removeExclusion(msg.origin)
            .then(() => {
              return loadExclusions()
            })
            .then((exclusions) => {
              if (connectedTabId !== null) {
                sendToPanel(connectedTabId, {
                  type: 'panel:exclusion-list',
                  exclusions,
                })
              }
            })
          break
        }
      }
    })

    port.onDisconnect.addListener(() => {
      if (connectedTabId !== null) panelGone(connectedTabId)
    })
  })

  // Clean up tab state when tab is closed
  browser.tabs.onRemoved.addListener((tabId) => {
    const state = tabStates.get(tabId)
    if (state) {
      for (const session of state.sessions.values()) {
        if (session.recorder?.recording) {
          session.recorder.finalize()
        }
        // Flush remaining stream buffers and datagram heap to IDB, then clean up
        for (const stream of session.streams.values()) {
          flushStream(session.sessionId, stream.streamId)
        }
        flushDatagramHeap(session.sessionId)
        clearSessionData(session.sessionId).catch(() => {})
        clearDatagramData(session.sessionId).catch(() => {})
      }
    }
    tabStates.delete(tabId)
    panelPorts.delete(tabId)
    bridgePorts.delete(tabId)
    activatedTabs.delete(tabId)
    void impair.tabRemoved(tabId)
    workers.tabRemoved(tabId)
    workerReports.forget(tabId)
  })
})

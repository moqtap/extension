/**
 * MSF and CMSF catalogs, read in the panel. A catalog is the JSON on a track
 * named "catalog" (msf-00 5, msf-01 5), one independent catalog or delta per
 * object; from msf-02 also on a track a catalog declares with packaging
 * "catalog". One catalog per (namespace, name): a subscription and its joining
 * FETCH are one sequence, merged by Group and Object ID (msf-01 5).
 */

import {
  applyCatalogObject,
  type CatalogDraft,
  type CatalogProblem,
  type CatalogState,
  type CatalogTrack,
  catalogTracks,
  checkCatalogObjectPlacement,
  createCatalogState,
  type JsonObject,
  isCatalogTrackName,
  type ParsedCatalog,
  parseCatalog,
} from '@moqtap/media/catalog'
import {
  computed,
  type ComputedRef,
  onBeforeUnmount,
  shallowRef,
  toRaw,
  watch,
} from 'vue'
import {
  compressionKey,
  inflateBudget,
  sessionProperties,
  trackCompression,
  type TrackProperties,
  type UnpackedPayload,
  unpackPayload,
} from './msf-properties'
import type { CatalogTracks } from './redact-trace'
import { readStream, type UndecodableRun } from './stream-framing'
import { heldTitle, sentence } from './undecodable-stream'
import { trackDirection } from './alias-tracks'
import type { SessionEntry, StreamEntry, TrackEntry } from './use-inspector'

// ─── Keys and namespaces ──────────────────────────────────────────

/** A catalog track, or a track a catalog describes: namespace text and name. */
export type TrackKey = string

/** A namespace tuple as text: the fields joined by `/`. */
export function namespaceText(tuple: readonly string[]): string {
  return tuple.join('/')
}

/**
 * The key namespace-and-name pairs are compared by. Leading and trailing
 * slashes in the namespace are ignored.
 */
export function trackKey(namespace: string | null, name: string): TrackKey {
  const ns = (namespace ?? '').replace(/^\/+|\/+$/g, '')
  return `${ns}\u0000${name}`
}

/** The key of a registry track. */
export function registryTrackKey(
  track: Pick<TrackEntry, 'trackNamespace' | 'trackName'>,
): TrackKey {
  return trackKey(namespaceText(track.trackNamespace), track.trackName)
}

// ─── Finding catalog streams ──────────────────────────────────────

/** A data stream the registry places on a catalog track. */
export interface CatalogStreamRef {
  streamId: number
  key: TrackKey
  /** The catalog track's namespace, as text */
  namespace: string
  name: string
  /** How the stream names its track */
  kind: 'subgroup' | 'fetch'
  /** The alias (subgroup) or request id (fetch) the stream's header carries */
  id: number
  direction: 'tx' | 'rx'
  closed: boolean
  /** The stream ended with a FIN, so its bytes are all it carried */
  finished?: boolean
  byteCount: number
}

/**
 * The track an alias names for data travelling `direction`: the one track
 * sending that way that claimed it, or null when none or several did.
 */
export function aliasResolver(
  tracks: Iterable<TrackEntry>,
): (alias: number, direction: 'tx' | 'rx') => TrackEntry | null {
  const byAlias = new Map<string, TrackEntry[]>()
  for (const track of tracks) {
    if (track.trackAlias == null) continue
    const list = byAlias.get(track.trackAlias)
    if (list) list.push(track)
    else byAlias.set(track.trackAlias, [track])
  }
  return (alias, direction) => {
    const claims = byAlias.get(String(alias))
    if (!claims) return null
    const matching = claims.filter((t) => trackDirection(t) === direction)
    return matching.length === 1 ? matching[0] : null
  }
}

/** A data stream and the track it carries. */
export interface TrackStream {
  stream: StreamEntry
  track: TrackEntry
  kind: 'subgroup' | 'fetch'
  /** The alias (subgroup) or request id (fetch) the stream's header carries */
  id: number
}

/**
 * Every data stream of `session` whose track `include` accepts. An alias
 * resolves only as {@link aliasResolver} says; a stream whose alias is
 * ambiguous is left out. A fill fetch stream carries the request id of the
 * subscription it fills, so a fetch stream's track may be any request kind:
 * draft-22 Section 3.4, "the SUBSCRIBE Request ID for the initial fill";
 * draft-23 Section 3.4, "the subscription's Request ID for an initial fill",
 * which a PUBLISH that carries FILL_PARAMETERS also has (Section 3.4.1).
 */
export function locateTrackStreams(
  session: Pick<SessionEntry, 'streams' | 'tracks'>,
  include: (track: TrackEntry) => boolean,
): TrackStream[] {
  let any = false
  for (const track of session.tracks.values()) {
    if (include(track)) {
      any = true
      break
    }
  }
  if (!any) return []

  const resolve = aliasResolver(session.tracks.values())
  const found: TrackStream[] = []
  for (const stream of session.streams.values()) {
    if (stream.isControl) continue
    let track: TrackEntry | null | undefined
    let kind: 'subgroup' | 'fetch'
    let id: number
    if (stream.fetchRequestId != null) {
      track = session.tracks.get(String(stream.fetchRequestId))
      kind = 'fetch'
      id = stream.fetchRequestId
    } else if (stream.trackAlias != null) {
      track = resolve(stream.trackAlias, stream.direction)
      kind = 'subgroup'
      id = stream.trackAlias
    } else {
      continue
    }
    if (track && include(track)) found.push({ stream, track, kind, id })
  }
  return found
}

/** Whether a track is a catalog: by its name, or because a catalog declares it as one. */
function isCatalog(track: TrackEntry, declared: ReadonlySet<TrackKey>): boolean {
  return isCatalogTrackName(track.trackName) || declared.has(registryTrackKey(track))
}

/**
 * Every data stream of `session` whose track is a catalog track; `declared`
 * holds the tracks catalogs declare as catalogs.
 */
export function locateCatalogStreams(
  session: Pick<SessionEntry, 'streams' | 'tracks'>,
  declared: ReadonlySet<TrackKey> = new Set(),
): CatalogStreamRef[] {
  const refs: CatalogStreamRef[] = []
  for (const { stream, track, kind, id } of locateTrackStreams(session, (t) =>
    isCatalog(t, declared),
  )) {
    const namespace = namespaceText(track.trackNamespace)
    refs.push({
      streamId: stream.streamId,
      key: trackKey(namespace, track.trackName),
      namespace,
      name: track.trackName,
      kind,
      id,
      direction: stream.direction,
      closed: stream.closed,
      ...(stream.finished ? { finished: true } : {}),
      byteCount: stream.byteCount,
    })
  }
  return refs
}

// ─── What the panel keeps ─────────────────────────────────────────

/** A problem with a catalog object, the Group rules included. */
export type CatalogObjectProblem = CatalogProblem

/**
 * What became of one catalog object.
 *
 * - `applied`: it changed the catalog
 * - `refused`: it broke a rule that binds the reader; the catalog stayed as it was
 * - `skipped`: not read: a delta with nothing to apply to, because the
 *   independent catalog its Group starts with was not recorded, or a catalog
 *   of a later draft, or a delta to one
 */
export type CatalogObjectOutcome = 'applied' | 'refused' | 'skipped'

export interface CatalogObjectRecord {
  groupId: number
  subgroupId: number
  objectId: number
  /** The stream it was first read from; a FETCH may carry it again */
  streamId: number
  /** Payload bytes */
  size: number
  kind: ParsedCatalog['kind']
  draft: CatalogDraft | null
  outcome: CatalogObjectOutcome
  problems: CatalogObjectProblem[]
  /** The object's JSON; null when it is not JSON */
  document: JsonObject | null
  /**
   * The top-level fields whose value differs from the object before it;
   * empty when the two are the same, null for the first object or one that
   * is not JSON.
   */
  changes: string[] | null
}

/** One catalog track as it stands now. */
export interface CatalogView {
  key: TrackKey
  namespace: string
  name: string
  /** The catalog with every applied object, as the media library keeps it */
  state: CatalogState
  /** The tracks it declares, normalised */
  tracks: CatalogTrack[]
  /** `publishTracks`, from MSF-01 on: tracks the catalog asks to be published */
  publishTracks: CatalogTrack[]
  /** Every object read, in Group and Object order */
  objects: CatalogObjectRecord[]
  /** The data streams it was read from */
  streamIds: number[]
  /** Why objects the track sent may be missing; empty when none are known */
  missing: string[]
  /** Why objects recorded on its streams could not be read */
  unreadable: string[]
  /** `missing` and `unreadable` together */
  incomplete: string[]
  /** Each stream's header as the session draft's framing read it, by stream id */
  headers: ReadonlyMap<number, StreamHeader>
}

/** What {@link CatalogView.incomplete} is about, in a few words. */
export function incompleteTitle(view: Pick<CatalogView, 'missing' | 'unreadable'>): string {
  if (view.unreadable.length === 0) return 'Some catalog objects are missing'
  if (view.missing.length === 0) return "Some catalog objects can't be read"
  return "Some catalog objects are missing or can't be read"
}

/** A data stream's header: its fields as the framing names them, and its bytes. */
export interface StreamHeader {
  fields: Record<string, number>
  bytes: Uint8Array
}

// ─── One catalog track ────────────────────────────────────────────

interface Entry extends Omit<CatalogObjectRecord, 'changes'> {
  parsed: ParsedCatalog
  /** Problems known before applying: the library's parse problems and ours */
  readProblems: CatalogObjectProblem[]
  /** Each top-level field's JSON text, hashed; null when not JSON */
  fields: Map<string, string> | null
}

/** FNV-1a of a string with its length, enough to tell two field values apart. */
function textHash(text: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `${text.length}:${(h >>> 0).toString(16)}`
}

function fieldHashes(parsed: ParsedCatalog): Map<string, string> | null {
  if (parsed.kind === 'invalid') return null
  const out = new Map<string, string>()
  for (const [key, value] of Object.entries(parsed.document)) {
    out.set(key, textHash(JSON.stringify(value)))
  }
  return out
}

/** The top-level fields `b` changes from `a`, in `b`'s order then `a`'s. */
function changedFields(
  a: Map<string, string> | null,
  b: Map<string, string> | null,
): string[] | null {
  if (!a || !b) return null
  const out: string[] = []
  for (const [key, hash] of b) if (a.get(key) !== hash) out.push(key)
  for (const key of a.keys()) if (!b.has(key)) out.push(key)
  return out
}

/** Group ID, then Object ID: the order a catalog track's objects apply in. */
function compareEntries(
  a: { groupId: number; objectId: number },
  b: { groupId: number; objectId: number },
): number {
  return a.groupId - b.groupId || a.objectId - b.objectId
}

/**
 * The objects of one catalog track, parsed, sorted by Group and Object ID and
 * applied up to `applied`. An object sorting before an applied one replays
 * the log from the start.
 */
class CatalogLog {
  readonly entries: Entry[] = []
  private readonly ids = new Set<string>()
  private applied = 0
  private replay = false
  state: CatalogState
  /** Group of the independent catalog `state` rests on; null before one */
  private baseGroup: number | null = null
  /** Objects whose payload does not decompress, and why */
  readonly packed: string[] = []
  /** Groups whose deltas had no independent catalog to apply to */
  readonly missingBase = new Set<number>()
  readonly streamIds = new Set<number>()
  readonly headers = new Map<number, StreamHeader>()

  constructor(
    readonly key: TrackKey,
    readonly namespace: string,
    readonly name: string,
  ) {
    this.state = createCatalogState({ catalogNamespace: namespace })
  }

  /**
   * Add one object's payload, decompressed, with its size as sent. False when
   * the track already had it.
   */
  add(
    streamId: number,
    groupId: number,
    subgroupId: number,
    objectId: number,
    unpacked: UnpackedPayload,
    size: number,
  ): boolean {
    this.streamIds.add(streamId)
    // A subscription and its joining FETCH deliver the same objects.
    const id = `${groupId}:${objectId}`
    if (this.ids.has(id)) return false
    this.ids.add(id)
    if ('reason' in unpacked) {
      this.packed.push(`Object ${objectId} of group ${groupId} can't be read: ${unpacked.reason}.`)
      return true
    }

    const parsed = parseCatalog(unpacked.bytes, { catalogNamespace: this.namespace })
    const readProblems: CatalogObjectProblem[] = [
      // The draft badge shows every candidate draft.
      ...parsed.problems.filter((p) => p.category !== 'ambiguous_draft'),
      ...(parsed.kind === 'invalid'
        ? []
        : checkCatalogObjectPlacement(
            { groupId, subgroupId, objectId, independent: parsed.kind === 'independent' },
            parsed.draft ?? parsed.candidates,
          )),
    ]
    const entry: Entry = {
      groupId,
      subgroupId,
      objectId,
      streamId,
      size,
      kind: parsed.kind,
      draft: parsed.draft,
      outcome: 'skipped',
      problems: readProblems,
      document: parsed.kind === 'invalid' ? null : parsed.document,
      parsed,
      readProblems,
      fields: fieldHashes(parsed),
    }

    // Live objects arrive in order, so search from the end.
    let at = this.entries.length
    while (at > 0 && compareEntries(this.entries[at - 1], entry) > 0) at--
    this.entries.splice(at, 0, entry)
    if (at < this.applied) this.replay = true
    return true
  }

  /** Apply what has not been applied, from the start if order demands it. */
  settle(): void {
    if (this.replay) {
      this.replay = false
      this.applied = 0
      this.state = createCatalogState({ catalogNamespace: this.namespace })
      this.baseGroup = null
      this.missingBase.clear()
    }
    for (; this.applied < this.entries.length; this.applied++) {
      this.apply(this.entries[this.applied])
    }
  }

  private apply(entry: Entry): void {
    const { parsed } = entry
    entry.draft = parsed.draft
    // The deltas of a catalog this reader does not support are not read.
    if (parsed.kind === 'delta' && this.state.laterVersion === undefined) {
      // A delta applies only to the independent catalog starting its own
      // Group (msf-00 5, msf-01 5).
      if (this.baseGroup !== entry.groupId) {
        // An object 0 that arrived but was not independent has its own problem.
        if (!this.ids.has(`${entry.groupId}:0`)) {
          this.missingBase.add(entry.groupId)
        }
        entry.outcome = 'skipped'
        entry.problems = entry.readProblems
        return
      }
    }
    const update = applyCatalogObject(this.state, parsed)
    this.state = update.state
    const { rereadAs } = update
    if (rereadAs === undefined) {
      entry.problems = [...entry.readProblems, ...update.problems]
    } else {
      // Read again by the rules of the catalog it applies to, which replaces
      // what its shape alone said.
      entry.draft = rereadAs.length === 1 ? rereadAs[0]! : null
      entry.problems = [
        ...checkCatalogObjectPlacement({ ...entry, independent: false }, rereadAs),
        ...update.problems.filter((p) => p.category !== 'ambiguous_draft'),
      ]
    }
    const later = entry.problems.some((p) => p.id === 'catalog.root.version.later')
    entry.outcome = update.applied ? 'applied' : later ? 'skipped' : 'refused'
    if (update.applied) {
      if (parsed.kind === 'delta') entry.draft ??= update.state.draft
      if (parsed.kind === 'independent') this.baseGroup = entry.groupId
    }
  }
}

// ─── A session's catalogs ─────────────────────────────────────────

/** How far one catalog stream has been read. */
interface StreamProgress {
  key: TrackKey
  kind: CatalogStreamRef['kind']
  id: number
  /** Bytes of the stream the last read saw */
  readBytes: number
  /** Objects of the stream already taken, in framing order */
  consumed: number
  closed: boolean
  /** The stream was closed and its bytes have all been read */
  done: boolean
  /** The alias or request id its header names when that is another track's */
  otherId: number | null
  /** Its bytes past the objects read that do not decode */
  undecodable: UndecodableRun | null
  /** Closed with bytes and neither framed nor named as undecodable: the draft read under, if any */
  unread: { draft: string | undefined } | null
  /** Gone from the session before it was read in full */
  vanished: boolean
}

/**
 * Every catalog of one session, read incrementally: call {@link sync} when
 * the session changes, read the streams it returns and pass their bytes to
 * {@link ingest}.
 */
export class SessionCatalogs {
  private readonly logs = new Map<TrackKey, CatalogLog>()
  private readonly progress = new Map<number, StreamProgress>()
  private pausedSeen = false
  /** The compression each track's objects were read under */
  private readonly compression = new Map<TrackKey, string>()
  private properties: TrackProperties = new Map()
  private readonly inflated = inflateBudget()
  private cache: CatalogView[] | null = null
  /** Bumped whenever what {@link views} returns may have changed */
  revision = 0

  /**
   * Bring the set of catalog streams up to date with `session`, and return
   * those with bytes not yet read: new streams, streams that grew, and
   * streams that closed since they were last read.
   */
  sync(
    session: Pick<SessionEntry, 'streams' | 'tracks' | 'streamRecording'>,
    properties: TrackProperties = new Map(),
  ): CatalogStreamRef[] {
    let changed = false
    this.properties = properties
    // A stream may arrive before the message that says it is compressed.
    for (const [key, log] of this.logs) {
      const readAs = this.compression.get(key)
      const now = compressionKey(trackCompression(properties.get(key)))
      if (readAs === undefined || readAs === now) continue
      this.compression.delete(key)
      this.logs.set(key, new CatalogLog(key, log.namespace, log.name))
      for (const [streamId, p] of this.progress) {
        if (p.key === key && session.streams.has(streamId)) this.progress.delete(streamId)
      }
      changed = true
    }
    const declared = this.declared()

    if (session.streamRecording === false && !this.pausedSeen) {
      this.pausedSeen = true
      changed = true
    }

    // Listed before any of its data arrives.
    for (const track of session.tracks.values()) {
      if (!isCatalog(track, declared)) continue
      const namespace = namespaceText(track.trackNamespace)
      const key = trackKey(namespace, track.trackName)
      if (!this.logs.has(key)) {
        this.logs.set(key, new CatalogLog(key, namespace, track.trackName))
        changed = true
      }
    }

    const toRead: CatalogStreamRef[] = []
    for (const ref of locateCatalogStreams(session, declared)) {
      let p = this.progress.get(ref.streamId)
      if (!p) {
        p = {
          key: ref.key,
          kind: ref.kind,
          id: ref.id,
          readBytes: 0,
          consumed: 0,
          closed: false,
          done: false,
          otherId: null,
          undecodable: null,
          unread: null,
          vanished: false,
        }
        this.progress.set(ref.streamId, p)
        changed = true
      } else if (p.key !== ref.key) {
        // Alias claimed again by another track; read objects stay put.
        continue
      }
      if (p.done) continue
      if (ref.byteCount > p.readBytes || (ref.closed && !p.closed)) {
        toRead.push(ref)
      }
    }

    for (const [streamId, p] of this.progress) {
      if (p.done || p.vanished) continue
      if (!session.streams.has(streamId)) {
        p.vanished = true
        changed = true
      }
    }

    if (changed) this.touch()
    return toRead
  }

  /**
   * Read one catalog stream's bytes: frame them by `draft`, take the objects
   * not taken before, and apply them. `data` null is a read that failed: the
   * stream stays unread, for {@link sync} to offer again.
   */
  ingest(ref: CatalogStreamRef, data: Uint8Array | null, draft?: string): void {
    const p = this.progress.get(ref.streamId)
    if (!p || p.key !== ref.key || !data) return
    const log = this.logFor(ref)
    p.readBytes = data.length
    p.closed = ref.closed

    // The objects that decode, and the bytes past them that do not.
    const complete = ref.finished === true && data.length >= ref.byteCount
    const read = readStream(data, draft, { complete, kinds: [ref.kind] })
    const framing = read.framing
    p.undecodable = read.undecodable
    p.unread = complete && framing == null && !read.undecodable && data.length > 0 ? { draft } : null
    // Rejects a framing of another track.
    const id = framing?.headerFields[ref.kind === 'subgroup' ? 'trackAlias' : 'requestId']
    if (framing == null || id !== ref.id) {
      p.otherId = framing && ref.closed ? (id ?? null) : null
      if (framing) p.undecodable = null
      p.done = ref.closed
      if (ref.closed || p.undecodable) this.touch()
      return
    }
    p.otherId = null
    if (!log.headers.has(ref.streamId)) {
      log.headers.set(ref.streamId, {
        fields: { ...framing.headerFields },
        bytes: data.slice(0, framing.headerEnd),
      })
    }

    const compression = trackCompression(this.properties.get(ref.key))
    this.compression.set(ref.key, compressionKey(compression))
    const objects = framing.objects
    let i = p.consumed
    for (; i < objects.length; i++) {
      const obj = objects[i]
      const end = obj.payloadOffset + obj.payloadLength
      if (end > data.length) break
      if (obj.payloadLength === 0) continue
      const groupId = obj.groupId ?? framing.headerFields.groupId ?? 0
      const subgroupId = obj.subgroupId ?? framing.headerFields.subgroupId ?? 0
      log.add(
        ref.streamId,
        groupId,
        subgroupId,
        obj.objectId,
        unpackPayload(data, obj, draft, compression, this.inflated),
        obj.payloadLength,
      )
    }
    p.consumed = i
    p.done = ref.closed
    log.streamIds.add(ref.streamId)
    log.settle()
    this.touch()
  }

  /** The tracks MSF-02 catalogs declare with packaging "catalog" (msf-02 5.2.4). */
  declared(): Set<TrackKey> {
    const keys = new Set<TrackKey>()
    for (const view of this.views()) {
      if (view.state.document?.version !== 'draft-02') continue
      for (const track of [...view.tracks, ...view.publishTracks]) {
        if (track.packaging === 'catalog') keys.add(trackKey(track.namespace, track.name))
      }
    }
    return keys
  }

  /** Every catalog track of the session, in the order they were found. */
  views(): CatalogView[] {
    if (this.cache) return this.cache
    this.cache = Array.from(this.logs.values(), (log) => this.viewOf(log))
    return this.cache
  }

  /** The catalog a stream was read for, when it is a catalog stream. */
  viewForStream(streamId: number): CatalogView | null {
    const p = this.progress.get(streamId)
    if (!p) return null
    return this.views().find((v) => v.key === p.key) ?? null
  }

  private logFor(ref: CatalogStreamRef): CatalogLog {
    let log = this.logs.get(ref.key)
    if (!log) {
      log = new CatalogLog(ref.key, ref.namespace, ref.name)
      this.logs.set(ref.key, log)
    }
    return log
  }

  private touch(): void {
    this.cache = null
    this.revision++
  }

  private viewOf(log: CatalogLog): CatalogView {
    const missing: string[] = []
    const unreadable: string[] = []
    if (this.pausedSeen) {
      missing.push(
        'Stream recording was paused; catalog objects sent meanwhile were not recorded.',
      )
    }
    for (const [streamId, p] of this.progress) {
      if (p.key !== log.key) continue
      if (p.vanished) {
        missing.push(
          `Stream ${streamId} was cleared before it was read in full.`,
        )
      } else if (p.otherId !== null) {
        const field = p.kind === 'subgroup' ? 'track alias' : 'request'
        unreadable.push(`Stream ${streamId}'s header names ${field} ${p.otherId}, not ${p.id}.`)
      } else if (p.undecodable) {
        const u = p.undecodable
        unreadable.push(
          `Stream ${streamId}: ${heldTitle(u.length, u.offset)}. ${sentence(u.reason)}`,
        )
      } else if (p.unread) {
        unreadable.push(
          p.unread.draft === undefined
            ? `Stream ${streamId}: no draft to read it under.`
            : `Stream ${streamId}: its bytes don't frame under draft-${p.unread.draft}.`,
        )
      }
    }
    unreadable.push(...log.packed)
    for (const group of log.missingBase) {
      missing.push(
        `The independent catalog that starts group ${group} was not recorded.`,
      )
    }
    const records: CatalogObjectRecord[] = log.entries.map(
      ({ parsed: _p, readProblems: _r, fields, ...record }, i, all) => ({
        ...record,
        changes: i === 0 ? null : changedFields(all[i - 1].fields, fields),
      }),
    )
    const document = log.state.document
    const options = { catalogNamespace: log.namespace }
    return {
      key: log.key,
      namespace: log.namespace,
      name: log.name,
      state: log.state,
      tracks: catalogTracks(document, options),
      publishTracks: catalogTracks(document, { ...options, publish: true }),
      objects: records,
      streamIds: Array.from(log.streamIds),
      missing,
      unreadable,
      incomplete: [...missing, ...unreadable],
      headers: log.headers,
    }
  }
}

// ─── Packaging join ───────────────────────────────────────────────

/** What one catalog says about one track. */
export interface PackagingClaim {
  /** The catalog track that says it */
  catalog: TrackKey
  /** That catalog track's namespace and name, as the panel writes a track */
  catalogName: string
  track: CatalogTrack
  /** Declared in `publishTracks` rather than `tracks` */
  publish: boolean
  /** The draft of that catalog, or the drafts it may be while open */
  drafts: readonly CatalogDraft[]
}

/** What the session's catalogs say about one track. */
export interface TrackPackaging extends PackagingClaim {
  /** Every catalog's description of the track, the first one included */
  claims: PackagingClaim[]
}

/**
 * Every track the session's catalogs describe, keyed like the registry's
 * tracks so the two join on (namespace text, name). The entry's own fields
 * are the first description found, `tracks` before `publishTracks`; `claims`
 * holds them all.
 */
export function packagingIndex(
  views: readonly CatalogView[],
): Map<TrackKey, TrackPackaging> {
  const index = new Map<TrackKey, TrackPackaging>()
  for (const publish of [false, true]) {
    for (const view of views) {
      for (const track of publish ? view.publishTracks : view.tracks) {
        const key = trackKey(track.namespace, track.name)
        const claim: PackagingClaim = {
          catalog: view.key,
          catalogName: `${view.namespace} / ${view.name}`,
          track,
          publish,
          drafts: view.state.draft ? [view.state.draft] : view.state.candidates,
        }
        const entry = index.get(key)
        if (entry) entry.claims.push(claim)
        else index.set(key, { ...claim, claims: [claim] })
      }
    }
  }
  return index
}

/** One field on which a track's catalog descriptions differ. */
export interface PackagingConflict {
  field: 'packaging' | 'codec'
  /** Each description's value, null where it gives none */
  values: { catalogName: string; value: string | null }[]
}

/**
 * Where a track's catalog descriptions disagree: on packaging, or on codec
 * between descriptions that give one.
 */
export function packagingConflicts(p: TrackPackaging): PackagingConflict[] {
  const out: PackagingConflict[] = []
  const valuesOf = (get: (t: CatalogTrack) => string | null | undefined) =>
    p.claims.map((c) => ({ catalogName: c.catalogName, value: get(c.track) ?? null }))
  const packaging = valuesOf((t) => t.packaging)
  if (new Set(packaging.map((v) => v.value)).size > 1) {
    out.push({ field: 'packaging', values: packaging })
  }
  const codecs = valuesOf((t) => t.codec)
  if (new Set(codecs.filter((v) => v.value !== null).map((v) => v.value)).size > 1) {
    out.push({ field: 'codec', values: codecs })
  }
  return out
}

/** Every draft the catalogs describing a track are, or may be. */
export function catalogDrafts(p: TrackPackaging | undefined): Set<CatalogDraft> {
  return new Set(p?.claims.flatMap((c) => [...c.drafts]) ?? [])
}

/** A value every description gives alike, absence included; undefined when they differ. */
export function agreedValue<T>(
  p: TrackPackaging | undefined,
  get: (t: CatalogTrack) => T | null,
): T | null | undefined {
  if (!p) return null
  const values = new Set(p.claims.map((c) => get(c.track) ?? null))
  return values.size === 1 ? [...values][0]! : undefined
}

/** The packaging every description of the track gives, or null when they differ. */
export function agreedPackaging(p: TrackPackaging | undefined): string | null {
  if (!p) return null
  const values = new Set(p.claims.map((c) => c.track.packaging ?? null))
  return values.size === 1 ? [...values][0]! : null
}

/** The codec the descriptions that give one agree on, or null. */
export function agreedCodec(p: TrackPackaging | undefined): string | null {
  if (!p) return null
  const values = new Set(
    p.claims.map((c) => c.track.codec ?? null).filter((v) => v !== null),
  )
  return values.size === 1 ? [...values][0]! : null
}

/** A packaging value as a badge says it. */
export function packagingLabel(packaging: string | null): string | null {
  switch (packaging) {
    case null:
      return null
    case 'loc':
      return 'LOC'
    case 'cmaf':
      return 'CMAF'
    case 'mediatimeline':
      return 'media timeline'
    case 'eventtimeline':
      return 'event timeline'
    case 'catalog':
      return 'catalog'
    case 'moqlog':
      return 'log'
    case 'moqmetrics':
      return 'metrics'
    default:
      return packaging
  }
}

/**
 * A catalog track's shape in a few words: codec and picture size for video,
 * codec and sample rate for audio, whatever there is otherwise.
 */
export function trackSummary(track: CatalogTrack): string {
  const parts: string[] = []
  if (track.codec) parts.push(track.codec)
  if (track.width != null && track.height != null) {
    parts.push(`${track.width}×${track.height}`)
  }
  if (track.framerate != null) parts.push(`${track.framerate} fps`)
  if (track.samplerate != null) parts.push(`${track.samplerate} Hz`)
  if (track.channelConfig) parts.push(`ch ${track.channelConfig}`)
  if (parts.length === 0 && track.mimeType) parts.push(track.mimeType)
  if (parts.length === 0 && track.eventType) parts.push(track.eventType)
  return parts.join(' · ')
}

// ─── Vue ──────────────────────────────────────────────────────────

/** One reader per session, so returning to its view does not parse again. */
const readers = new WeakMap<SessionEntry, SessionCatalogs>()

/** The aliases and request ids of a session's catalog tracks, those its catalogs declare included. */
export function catalogTracksOf(session: SessionEntry): CatalogTracks {
  const raw = toRaw(session)
  const declared = readers.get(raw)?.declared() ?? new Set<TrackKey>()
  const aliases = new Set<bigint>()
  const requests = new Set<bigint>()
  for (const [id, track] of raw.tracks) {
    if (!isCatalog(track, declared)) continue
    if (track.trackAlias != null) aliases.add(BigInt(track.trackAlias))
    if (/^\d+$/.test(id)) requests.add(BigInt(id))
  }
  return { aliases, requests }
}

function readerFor(session: SessionEntry): SessionCatalogs {
  const raw = toRaw(session)
  let reader = readers.get(raw)
  if (!reader) {
    reader = new SessionCatalogs()
    readers.set(raw, reader)
  }
  return reader
}

export interface SessionCatalogsView {
  /** Every catalog track of the session */
  catalogs: ComputedRef<CatalogView[]>
  /** Catalog-described tracks keyed by {@link registryTrackKey} */
  packaging: ComputedRef<Map<TrackKey, TrackPackaging>>
  /** The catalog a stream belongs to, when it is a catalog stream */
  catalogForStream: (streamId: number) => CatalogView | null
}

/**
 * A session's catalogs, kept current while the caller is mounted. Reads go
 * out one stream at a time.
 */
export function useSessionCatalogs(
  session: () => SessionEntry,
  getStreamData: (
    sessionId: string,
    streamId: number,
  ) => Promise<Uint8Array | null>,
): SessionCatalogsView {
  const revision = shallowRef(0)
  const reader = computed(() => readerFor(session()))

  const properties = computed(() => sessionProperties(session()))

  /** Everything a catalog read depends on, so other chunks do not fire it. */
  const signature = computed(() => {
    void revision.value
    const s = session()
    const declared = reader.value.declared()
    const parts: string[] = [s.sessionId, String(s.streamRecording !== false)]
    for (const ref of locateCatalogStreams(s, declared)) {
      parts.push(`${ref.streamId}:${ref.key}:${ref.byteCount}:${ref.closed}`)
    }
    for (const track of s.tracks.values()) {
      if (!isCatalog(track, declared)) continue
      const compression = trackCompression(properties.value.get(registryTrackKey(track)))
      parts.push(`${track.subscribeId}:${compressionKey(compression)}`)
    }
    return parts.join('|')
  })

  let running = false
  let again = false
  let stopped = false
  /** A failed read is tried again after this long, doubling to a minute. */
  let retryMs = 1000
  let retryTimer: ReturnType<typeof setTimeout> | null = null

  async function pump(): Promise<void> {
    if (running) {
      again = true
      return
    }
    running = true
    try {
      do {
        again = false
        const s = session()
        const r = reader.value
        let failed = false
        let seen = r.revision
        const toRead = r.sync(s, properties.value)
        if (r.revision !== seen) revision.value++
        for (const ref of toRead) {
          if (stopped) return
          let data: Uint8Array | null = null
          try {
            data = await getStreamData(s.sessionId, ref.streamId)
          } catch {
            data = null
          }
          if (!data && ref.byteCount > 0) failed = true
          seen = r.revision
          r.ingest(ref, data, s.draft)
          // Each stream shows as it is read.
          if (r.revision !== seen) revision.value++
        }
        if (failed && !stopped && retryTimer === null) {
          retryTimer = setTimeout(() => {
            retryTimer = null
            void pump()
          }, retryMs)
          retryMs = Math.min(retryMs * 2, 60_000)
        } else if (!failed) {
          retryMs = 1000
        }
      } while (again && !stopped)
    } finally {
      running = false
    }
  }

  watch(signature, () => void pump(), { immediate: true })
  onBeforeUnmount(() => {
    stopped = true
    if (retryTimer !== null) clearTimeout(retryTimer)
  })

  const catalogs = computed(() => {
    void revision.value
    return reader.value.views()
  })
  const packaging = computed(() => packagingIndex(catalogs.value))

  return {
    catalogs,
    packaging,
    catalogForStream: (streamId) => {
      void revision.value
      return reader.value.viewForStream(streamId)
    },
  }
}

/** Re-exported so components need not import the media package for a type. */
export type { CatalogTrack }

/**
 * MSF media and event timeline tracks, and the CMSF SAP type timeline, read
 * in the panel. A track is a timeline when the session's catalogs agree on
 * packaging "mediatimeline" (msf 7) or "eventtimeline" (msf 8); an event
 * timeline is a SAP type timeline when they also agree on
 * eventType "org.ietf.moq.cmsf.sap" (cmsf 3.6.1, cmsf-02 3.8.1). A media timeline template
 * is read from the catalog entry of a track of any packaging (msf-01 5.2.15).
 */

import type { CatalogDraft } from '@moqtap/media/catalog'
import type { CmsfDraft } from '@moqtap/media/cmaf'
import type { MsfCompression } from '@moqtap/media/compression'
import {
  type EventRecord,
  type MediaTimelineRecord,
  type ParsedMediaTimelineTemplate,
  parseEventTimeline,
  parseMediaTimeline,
  parseMediaTimelineTemplate,
  readSapTimeline,
  SAP_TIMELINE_EVENT_TYPE,
  type SapTimelineEntry,
  type TimelineDraft,
  type TimelineProblem,
  severityOf,
  type SpecRef,
  timelineProblemExpected,
  timelineProblemFound,
  timelineProblemRemedy,
  timelineProblemTitle,
} from '@moqtap/media/timeline'
import {
  agreedValue,
  catalogDrafts,
  namespaceText,
  registryTrackKey,
  type TrackKey,
  type TrackPackaging,
} from './catalogs'
import type { SourceUndecodable } from './loc'
import { compressionKey } from './msf-properties'
import { timelinePackaging } from './packaging'
import { makeProblem, mediaSpec, type PanelProblem, trackSubject } from './problems'
import type { TrackEntry } from './use-inspector'

export { SAP_TIMELINE_EVENT_TYPE }

export type TimelineKind = 'media' | 'event' | 'sap'

/** The CMSF draft of the catalogs describing a track, when they are all one. */
export function cmsfDraftOf(described: TrackPackaging | undefined): CmsfDraft | null {
  const drafts = [...catalogDrafts(described)]
  if (drafts.length !== 1) return null
  const d = drafts[0]
  return d === 'cmsf-00' || d === 'cmsf-01' || d === 'cmsf-02' ? d : null
}

/**
 * The timeline rules each catalog draft builds on. cmsf-00's [MSF],
 * draft-ietf-moq-warp-01, defines no event timeline, so a SAP timeline under
 * it cites cmsf-00 3.6.1 only.
 */
const TIMELINE_BASIS: Record<CatalogDraft, { draft: TimelineDraft | null; section: string }> = {
  'msf-00': { draft: 'msf-00', section: 'MSF-00 8.1' },
  'msf-01': { draft: 'msf-01', section: 'MSF-01 8.1' },
  'cmsf-00': { draft: null, section: 'CMSF-00 3.6.1' },
  'cmsf-01': { draft: 'msf-01', section: 'MSF-01 8.1' },
  'msf-02': { draft: 'msf-02', section: 'MSF-02 8.2' },
  'cmsf-02': { draft: 'msf-02', section: 'MSF-02 8.2' },
}

/** The MSF draft whose timeline rules the catalogs follow, when one. */
function timelineDraftOf(described: TrackPackaging | undefined): TimelineDraft | null {
  const bases = new Set([...catalogDrafts(described)].map((d) => TIMELINE_BASIS[d].draft))
  return bases.size === 1 ? [...bases][0]! : null
}

/** Where the event timeline rules the catalogs follow are. */
function timelineSectionOf(described: TrackPackaging | undefined): string {
  const sections = new Set([...catalogDrafts(described)].map((d) => TIMELINE_BASIS[d].section))
  return sections.size > 0 ? [...sections].join('; ') : 'MSF-00 8.1, MSF-01 8.1'
}

/** `MSF-00 8.1; CMSF-00 3.6.1` as rule references; the sentences are not known here. */
function sectionRefs(text: string, keyword: SpecRef['keyword']): SpecRef[] {
  return [...text.matchAll(/\b(CMSF|MSF)-(\d\d) ([\d.]+)/g)].map((m) => ({
    draft: m[1] === 'CMSF' ? 'cmsf' : 'msf',
    revision: m[2]!,
    section: m[3]!,
    keyword,
    quote: '',
  }))
}

/** The MSF draft that defines `template` (msf-01 5.2.15, msf-02 5.2.16) for each catalog draft. */
const TEMPLATE_DRAFTS: Partial<Record<CatalogDraft, TimelineDraft>> = {
  'msf-01': 'msf-01',
  'cmsf-01': 'msf-01',
  'msf-02': 'msf-02',
  'cmsf-02': 'msf-02',
}

/** The media timeline template the catalogs agree on for a track of any packaging, read; null when none. */
export function templateOf(
  described: TrackPackaging | undefined,
): ParsedMediaTimelineTemplate | null {
  const drafts = new Set([...catalogDrafts(described)].map((d) => TEMPLATE_DRAFTS[d]))
  const [draft] = drafts
  if (drafts.size !== 1 || draft === undefined) return null
  const text = agreedValue(described, (t) =>
    t.raw.template === undefined ? null : JSON.stringify(t.raw.template),
  )
  if (typeof text !== 'string') return null
  return parseMediaTimelineTemplate(JSON.parse(text), { draft })
}

export interface TimelineState {
  key: TrackKey
  kind: TimelineKind
  /** The CMSF draft of its catalogs, for a SAP timeline */
  draft: CmsfDraft | null
  timelineDraft: TimelineDraft | null
  /** Where the event timeline rules its catalogs follow are */
  timelineSection: string
  /** The timeline's namespace, which its dependencies share (msf 5.1.21, 5.2.14) */
  namespace: string
  /** The tracks it describes (msf 7.2, 8.2) */
  depends: string[]
  /** msf-02: the render groups it describes (7.2) */
  dependsGroups: number[]
  /** msf-02: how its track's properties say its objects are compressed (12.1.1) */
  compression: MsfCompression | null
  /** The eventType the catalogs agree on */
  eventType: string | null
  /** Objects read so far */
  objectCount: number
  /** Bytes of its streams that do not decode */
  undecodable: SourceUndecodable[]
}

/**
 * A track's timeline state, without what its objects say; null for a track
 * that is not a timeline.
 */
export function timelineStateOf(
  track: TrackEntry,
  key: TrackKey,
  described: TrackPackaging | undefined,
  compression: MsfCompression | null = null,
): Omit<TimelineState, 'objectCount' | 'undecodable'> | null {
  const packaging = timelinePackaging(described)
  if (!packaging) return null
  const eventType = agreedValue(described, (t) => t.eventType) ?? null
  const kind: TimelineKind =
    packaging === 'mediatimeline'
      ? 'media'
      : eventType === SAP_TIMELINE_EVENT_TYPE
        ? 'sap'
        : 'event'
  const depends = new Set(
    described?.claims.map((c) => JSON.stringify([c.track.depends, c.track.dependsRenderGroups])),
  )
  return {
    key,
    kind,
    draft: kind === 'sap' ? cmsfDraftOf(described) : null,
    timelineDraft: timelineDraftOf(described),
    timelineSection: timelineSectionOf(described),
    namespace: namespaceText(track.trackNamespace),
    // Catalogs that disagree on depends leave the described track open.
    depends: depends.size === 1 ? (described?.track.depends ?? []) : [],
    dependsGroups: depends.size === 1 ? (described?.track.dependsRenderGroups ?? []) : [],
    compression,
    eventType,
  }
}

export function timelineSignature(state: TimelineState): string {
  return `timeline|${state.kind}|${state.draft ?? ''}|${state.timelineDraft ?? ''}|${state.timelineSection}|${compressionKey(state.compression)}`
}

export type { TimelineProblem }

/** One timeline object, read. */
export type TimelineObjectView =
  /** `reason` says why a compressed payload does not decompress */
  | { kind: 'invalid'; problems: TimelineProblem[]; reason?: string }
  | { kind: 'media'; records: MediaTimelineRecord[]; problems: TimelineProblem[] }
  | { kind: 'event'; records: EventRecord[]; problems: TimelineProblem[] }
  | {
      kind: 'sap'
      records: EventRecord[]
      entries: SapTimelineEntry[]
      problems: TimelineProblem[]
    }

/** Read one timeline object's payload as its track's kind of timeline. */
export function readTimelineObject(payload: Uint8Array, state: TimelineState): TimelineObjectView {
  const options = state.timelineDraft ? { draft: state.timelineDraft } : {}
  if (state.kind === 'media') {
    const parsed = parseMediaTimeline(payload, options)
    return parsed.kind === 'records'
      ? { kind: 'media', records: parsed.records, problems: parsed.problems }
      : { kind: 'invalid', problems: parsed.problems }
  }
  const parsed = parseEventTimeline(payload, options)
  if (state.kind === 'event') {
    return parsed.kind === 'records'
      ? { kind: 'event', records: parsed.records, problems: parsed.problems }
      : { kind: 'invalid', problems: parsed.problems }
  }
  // Without one MSF draft, cite the rules the catalogs' drafts build on.
  const problems = state.timelineDraft
    ? parsed.problems
    : parsed.problems.map((p) => {
        const [spec, ...also] = sectionRefs(state.timelineSection, p.spec.keyword)
        return { ...p, section: state.timelineSection, ...(spec ? { spec, also } : {}) }
      })
  if (parsed.kind !== 'records') return { kind: 'invalid', problems }
  const sap = readSapTimeline(parsed.records, state.draft ? { draft: state.draft } : {})
  return {
    kind: 'sap',
    records: parsed.records,
    entries: sap.entries,
    problems: [...problems, ...sap.problems],
  }
}

/** A timeline kind as the panel names it. */
export const TIMELINE_LABELS: Record<TimelineKind, string> = {
  media: 'Media timeline',
  event: 'Event timeline',
  sap: 'SAP timeline',
}

/** The templates that do not read, once for each track and kind of problem (msf-01 7.4.1). */
export function templateProblems(
  tracks: Iterable<TrackEntry>,
  packaging: ReadonlyMap<TrackKey, TrackPackaging>,
): PanelProblem[] {
  const out: PanelProblem[] = []
  const seen = new Set<TrackKey>()
  for (const track of tracks) {
    const key = registryTrackKey(track)
    if (seen.has(key)) continue
    seen.add(key)
    const template = templateOf(packaging.get(key))
    if (!template) continue
    const byFamily = new Map<string, TimelineProblem[]>()
    for (const p of template.problems) {
      const k = JSON.stringify([p.family, severityOf(p)])
      byFamily.set(k, [...(byFamily.get(k) ?? []), p])
    }
    for (const problems of byFamily.values()) {
      const first = problems[0]!
      out.push(
        makeProblem({
          source: 'catalog',
          id: first.id,
          family: first.family,
          severity: severityOf(first),
          subject: trackSubject(track),
          title: timelineProblemTitle(problems),
          found: timelineProblemFound(problems) || null,
          expected: timelineProblemExpected(problems) || null,
          remedy: timelineProblemRemedy(problems) || null,
          spec: mediaSpec(first.spec),
          also: first.also.map(mediaSpec),
        }),
      )
    }
  }
  return out
}

/** A template's six values, read. */
export type MediaTimelineTemplate = NonNullable<ParsedMediaTimelineTemplate['template']>

/** A template's six values as the panel writes them. */
export function templateText(template: MediaTimelineTemplate): string {
  const t = template
  return `media time ${t.startMediaTime} ms + ${t.deltaMediaTime} ms · Location [${t.startGroup}, ${t.startObject}] + [${t.deltaGroup}, ${t.deltaObject}] · wallclock ${t.startWallclock} ms + ${t.deltaWallclock} ms`
}

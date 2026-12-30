/** What a document reports about its workers, and what the panel gets for the tab. */

/** Page → background, once its tab is inspected and whenever it changes. */
export interface WorkersMsg {
  readonly type: 'workers'
  /** The document has the hook. */
  readonly hooked: boolean
  readonly created: number
  /** Workers without the hook that it was to get. */
  readonly failed: number
  /** The first {@link MAX_NAMED} of those. */
  readonly urls: readonly string[]
  /** Workers left alone because their site is on the exclusion list. */
  readonly listed: number
  /** Workers left alone because no panel was open. */
  readonly passed: number
}

/** The tab's documents together. */
export interface TabWorkers extends Omit<WorkersMsg, 'type' | 'hooked'> {
  /** Some document lacks the hook. */
  readonly late: boolean
}

export const MAX_NAMED = 10
export const MAX_URL = 2_048

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 1_000_000

/** The page can post this itself, so it is checked and bounded. */
export function readWorkersMsg(v: unknown): WorkersMsg | null {
  if (typeof v !== 'object' || v === null) return null
  const m = v as Record<string, unknown>
  if (m.type !== 'workers' || typeof m.hooked !== 'boolean') return null
  if (!isCount(m.created) || !isCount(m.failed) || !isCount(m.listed) || !isCount(m.passed)) return null
  if (!Array.isArray(m.urls)) return null
  const urls = m.urls.filter((u): u is string => typeof u === 'string').slice(0, MAX_NAMED)
  return {
    type: 'workers',
    hooked: m.hooked,
    created: m.created,
    failed: m.failed,
    urls: urls.map((u) => u.slice(0, MAX_URL)),
    listed: m.listed,
    passed: m.passed,
  }
}

export function tabWorkers(frames: Iterable<WorkersMsg>): TabWorkers | null {
  const all = [...frames]
  if (all.length === 0) return null
  const sum = (k: 'created' | 'failed' | 'listed' | 'passed') => all.reduce((n, f) => n + f[k], 0)
  return {
    late: all.some((f) => !f.hooked),
    created: sum('created'),
    failed: sum('failed'),
    urls: all.flatMap((f) => f.urls).slice(0, MAX_NAMED),
    listed: sum('listed'),
    passed: sum('passed'),
  }
}

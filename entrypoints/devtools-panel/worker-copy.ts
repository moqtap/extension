import type { TabWorkers } from '@/src/workers/messages'

export const LATE_NOTICE =
  "This page loaded before the panel was opened. Connections inside web workers aren't shown."

const their = (n: number) => (n === 1 ? 'Its' : 'Their')

/** Workers the hook failed in; null when there are none. */
export function failedNotice(w: TabWorkers | null): string | null {
  if (w === null || w.failed === 0) return null
  const rest = w.failed - w.urls.length
  const names = [...w.urls, ...(rest > 0 ? [`${rest} more`] : [])].join(', ')
  const which = w.created === 1 ? 'the worker' : `${w.failed} of the ${w.created} workers`
  return `The extension can't see into ${which} this page created: ${names}. ${their(w.failed)} connections aren't shown.`
}

/** Workers left alone because their site is on the exclusion list; null when there are none. */
export function listedNotice(w: TabWorkers | null): string | null {
  if (w === null || w.listed === 0) return null
  return `The extension left ${w.listed === 1 ? '1 worker' : `${w.listed} workers`} alone because the site is in Worker exclusions in Settings. ${their(w.listed)} connections aren't shown.`
}

/** Workers made while the tab had no panel; null when there are none. */
export function passedNotice(w: TabWorkers | null): string | null {
  if (w === null || w.passed === 0) return null
  return `This page created ${w.passed === 1 ? '1 worker' : `${w.passed} workers`} while the panel was closed. ${their(w.passed)} connections aren't shown.`
}

/** How many workers the page created; null when there are none or some may be unknown. */
export function workerCount(w: TabWorkers | null): string | null {
  if (w === null || w.late || w.created === 0) return null
  return `This page created ${w.created === 1 ? '1 worker' : `${w.created} workers`}.`
}

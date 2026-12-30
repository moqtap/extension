/** Sent by the registered `worker-hook.js` as a document starts: the page script and the bridge listen. */
export const HOOK_EVENT = 'moqtap-worker-hook'

/** The id the background registers `worker-hook.js` under. */
export const WORKER_SCRIPT_ID = 'moqtap-worker-hook'

const QUERY_EVENT = 'moqtap-worker-hook-query'

/** Answers {@link hookedBefore} in a page whose worker constructors are patched. */
export function answerHooked(): void {
  window.addEventListener(QUERY_EVENT, (ev) => ev.preventDefault())
}

/**
 * Whether an earlier copy of the page script patched this page's worker
 * constructors. Firefox runs the content scripts again in open pages when the
 * extension reloads; the page keeps the patches of the copy before.
 */
export function hookedBefore(): boolean {
  return !window.dispatchEvent(new Event(QUERY_EVENT, { cancelable: true }))
}

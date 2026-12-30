/** What each tab's documents last reported about their workers, for the panel. */

import { tabWorkers, type TabWorkers, type WorkersMsg } from './messages'

export class TabReports {
  /** tabId → frameId → report */
  private readonly live = new Map<number, Map<number, WorkersMsg>>()
  /** The reports of frames that are gone from the page, together. */
  private readonly gone = new Map<number, WorkersMsg>()

  report(tabId: number, frameId: number, msg: WorkersMsg): void {
    let frames = this.live.get(tabId)
    if (frames === undefined) this.live.set(tabId, (frames = new Map()))
    frames.set(frameId, msg)
  }

  /** A document is gone or replaced. The page keeps what its frames did, until it goes itself. */
  documentGone(tabId: number, frameId: number): void {
    if (frameId === 0) return this.forget(tabId)
    const frames = this.live.get(tabId)
    const last = frames?.get(frameId)
    if (last === undefined) return
    frames!.delete(frameId)
    const was = this.gone.get(tabId)
    const { late, ...sum } = tabWorkers(was === undefined ? [last] : [was, last])!
    this.gone.set(tabId, { type: 'workers', hooked: !late, ...sum })
  }

  forget(tabId: number): void {
    this.live.delete(tabId)
    this.gone.delete(tabId)
  }

  /**
   * @param registered whether a reload would hook the page's workers; the panel hears nothing before
   * @returns null too when no document has reported
   */
  view(tabId: number, registered: boolean): TabWorkers | null {
    const gone = this.gone.get(tabId)
    return registered ? tabWorkers([...(gone ? [gone] : []), ...(this.live.get(tabId)?.values() ?? [])]) : null
  }
}

/** A document's worker hook: whether it is on, and what became of the page's workers. */

import { MAX_NAMED, MAX_URL, type WorkersMsg } from './messages'

export class PageWorkers {
  private hooked = false
  private inspected = false
  private standing = false
  private created = 0
  private passed = 0
  private listed = 0
  /** Workers without the hook that may run, by URL. */
  private readonly failed = new Set<{ readonly url: string }>()
  private queued = false

  constructor(
    private readonly post: (msg: WorkersMsg) => void,
    private readonly later: (fn: () => void) => void = (fn) => queueMicrotask(fn),
  ) {}

  /** The document's worker constructors are to be patched; false when they already are. */
  hook(): boolean {
    if (this.hooked) return false
    this.hooked = true
    return true
  }

  /** Nobody inspects the tab. */
  standDown(): void {
    this.standing = true
    this.inspected = false
  }

  /** A panel inspects the tab; also after the bridge reconnects. */
  activate(): void {
    this.standing = false
    this.inspected = true
    this.changed()
  }

  /** Whether a worker created now starts as the page wrote it. */
  passes(): boolean {
    return this.standing
  }

  add(): void {
    this.created++
    this.changed()
  }

  /** A worker started as the page wrote it, because {@link passes} said so. */
  addPassed(): void {
    this.created++
    this.passed++
    this.changed()
  }

  /** A worker lacks the hook. @returns takes it back: the worker does not run at all */
  addFailed(url: string): () => void {
    const entry = { url: url.slice(0, MAX_URL) }
    this.failed.add(entry)
    this.changed()
    return () => {
      if (this.failed.delete(entry)) this.changed()
    }
  }

  addListed(): void {
    this.listed++
    this.changed()
  }

  private changed(): void {
    if (!this.inspected || this.queued) return
    this.queued = true
    this.later(() => {
      this.queued = false
      if (!this.inspected) return
      this.post({
        type: 'workers',
        hooked: this.hooked,
        created: this.created,
        failed: this.failed.size,
        urls: [...this.failed].slice(0, MAX_NAMED).map((f) => f.url),
        listed: this.listed,
        passed: this.passed,
      })
    })
  }
}

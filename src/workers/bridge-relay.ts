/** What the bridge tells its page about workers: nothing, unless the page has the worker hook. */

import type { ExclusionNotice } from '@/src/storage/worker-exclusions'

export class WorkerRelay {
  private hooked = false
  private alone = false
  private told = false
  private notice: ExclusionNotice | null = null

  constructor(private readonly post: (msg: ExclusionNotice | { source: 'moqtap-stand-down' }) => void) {}

  /** The page's worker constructors were patched. */
  hook(): void {
    this.hooked = true
    this.flush()
  }

  /** Nobody inspects the tab. */
  standDown(): void {
    this.alone = true
    this.flush()
  }

  /** A panel inspects the tab. */
  activate(): void {
    this.alone = false
    this.told = false
  }

  /** The page's origin is on the exclusion list. */
  listed(notice: ExclusionNotice): void {
    this.notice = notice
    this.flush()
  }

  private flush(): void {
    if (!this.hooked) return
    if (this.notice !== null) this.post(this.notice)
    this.notice = null
    if (!this.alone || this.told) return
    this.told = true
    this.post({ source: 'moqtap-stand-down' })
  }
}

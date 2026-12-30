/** A document's worker hook: whether it is on, and whether it leaves new workers alone. */

export class PageWorkers {
  private hooked = false
  private standing = false

  /** The document's worker constructors are to be patched; false when they already are. */
  hook(): boolean {
    if (this.hooked) return false
    this.hooked = true
    return true
  }

  /** Nobody inspects the tab. */
  standDown(): void {
    this.standing = true
  }

  /** A panel inspects the tab; also after the bridge reconnects. */
  activate(): void {
    this.standing = false
  }

  /** Whether a worker created now starts as the page wrote it. */
  passes(): boolean {
    return this.standing
  }
}

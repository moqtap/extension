/**
 * Keeps the worker hook registered while a panel is open or a tab has an
 * impairment profile, across restarts of the background, and tells every frame
 * of any other tab to stand down, whether or not it has the hook: a document
 * can start with it and connect after its removal.
 */

import type { KeyValueArea } from '@/src/account/stores'

export const INSPECTED_KEY = 'moqtap-inspected-tabs'
/** How long a restarted background waits for open panels to reconnect. */
export const RECONNECT_MS = 5_000

export interface WorkerHookDeps {
  /** `storage.session`, so inspected tabs outlive a restart of the background. */
  readonly store: KeyValueArea
  /** Registers the script that hooks workers in new documents, or removes it. */
  readonly setScript: (on: boolean) => Promise<unknown>
  readonly isRegistered: () => Promise<boolean>
  /** Tells a frame to leave the workers it creates from now on alone. */
  readonly standDown: (tabId: number, frameId: number) => void
  readonly hasProfile: (tabId: number) => boolean
  /** The tab's connected frames. */
  readonly frames: (tabId: number) => Iterable<number>
  readonly after: (ms: number, fn: () => void) => void
}

export class WorkerHook {
  private readonly panels = new Set<number>()
  /** Tabs inspected before the background restarted, whose panels are not back yet. */
  private readonly awaited = new Set<number>()
  private profiles = false
  private settled = false
  private registered = false
  private chain: Promise<void> = Promise.resolve()
  readonly ready: Promise<void>

  constructor(private readonly deps: WorkerHookDeps) {
    this.ready = this.restore()
    deps.after(RECONNECT_MS, () => {
      void this.ready.then(() => {
        this.settled = true
        const tabs = [...this.awaited]
        this.awaited.clear()
        this.persist()
        for (const t of tabs) this.recheck(t)
        return this.sync()
      })
    })
  }

  /** Documents that start now are hooked. */
  get active(): boolean {
    return this.registered
  }

  /** Resolves once documents that start from now on are hooked. */
  panelOpened(tabId: number): Promise<void> {
    this.panels.add(tabId)
    return this.changed()
  }

  panelClosed(tabId: number): void {
    this.panels.delete(tabId)
    this.awaited.delete(tabId)
    void this.changed()
    this.recheck(tabId)
  }

  /** The tab may have lost its panel or profile. */
  recheck(tabId: number): void {
    if (!this.uses(tabId)) for (const f of this.deps.frames(tabId)) this.deps.standDown(tabId, f)
  }

  tabRemoved(tabId: number): void {
    if (this.panels.delete(tabId) || this.awaited.delete(tabId)) void this.changed()
  }

  /** @param any whether some tab has a profile */
  setProfiles(any: boolean): Promise<void> {
    this.profiles = any
    return this.sync()
  }

  /** A frame's bridge connected: a new document, or a reconnect. */
  async frameConnected(tabId: number, frameId: number): Promise<void> {
    await this.ready
    if (!this.uses(tabId)) this.deps.standDown(tabId, frameId)
  }

  private uses(tabId: number): boolean {
    return this.panels.has(tabId) || this.awaited.has(tabId) || this.deps.hasProfile(tabId)
  }

  private async restore(): Promise<void> {
    const raw = await this.deps.store.get(INSPECTED_KEY).catch(() => undefined)
    if (Array.isArray(raw)) {
      for (const id of raw) if (Number.isInteger(id)) this.awaited.add(id as number)
    }
    this.registered = await this.deps.isRegistered().catch(() => false)
    await this.sync()
  }

  private async changed(): Promise<void> {
    await this.ready
    this.persist()
    await this.sync()
  }

  private persist(): void {
    void this.deps.store.set(INSPECTED_KEY, [...new Set([...this.panels, ...this.awaited])]).catch(() => {})
  }

  /** Retried by the next change when the browser refuses. */
  private sync(): Promise<void> {
    this.chain = this.chain.then(async () => {
      const on = this.panels.size > 0 || this.awaited.size > 0 || this.profiles
      // An open panel may not have reconnected yet.
      if (on === this.registered || (!on && !this.settled)) return
      try {
        await this.deps.setScript(on)
        this.registered = on
      } catch (err) {
        console.warn('[moqtap workers]', err)
      }
    })
    return this.chain
  }
}

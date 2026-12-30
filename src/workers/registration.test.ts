import { afterEach, describe, expect, it, vi } from 'vitest'
import { INSPECTED_KEY, RECONNECT_MS, WorkerHook } from './registration'

/** What outlives the background: storage.session and the browser's registration. */
interface Browser {
  data: Map<string, unknown>
  registered: boolean
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0))
}

async function start(b: Browser = { data: new Map(), registered: false }) {
  const stood: [number, number][] = []
  const calls: boolean[] = []
  const profiles = new Set<number>()
  const frames = new Map<number, number[]>()
  let refuse = false
  let elapse = () => {}
  const hook = new WorkerHook({
    store: {
      get: async (k) => structuredClone(b.data.get(k)),
      set: async (k, v) => void b.data.set(k, structuredClone(v)),
      remove: async (k) => void b.data.delete(k),
    },
    setScript: async (on) => {
      if (refuse) throw new Error('refused')
      calls.push(on)
      b.registered = on
    },
    isRegistered: async () => b.registered,
    standDown: (t, f) => stood.push([t, f]),
    hasProfile: (t) => profiles.has(t),
    frames: (t) => frames.get(t) ?? [],
    after: (ms, fn) => {
      expect(ms).toBe(RECONNECT_MS)
      elapse = fn
    },
  })
  await settle()
  return {
    b,
    hook,
    stood,
    calls,
    profiles,
    frames,
    refuse: (on: boolean) => void (refuse = on),
    /** The wait for panels to reconnect ends. */
    elapse: async () => {
      elapse()
      await settle()
    },
  }
}

afterEach(() => void vi.useRealTimers())

describe('WorkerHook', () => {
  // The panel's first retry comes after 500 ms (use-inspector.ts).
  it('keeps the registration for a panel that reconnects after 500 ms', async () => {
    vi.useFakeTimers()
    const calls: boolean[] = []
    const stood: number[] = []
    const hook = new WorkerHook({
      store: { get: async () => [1], set: async () => {}, remove: async () => {} },
      setScript: async (on) => void calls.push(on),
      isRegistered: async () => true,
      standDown: (t) => stood.push(t),
      hasProfile: () => false,
      frames: () => [0],
      after: (ms, fn) => void setTimeout(fn, ms),
    })
    await hook.frameConnected(1, 0)
    await vi.advanceTimersByTimeAsync(600)
    await hook.panelOpened(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect([calls, stood]).toEqual([[], []])
    hook.panelClosed(1)
    await vi.advanceTimersByTimeAsync(0)
    expect([calls, stood]).toEqual([[false], [1]])
  })

  it('registers nothing until a panel opens, and removes it with the last panel', async () => {
    const s = await start()
    await s.elapse()
    expect(s.calls).toEqual([])
    await s.hook.panelOpened(1)
    await s.hook.panelOpened(2)
    expect(s.calls).toEqual([true])
    s.hook.panelClosed(1)
    await settle()
    expect(s.b.registered).toBe(true)
    s.hook.panelClosed(2)
    await settle()
    expect(s.b.registered).toBe(false)
  })

  it('stays registered for a profile without a panel', async () => {
    const s = await start()
    await s.elapse()
    await s.hook.panelOpened(1)
    s.profiles.add(1)
    await s.hook.setProfiles(true)
    s.frames.set(1, [0])
    s.hook.panelClosed(1)
    await settle()
    expect(s.b.registered).toBe(true)
    expect(s.stood).toEqual([])
    s.profiles.delete(1)
    s.hook.recheck(1)
    expect(s.stood).toEqual([[1, 0]])
    await s.hook.setProfiles(false)
    expect(s.b.registered).toBe(false)
  })

  it('keeps the registration over a restart while panels reconnect', async () => {
    const first = await start()
    await first.hook.panelOpened(1)
    const s = await start(first.b)
    expect(s.b.registered).toBe(true)
    await s.hook.frameConnected(1, 0)
    expect(s.stood).toEqual([])
    await s.hook.panelOpened(1)
    await s.elapse()
    expect(s.b.registered).toBe(true)
    expect(s.calls).toEqual([])
  })

  it('removes it after a restart when no panel comes back', async () => {
    const first = await start()
    await first.hook.panelOpened(1)
    const s = await start(first.b)
    await s.elapse()
    expect(s.b.registered).toBe(false)
    expect(s.b.data.get(INSPECTED_KEY)).toEqual([])
  })

  it('does not remove a registration before the wait ends, even with no tab stored', async () => {
    const s = await start({ data: new Map(), registered: true })
    expect(s.b.registered).toBe(true)
    await s.elapse()
    expect(s.b.registered).toBe(false)
  })

  it('registers again when the registration is gone', async () => {
    const first = await start()
    await first.hook.panelOpened(1)
    first.b.registered = false
    const s = await start(first.b)
    expect(s.b.registered).toBe(true)
  })

  it('tells a frame that connects after the hook was removed: it may have started with it', async () => {
    const s = await start()
    await s.elapse()
    await s.hook.panelOpened(1)
    s.hook.panelClosed(1)
    await settle()
    expect(s.b.registered).toBe(false)
    await s.hook.frameConnected(1, 0)
    expect(s.stood).toEqual([[1, 0]])
  })

  it('tells the frames that connected while a restarted background waited in vain', async () => {
    const first = await start()
    await first.hook.panelOpened(1)
    const s = await start(first.b)
    s.frames.set(1, [0, 4])
    await s.hook.frameConnected(1, 0)
    await s.hook.frameConnected(1, 4)
    expect(s.stood).toEqual([])
    await s.elapse()
    expect(s.stood).toEqual([[1, 0], [1, 4]])
  })

  it('tells every frame of an uninspected tab to stand down', async () => {
    const s = await start()
    await s.hook.panelOpened(1)
    await s.hook.frameConnected(1, 0)
    await s.hook.frameConnected(2, 0)
    await s.hook.frameConnected(2, 7)
    expect(s.stood).toEqual([[2, 0], [2, 7]])
  })

  it('tells the tab of a closed panel to stand down', async () => {
    const s = await start()
    await s.hook.panelOpened(1)
    s.frames.set(1, [0, 3])
    s.hook.panelClosed(1)
    expect(s.stood).toEqual([[1, 0], [1, 3]])
  })

  it('forgets a closed tab', async () => {
    const s = await start()
    await s.elapse()
    await s.hook.panelOpened(1)
    s.hook.tabRemoved(1)
    await settle()
    expect(s.b.registered).toBe(false)
    expect(s.b.data.get(INSPECTED_KEY)).toEqual([])
  })

  it('is not active when the browser refuses, and tries again on the next change', async () => {
    const s = await start()
    s.refuse(true)
    await s.hook.panelOpened(1)
    expect(s.hook.active).toBe(false)
    s.refuse(false)
    await s.hook.panelOpened(2)
    expect(s.hook.active).toBe(true)
  })
})

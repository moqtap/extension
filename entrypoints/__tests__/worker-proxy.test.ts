import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as unknown as Record<string, unknown>).defineContentScript = (c: unknown) => c
})

import { createWorkerProxy, deferRevocation, wrapWorkerScript } from '../content'

type Ev = Event & { data?: unknown }
type Fn = (e: Ev) => void

/** A Worker whose events are trusted, which node's EventTarget cannot dispatch. */
class FakeWorker {
  static made: FakeWorker[] = []
  posted: unknown[] = []
  terminated = false
  private listeners: { type: string; fn: Fn; capture: boolean; once: boolean }[] = []
  private handlers: Record<string, Fn | null> = {}
  constructor(readonly url: string) {
    FakeWorker.made.push(this)
  }
  get onmessage() {
    return this.handlers.message ?? null
  }
  set onmessage(fn: Fn | null) {
    if (fn && !this.handlers.message) this.addEventListener('message', (e) => this.handlers.message?.(e))
    this.handlers.message = fn
  }
  postMessage(data: unknown) {
    this.posted.push(data)
  }
  terminate() {
    this.terminated = true
  }
  addEventListener(type: string, fn: Fn, o?: boolean | AddEventListenerOptions) {
    const opts = typeof o === 'object' ? o : { capture: o }
    this.listeners.push({ type, fn, capture: !!opts.capture, once: !!opts.once })
  }
  removeEventListener(type: string, fn: Fn, o?: boolean | EventListenerOptions) {
    const capture = !!(typeof o === 'object' ? o.capture : o)
    this.listeners = this.listeners.filter((l) => l.type !== type || l.fn !== fn || l.capture !== capture)
  }
  dispatchEvent(ev: Event) {
    this.run(ev)
    return true
  }
  /** As the browser does: capture listeners first, trusted. */
  emit(type: string, init: { data?: unknown; message?: string } = {}) {
    let stopped = false
    const ev = { type, isTrusted: true, origin: '', ports: [], ...init, preventDefault() {}, stopImmediatePropagation: () => (stopped = true) }
    this.run(ev as unknown as Ev, () => stopped)
  }
  private run(ev: Ev, stopped = () => false) {
    const all = this.listeners.filter((l) => l.type === ev.type)
    for (const l of [...all.filter((x) => x.capture), ...all.filter((x) => !x.capture)]) {
      if (stopped()) return
      if (l.once) this.listeners = this.listeners.filter((x) => x !== l)
      l.fn(ev)
    }
  }
}

const READY = { data: { source: 'moqtap-hook-ready' } }
const drained = () => new Promise<void>((r) => setTimeout(r, 50))

function setup() {
  const first = new FakeWorker('wrapped')
  const settled = vi.fn()
  const w = createWorkerProxy(
    FakeWorker as unknown as new (url: string | URL) => Worker,
    first as unknown as Worker,
    'https://page.example/w.js',
    undefined,
    settled,
    vi.fn(),
    vi.fn(),
  )
  const got: unknown[] = []
  return { first, w, settled, got, push: (e: MessageEvent) => void got.push(e.data) }
}

beforeEach(() => {
  FakeWorker.made = []
  vi.stubGlobal('location', { href: 'https://page.example/', origin: 'https://page.example' })
  vi.stubGlobal('window', { postMessage: vi.fn() })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('createWorkerProxy', () => {
  it('keeps a late heartbeat from the page', () => {
    vi.useFakeTimers()
    const { first, w, got, push } = setup()
    w.onmessage = push
    w.addEventListener('message', push, true)
    vi.advanceTimersByTime(5000)
    first.emit('message', READY)
    expect(got).toEqual([])
  })

  it('delivers what the worker posts before its heartbeat, in order', async () => {
    const { first, w, got, push } = setup()
    w.onmessage = push
    first.emit('message', { data: 1 })
    first.emit('message', { data: 2 })
    first.emit('message', READY)
    first.emit('message', { data: 3 })
    await drained()
    expect(got).toEqual([1, 2, 3])
  })

  it('lets a page await one message, then the next', async () => {
    const { first, w } = setup()
    const next = () => new Promise((r) => w.addEventListener('message', (e) => r(e.data), { once: true }))
    const both = (async () => [await next(), await next()])()
    first.emit('message', { data: 1 })
    first.emit('message', { data: 2 })
    first.emit('message', READY)
    expect(await both).toEqual([1, 2])
  })

  it('delivers messages of a worker whose script never returns', async () => {
    const { first, w, got, push } = setup()
    w.onmessage = push
    first.emit('message', { data: 1 })
    await new Promise((r) => setTimeout(r, 700))
    expect(got).toEqual([1])
  })

  it('moves listeners and posts to the replacement, without repeating messages', async () => {
    const { first, w, settled, got, push } = setup()
    const removed = vi.fn()
    const onError = vi.fn()
    w.addEventListener('message', push, { once: true })
    w.addEventListener('message', removed)
    w.removeEventListener('message', removed)
    w.addEventListener('error', onError)
    w.postMessage('hello')
    first.emit('message', { data: 'top' })
    first.emit('error', { message: 'blocked' })
    const second = FakeWorker.made[1]!
    expect([first.terminated, second.url, second.posted]).toEqual([true, 'https://page.example/w.js', ['hello']])
    second.emit('message', { data: 'top' })
    second.emit('message', { data: 'more' })
    await drained()
    expect(got).toEqual(['top'])
    expect(removed).not.toHaveBeenCalled()
    expect(onError).not.toHaveBeenCalled()
    second.emit('error', { message: 'its own' })
    expect(onError).toHaveBeenCalledOnce()
    expect(settled).toHaveBeenCalledOnce()
  })

  it('replaces a worker that fails to load after a long wait', () => {
    vi.useFakeTimers()
    const { first } = setup()
    vi.advanceTimersByTime(5000)
    first.emit('error')
    expect(FakeWorker.made).toHaveLength(2)
  })

  it('copies and transfers at the call, like postMessage', () => {
    const { first, w } = setup()
    const buf = new ArrayBuffer(8)
    const msg = { a: 1 }
    w.postMessage(buf, [buf])
    w.postMessage(msg)
    msg.a = 2
    expect(buf.byteLength).toBe(0)
    expect(() => w.postMessage(() => 1)).toThrow()
    expect(first.posted).toEqual([])
    first.emit('message', READY)
    expect((first.posted[0] as ArrayBuffer).byteLength).toBe(8)
    expect(first.posted[1]).toEqual({ a: 1 })
  })

  it('reads back the handler that was set', () => {
    const { w, push } = setup()
    expect(w.onmessage).toBeNull()
    w.onmessage = push
    expect(w.onmessage).toBe(push)
    expect('onmessage' in w).toBe(true)
  })

  it('delivers nothing after terminate', async () => {
    const { first, w, got, push } = setup()
    w.onmessage = push
    first.emit('message', { data: 1 })
    w.terminate()
    first.emit('message', READY)
    await drained()
    expect(got).toEqual([])
  })
})

describe('deferRevocation', () => {
  it('holds a revocation until every worker using the URL has loaded', () => {
    const revoke = vi.fn()
    const target = { revokeObjectURL: revoke }
    const keep = deferRevocation(target)
    const a = keep('blob:x')
    const b = keep('blob:x')
    target.revokeObjectURL('blob:x')
    target.revokeObjectURL('blob:y')
    expect(revoke.mock.calls).toEqual([['blob:y']])
    a()
    a()
    expect(revoke).toHaveBeenCalledTimes(1)
    b()
    expect(revoke.mock.calls).toEqual([['blob:y'], ['blob:x']])
  })
})

describe('wrapWorkerScript', () => {
  it('imports a module statically, after the hook', async () => {
    const blobs: Blob[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => `blob:${blobs.push(b as Blob)}`)
    const { url } = wrapWorkerScript('/w.js', { type: 'module' }, 'HOOK')
    expect(url).toBe('blob:2')
    expect(await blobs[1]!.text()).toBe('import "blob:1";\nimport "https://page.example/w.js";')
    expect(await blobs[0]!.text()).toMatch(/HOOK[^]*moqtap-hook-ready/)
    vi.restoreAllMocks()
  })
})

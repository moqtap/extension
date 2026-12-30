import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WorkersMsg } from '@/src/workers/messages'
import { FakeWorker } from './fake-worker'

vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown>
  g.defineContentScript = (c: unknown) => c
  g.defineUnlistedScript = (fn: unknown) => fn
})

/** Refuses what a browser refuses as the constructor is called. */
class NativeWorker extends FakeWorker {
  static refuse: (url: string) => void = () => {}
  constructor(...args: [url?: string, options?: WorkerOptions]) {
    super(...args)
    NativeWorker.refuse(String(args[0]))
  }
}
class NativeSharedWorker extends NativeWorker {
  readonly port = Object.assign(new FakeWorker('port'), { start() {} })
}

const PAGE = 'https://page.example'
const g = globalThis as unknown as Record<string, unknown>
const nativeRevoke = URL.revokeObjectURL
const nativeQueue = globalThis.queueMicrotask
let listeners: Record<string, ((e: unknown) => void)[]> = {}
let toBridge: (m: object) => void = () => {}
let posted: { source?: string; payload?: { type: string } }[] = []

const fire = (type: string, e: object) => {
  for (const fn of [...(listeners[type] ?? [])]) fn({ type, isTrusted: true, ...e })
}
const say = (data: object) => fire('message', { source: g.window, data })
const settle = () => new Promise((r) => setTimeout(r, 0))

/** A new document: the page script runs, then the registered one when `registered`. */
async function load(registered: boolean) {
  vi.resetModules()
  const content = (await import('../content')).default as unknown as { main: () => void }
  const hook = (await import('../worker-hook')).default as unknown as () => void
  const before = Reflect.ownKeys(globalThis)
  content.main()
  if (registered) hook()
  return { hook, added: Reflect.ownKeys(globalThis).filter((k) => !before.includes(k)) }
}
/** Firefox runs the content scripts again in open pages when the extension reloads. */
async function reloadExtension() {
  await load(false)
  const bridge = (await import('../bridge.content')).default as unknown as { main: () => void }
  bridge.main()
}
const make = (url: unknown = '/w.js', name = 'Worker') => {
  new (g[name] as new (url: unknown) => unknown)(url)
  return FakeWorker.made.findLast((w) => w.url !== 'port')!
}
const excluded = () => posted.some((m) => m.payload?.type === 'worker:csp-recovered')
const report = async () => {
  await settle()
  return posted.map((m) => m.payload).findLast((p) => p?.type === 'workers') as WorkersMsg | undefined
}
const inspected = async () => {
  await load(true)
  say({ source: 'moqtap-activate' })
}

beforeEach(() => {
  listeners = {}
  posted = []
  FakeWorker.made = []
  NativeWorker.refuse = () => {}
  g.window = {
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn),
    dispatchEvent: (e: Event) => {
      let free = true
      fire(e.type, { preventDefault: () => (free = false) })
      return free
    },
    postMessage: (m: { source?: string }) => posted.push(m),
  }
  g.location = new URL(`${PAGE}/`)
  g.origin = PAGE
  g.browser = {
    storage: { local: { get: async () => ({}) } },
    runtime: { connect: () => ({ onMessage: { addListener: (fn: typeof toBridge) => (toBridge = fn) }, onDisconnect: { addListener() {} } }) },
  }
  g.self = globalThis
  g.document = { baseURI: `${PAGE}/` }
  for (const [name, Native] of [['Worker', NativeWorker], ['SharedWorker', NativeSharedWorker]] as const) {
    Object.defineProperty(Native.prototype, 'constructor', { value: Native, configurable: true, writable: true })
    g[name] = Native
  }
  URL.revokeObjectURL = nativeRevoke
  // As a browser does, refuses to run as another object's method.
  g.queueMicrotask = function (this: unknown, fn: () => void) {
    if (this !== undefined && this !== globalThis) throw new TypeError('Illegal invocation')
    nativeQueue(fn)
  }
})
afterEach(() => {
  for (const k of ['window', 'location', 'document', 'Worker', 'SharedWorker', 'WebTransport', 'origin', 'self', 'browser']) delete g[k]
  URL.revokeObjectURL = nativeRevoke
  g.queueMicrotask = nativeQueue
})

describe('worker hook installation', () => {
  it('leaves a page native, with nothing added, when the script is not registered', async () => {
    const { added } = await load(false)
    expect(added).toEqual([])
    expect(g.Worker).toBe(NativeWorker)
    expect(g.SharedWorker).toBe(NativeSharedWorker)
    expect(URL.revokeObjectURL).toBe(nativeRevoke)
    await settle()
    expect(posted).toEqual([])
  })

  it('patches the page when it is, once', async () => {
    const { hook } = await load(true)
    const patched = g.Worker
    expect(patched).not.toBe(NativeWorker)
    expect(g.SharedWorker).not.toBe(NativeSharedWorker)
    expect(URL.revokeObjectURL).not.toBe(nativeRevoke)
    hook()
    expect(g.Worker).toBe(patched)
  })

  it.each(['Worker', 'SharedWorker'])('passes a new %s through while nobody inspects the tab', async (name) => {
    await load(true)
    const urls = [make('/w.js', name).url]
    say({ source: 'moqtap-stand-down' })
    urls.push(make('/w.js', name).url)
    say({ source: 'moqtap-activate' })
    urls.push(make('/w.js', name).url)
    expect(urls.map((u) => u.startsWith('blob:'))).toEqual([true, false, true])
    expect(await report()).toMatchObject({ hooked: true, created: 3, passed: 1 })
  })
})

describe('content scripts that start in an open page', () => {
  it('tell a page with the hook to stand down, and leave the reports to its script', async () => {
    await load(true)
    await reloadExtension()
    toBridge({ type: 'stand-down' })
    const stood = posted.filter((m) => m.source === 'moqtap-stand-down')
    expect(stood).toHaveLength(1)
    say(stood[0]!)
    expect(make().url).toBe('/w.js')
    say({ source: 'moqtap-activate' })
    await settle()
    const reports = posted.filter((m) => m.payload?.type === 'workers')
    expect(reports.map((m) => m.payload)).toMatchObject([{ hooked: true, created: 1, passed: 1 }])
  })

  it('post nothing to a page without it', async () => {
    await load(false)
    await reloadExtension()
    toBridge({ type: 'stand-down' })
    await settle()
    expect(posted).toEqual([])
  })
})

describe.each(['Worker', 'SharedWorker'])('a patched %s', (name) => {
  describe.each(['inspected', 'standing down'])('%s', (state) => {
    beforeEach(async () => {
      await load(true)
      say({ source: state === 'inspected' ? 'moqtap-activate' : 'moqtap-stand-down' })
    })
    const Patched = () => g[name] as new (...args: unknown[]) => object

    it('refuses a call without new, and one without a URL', async () => {
      expect(() => (Patched() as unknown as (u: string) => void)('/w.js')).toThrow(TypeError)
      expect(() => new (Patched())()).toThrow('1 argument required')
      expect(await report()).toMatchObject(state === 'inspected' ? { created: 0 } : {})
    })

    it('keeps the methods and fields of a subclass', () => {
      class Sub extends Patched() {
        #n = 1
        size() {
          return this.#n
        }
        terminate() {
          return super.constructor === undefined ? 0 : 'mine'
        }
      }
      const w = new Sub('/w.js')
      expect([w.size(), w.terminate(), w instanceof Sub, w instanceof Patched()]).toEqual([1, 'mine', true, true])
    })

    it('has the native name and length, and is the constructor of its workers', () => {
      const Native = name === 'Worker' ? NativeWorker : NativeSharedWorker
      expect([Patched().name, Patched().length]).toEqual([Native.name, Native.length])
      expect(new (Patched())('/w.js').constructor).toBe(Patched())
    })
  })

  it('leaves a URL that does not resolve, and one of another origin, to the browser', async () => {
    await inspected()
    NativeWorker.refuse = (url) => {
      if (url === 'http://[') throw new DOMException('bad', 'SyntaxError')
      if (url.startsWith('https://other.example')) throw new DOMException('no', 'SecurityError')
    }
    expect(() => make('http://[', name)).toThrow(expect.objectContaining({ name: 'SyntaxError' }))
    expect(() => make('https://other.example/w.js', name)).toThrow(expect.objectContaining({ name: 'SecurityError' }))
    expect(await report()).toMatchObject({ created: 0, failed: 0 })
    expect(excluded()).toBe(false)
  })

  it('counts nothing when the browser refuses the page\'s own URL too', async () => {
    await inspected()
    NativeWorker.refuse = () => {
      throw new TypeError('invalid type')
    }
    expect(() => make('/w.js', name)).toThrow('invalid type')
    expect(await report()).toMatchObject({ created: 0, failed: 0 })
    expect(excluded()).toBe(false)
  })

  it('lists the site when the browser refuses only the wrapped worker', async () => {
    await inspected()
    NativeWorker.refuse = (url) => {
      if (url.startsWith('blob:')) throw new DOMException('policy', 'SecurityError')
    }
    expect(make('/w.js', name).url).toBe('/w.js')
    expect(await report()).toMatchObject({ created: 1, failed: 1, urls: [`${PAGE}/w.js`] })
    expect(excluded()).toBe(true)
  })

  it('leaves the workers of a listed site alone, which is no failure', async () => {
    await inspected()
    say({ source: 'moqtap-exclusions', excluded: true })
    expect(make('/w.js', name).url).toBe('/w.js')
    expect(await report()).toMatchObject({ created: 1, failed: 0, listed: 1 })
  })
})

describe('a worker that fails', () => {
  it('is not counted and does not list the site when it fails without the hook too', async () => {
    await inspected()
    make('/missing.js').emit('error', { message: 'NetworkError' })
    FakeWorker.made.at(-1)!.emit('error')
    expect(await report()).toMatchObject({ created: 1, failed: 0, urls: [] })
    expect(excluded()).toBe(false)
    expect(make('/good.js').url).toMatch(/^blob:/)
    expect(await report()).toMatchObject({ created: 2, failed: 0 })
  })

  it('is not held against the hook when its script ran and then threw', async () => {
    await inspected()
    const first = make('/throws.js')
    first.emit('message', { data: 'pre' })
    first.emit('error', { message: 'boom' })
    const second = FakeWorker.made.at(-1)!
    second.emit('message', { data: 'pre' })
    second.emit('error', { message: 'boom' })
    expect(excluded()).toBe(false)
  })

  it('stays counted when it throws before its first message, and does not list the site', async () => {
    await inspected()
    make('/throws.js').emit('error', { message: 'boom' })
    const second = FakeWorker.made.at(-1)!
    second.emit('error', { message: 'boom' })
    second.emit('message', { data: 'late' })
    expect(await report()).toMatchObject({ created: 1, failed: 1, urls: [`${PAGE}/throws.js`] })
    expect(excluded()).toBe(false)
  })

  it('is counted, and lists the site once it runs without the hook', async () => {
    await inspected()
    make('/w.js').emit('error', { message: 'blocked' })
    expect(await report()).toMatchObject({ failed: 1, urls: [`${PAGE}/w.js`] })
    expect(excluded()).toBe(false)
    FakeWorker.made.at(-1)!.emit('message', { data: 'hi' })
    expect(excluded()).toBe(true)
    FakeWorker.made.at(-1)!.emit('error', { message: 'later' })
    expect(await report()).toMatchObject({ failed: 1 })
  })

  it('stays counted when a subclass worker runs and errors later', async () => {
    await inspected()
    class Sub extends (g.Worker as new (url: string) => object) {}
    new Sub('/w.js')
    const w = FakeWorker.made.at(-1)!
    w.emit('message', { data: 'hi' })
    w.emit('error', { message: 'later' })
    expect(await report()).toMatchObject({ created: 1, failed: 1 })
    expect(excluded()).toBe(false)
  })

  const violation = { blockedURI: 'blob', effectiveDirective: 'worker-src', disposition: 'enforce' }

  it('lists the site when the policy blocks blob: workers', async () => {
    await inspected()
    fire('securitypolicyviolation', { ...violation, disposition: 'report' })
    expect(excluded()).toBe(false)
    fire('securitypolicyviolation', violation)
    expect(excluded()).toBe(true)
    expect(make('/w.js').url).toBe('/w.js')
    expect(await report()).toMatchObject({ created: 1, failed: 1, listed: 0 })
  })

  it('is counted for a SharedWorker only when a policy is why', async () => {
    await inspected()
    make('/missing.js', 'SharedWorker').emit('error')
    expect(await report()).toMatchObject({ created: 1, failed: 0 })
    expect(excluded()).toBe(false)
    const refused = make('/w.js', 'SharedWorker') as NativeSharedWorker
    refused.port.emit('message', { data: { source: 'moqtap-script-refused' } })
    refused.emit('error')
    expect(await report()).toMatchObject({ created: 2, failed: 1, urls: [`${PAGE}/w.js`] })
    expect(excluded()).toBe(true)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FakeWorker } from './fake-worker'

vi.hoisted(() => {
  const g = globalThis as unknown as Record<string, unknown>
  g.defineContentScript = (c: unknown) => c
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
let posted: { source?: string; payload?: { type: string } }[] = []

const fire = (type: string, e: object) => {
  for (const fn of [...(listeners[type] ?? [])]) fn({ type, isTrusted: true, ...e })
}
const say = (data: object) => fire('message', { source: g.window, data })

/** A new document: the page script runs. */
async function load() {
  vi.resetModules()
  const content = (await import('../content')).default as unknown as { main: () => void }
  content.main()
}
const make = (url: unknown = '/w.js', name = 'Worker') => {
  new (g[name] as new (url: unknown) => unknown)(url)
  return FakeWorker.made.findLast((w) => w.url !== 'port')!
}
const excluded = () => posted.some((m) => m.payload?.type === 'worker:csp-recovered')
const inspected = async () => {
  await load()
  say({ source: 'moqtap-activate' })
}

beforeEach(() => {
  listeners = {}
  posted = []
  FakeWorker.made = []
  NativeWorker.refuse = () => {}
  g.window = {
    addEventListener: (type: string, fn: (e: unknown) => void) => void (listeners[type] ??= []).push(fn),
    postMessage: (m: { source?: string }) => posted.push(m),
  }
  g.location = new URL(`${PAGE}/`)
  g.origin = PAGE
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
  for (const k of ['window', 'location', 'document', 'Worker', 'SharedWorker', 'WebTransport', 'origin', 'self']) delete g[k]
  URL.revokeObjectURL = nativeRevoke
  g.queueMicrotask = nativeQueue
})

describe.each(['Worker', 'SharedWorker'])('a patched %s', (name) => {
  beforeEach(inspected)
  const Patched = () => g[name] as new (...args: unknown[]) => object

  it('refuses a call without new, and one without a URL', () => {
    expect(() => (Patched() as unknown as (u: string) => void)('/w.js')).toThrow(TypeError)
    expect(() => new (Patched())()).toThrow('1 argument required')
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

  it('leaves a URL that does not resolve, and one of another origin, to the browser', () => {
    NativeWorker.refuse = (url) => {
      if (url === 'http://[') throw new DOMException('bad', 'SyntaxError')
      if (url.startsWith('https://other.example')) throw new DOMException('no', 'SecurityError')
    }
    expect(() => make('http://[', name)).toThrow(expect.objectContaining({ name: 'SyntaxError' }))
    expect(() => make('https://other.example/w.js', name)).toThrow(expect.objectContaining({ name: 'SecurityError' }))
    expect(excluded()).toBe(false)
  })

  it('does not list the site when the browser refuses the page\'s own URL too', () => {
    NativeWorker.refuse = () => {
      throw new TypeError('invalid type')
    }
    expect(() => make('/w.js', name)).toThrow('invalid type')
    expect(excluded()).toBe(false)
  })

  it('lists the site when the browser refuses only the wrapped worker', () => {
    NativeWorker.refuse = (url) => {
      if (url.startsWith('blob:')) throw new DOMException('policy', 'SecurityError')
    }
    expect(make('/w.js', name).url).toBe('/w.js')
    expect(excluded()).toBe(true)
  })

  it('leaves the workers of a listed site alone', () => {
    say({ source: 'moqtap-exclusions', excluded: true })
    expect(make('/w.js', name).url).toBe('/w.js')
  })
})

describe('a worker that fails', () => {
  it('does not list the site when it fails without the hook too', async () => {
    await inspected()
    make('/missing.js').emit('error', { message: 'NetworkError' })
    FakeWorker.made.at(-1)!.emit('error')
    expect(excluded()).toBe(false)
    expect(make('/good.js').url).toMatch(/^blob:/)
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

  it('does not list the site when it throws before its first message', async () => {
    await inspected()
    make('/throws.js').emit('error', { message: 'boom' })
    const second = FakeWorker.made.at(-1)!
    second.emit('error', { message: 'boom' })
    second.emit('message', { data: 'late' })
    expect(excluded()).toBe(false)
  })

  it('lists the site once it runs without the hook', async () => {
    await inspected()
    make('/w.js').emit('error', { message: 'blocked' })
    expect(excluded()).toBe(false)
    FakeWorker.made.at(-1)!.emit('message', { data: 'hi' })
    expect(excluded()).toBe(true)
  })

  const violation = { blockedURI: 'blob', effectiveDirective: 'worker-src', disposition: 'enforce' }

  it('lists the site when the policy blocks blob: workers', async () => {
    await inspected()
    fire('securitypolicyviolation', { ...violation, disposition: 'report' })
    expect(excluded()).toBe(false)
    fire('securitypolicyviolation', violation)
    expect(excluded()).toBe(true)
    expect(make('/w.js').url).toBe('/w.js')
  })

  it('lists the site for a SharedWorker only when a policy is why', async () => {
    await inspected()
    make('/missing.js', 'SharedWorker').emit('error')
    expect(excluded()).toBe(false)
    const refused = make('/w.js', 'SharedWorker') as NativeSharedWorker
    refused.port.emit('message', { data: { source: 'moqtap-script-refused' } })
    refused.emit('error')
    expect(excluded()).toBe(true)
  })
})

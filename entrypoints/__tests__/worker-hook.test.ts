/**
 * The injected worker hook has to reach the page from both kinds of worker.
 *
 * A dedicated Worker talks to its creator through `self.postMessage`. A
 * SharedWorker cannot: `SharedWorkerGlobalScope` has no `postMessage` at all,
 * and its connections are the ports delivered by the `connect` event. The hook
 * called `self.postMessage` unconditionally, so inside a SharedWorker every
 * intercepted event threw a TypeError that `__moqtapSend`'s catch swallowed --
 * it only warns for `DataCloneError` -- and SharedWorker capture produced
 * nothing, silently, with the main thread already listening on `worker.port`
 * for messages that were never sent.
 *
 * These run the real hook source in a fake global scope, so a regression shows
 * up as a message that does not arrive rather than as an absent export.
 *
 * It sits in `__tests__/` rather than beside `content.ts` because every
 * top-level file in `entrypoints/` is an entrypoint to wxt: it globs
 * `*.[jt]s?(x)` there and imports each match to read its options, so a test
 * file in that position is imported by `wxt build`, pulls in vitest outside a
 * vitest run, and fails the build. Nested directories are not globbed.
 */

import { runInNewContext } from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  // `content.ts` calls wxt's auto-imported `defineContentScript` at module
  // scope; vitest does not run wxt's plugin, so stand one in before import.
  ;(globalThis as unknown as Record<string, unknown>).defineContentScript = (c: unknown) => c
})

import { buildWorkerHookSource } from '../content'

// The fake scopes are deliberately loose: the hook is JavaScript in a string
// and is handed whatever global the worker happens to have.
// biome-ignore lint/suspicious/noExplicitAny: see above
type AnyScope = any

function evaluateHook(scope: AnyScope, sharedCtor: unknown): void {
  const src = buildWorkerHookSource()
  new Function('self', 'SharedWorkerGlobalScope', src)(scope, sharedCtor)
}

function fakeDedicated(): AnyScope {
  const scope: AnyScope = {
    postMessage: vi.fn(),
    addEventListener: vi.fn(),
  }
  return scope
}

function fakeShared(): { scope: AnyScope; ctor: unknown; connect: (port: unknown) => void } {
  class SharedWorkerGlobalScope {}
  const listeners: Record<string, ((e: unknown) => void)[]> = {}
  const scope = new SharedWorkerGlobalScope() as AnyScope
  // Deliberately no postMessage — that is the whole point.
  scope.addEventListener = (type: string, fn: (e: unknown) => void) => {
    ;(listeners[type] ??= []).push(fn)
  }
  const connect = (port: unknown) => {
    for (const fn of listeners.connect ?? []) fn({ ports: [port] })
  }
  return { scope, ctor: SharedWorkerGlobalScope, connect }
}

const fakePort = () => ({ postMessage: vi.fn() })

/** A transport whose streams each carry two chunks. */
class StreamingWebTransport {
  static readable = () =>
    new ReadableStream({
      start(c) {
        c.enqueue(new Uint8Array([1]))
        c.enqueue(new Uint8Array([2]))
      },
    })
  static pair = () => ({ readable: StreamingWebTransport.readable(), writable: new WritableStream() })
  static of = (stream: unknown) => new ReadableStream({ start: (c) => c.enqueue(stream) })
  ready = Promise.resolve()
  closed = new Promise(() => {})
  incomingBidirectionalStreams = StreamingWebTransport.of(StreamingWebTransport.pair())
  incomingUnidirectionalStreams = StreamingWebTransport.of(StreamingWebTransport.readable())
  createBidirectionalStream = async () => StreamingWebTransport.pair()
  createUnidirectionalStream = async () => new WritableStream()
}

// biome-ignore lint/suspicious/noExplicitAny: the page's untyped transport
async function useEveryStream(wt: any): Promise<void> {
  const write = async (w: WritableStream) => {
    const writer = w.getWriter()
    await writer.write(new Uint8Array([1]))
    await writer.write(new Uint8Array([2]))
  }
  const read = async (r: ReadableStream) => {
    const reader = r.getReader()
    await reader.read()
    await reader.read()
  }
  const own = await wt.createBidirectionalStream()
  await write(own.writable)
  await read(own.readable)
  await write(await wt.createUnidirectionalStream())
  const theirs = (await wt.incomingBidirectionalStreams.getReader().read()).value
  await read(theirs.readable)
  await write(theirs.writable)
  await read((await wt.incomingUnidirectionalStreams.getReader().read()).value)
  // The request is piped past the hook, so only its response is seen.
  const piped = await wt.createBidirectionalStream()
  void StreamingWebTransport.readable().pipeTo(piped.writable)
  await read(piped.readable)
}

/** Stream, side and whether the chunk opens its stream, in order. */
const OPENINGS = [
  [0, 'tx', true], [0, 'tx', false], [0, 'rx', false], [0, 'rx', false],
  [1, 'tx', true], [1, 'tx', false],
  [2, 'rx', true], [2, 'rx', false], [2, 'tx', false], [2, 'tx', false],
  [3, 'rx', true], [3, 'rx', false],
  [4, 'rx', false], [4, 'rx', false],
]

describe('the chunk that opens a stream', () => {
  it('is marked as on the main thread', async () => {
    const scope = fakeDedicated()
    scope.WebTransport = StreamingWebTransport
    scope.location = { href: 'https://page.example/w.js' }
    evaluateHook(scope, undefined)
    await useEveryStream(new scope.WebTransport('https://relay.example'))
    const seen = scope.postMessage.mock.calls
      .map(([m]: AnyScope[]) => m.payload)
      .filter((p: AnyScope) => p?.type === 'stream:data')
      .map((p: AnyScope) => [p.streamId, p.direction, p.opens])
    expect(seen).toEqual(OPENINGS)
  })

  it('is captured and marked once, whatever kind of buffer it is written as', async () => {
    const bytes = (n: number) => new Uint8Array([n, n, n, n])
    const chunks: [string, unknown][] = [
      ['ArrayBuffer', bytes(1).buffer],
      ['DataView', new DataView(bytes(1).buffer, 1, 2)],
      ['Uint16Array', new Uint16Array(bytes(1).buffer)],
      ['another realm', runInNewContext('new Uint8Array([1, 1]).buffer')],
      ['empty first', new Uint8Array()],
    ]
    for (const [name, chunk] of chunks) {
      const scope = fakeDedicated()
      scope.WebTransport = class extends StreamingWebTransport {
        datagrams = { writable: new WritableStream() }
      }
      scope.location = { href: 'https://page.example/w.js' }
      evaluateHook(scope, undefined)
      const wt = new scope.WebTransport('https://relay.example')
      const writer = (await wt.createUnidirectionalStream()).getWriter()
      await writer.write(chunk)
      await writer.write(bytes(2))
      await writer.write(bytes(3))
      await wt.datagrams.writable.getWriter().write(chunk)
      const seen = scope.postMessage.mock.calls
        .map(([m]: AnyScope[]) => m.payload)
        .filter((p: AnyScope) => p?.data)
        .map((p: AnyScope) => [p.type, [...new Uint8Array(p.data)], p.opens])
      const empty = name === 'empty first'
      const first = Array(name === 'ArrayBuffer' || name === 'Uint16Array' ? 4 : 2).fill(1)
      expect(seen, name).toEqual([
        ['stream:data', empty ? [] : first, true],
        ['stream:data', [2, 2, 2, 2], empty],
        ['stream:data', [3, 3, 3, 3], false],
        ['datagram:data', empty ? [] : first, undefined],
      ])
    }
  })
})

/** A stream of bytes, as a WebTransport receive stream is. */
const byteStream = (chunks: number[][], end = true) =>
  new ReadableStream({
    type: 'bytes',
    start(c) {
      for (const chunk of chunks) c.enqueue(new Uint8Array(chunk))
      if (end) c.close()
    },
    pull: (c) => c.byobRequest && end && c.byobRequest.respond(0),
  } as UnderlyingByteSource)

/** What a page reading with its own buffers gets, and what a mode it got wrong does. */
// biome-ignore lint/suspicious/noExplicitAny: the page's untyped transport
async function readByob(wt: any): Promise<unknown[]> {
  const { readable } = await wt.createBidirectionalStream()
  const got: unknown[] = []
  const attempt = async (f: () => unknown) => {
    try {
      return await f()
    } catch (e) {
      return (e as Error).name
    }
  }
  for (const mode of ['x', null]) got.push(await attempt(() => readable.getReader({ mode })))
  got.push(await attempt(() => wt.incomingUnidirectionalStreams.getReader({ mode: 'byob' })))
  const reader = readable.getReader({ mode: 'byob' })
  got.push(reader instanceof ReadableStreamBYOBReader)
  got.push(await attempt(() => reader.read(new Uint8Array(0))))
  let buffer = new ArrayBuffer(4)
  for (let i = 0; i < 2; i++) {
    const { value } = await reader.read(new Uint8Array(buffer, 0, 2))
    got.push([...value])
    buffer = value.buffer
  }
  const view = await reader.read(new DataView(buffer))
  got.push([view.value instanceof DataView, view.value.byteLength, view.done])
  const end = await reader.read(new Uint8Array(4))
  got.push([end.done, end.value.byteLength])
  const datagram = await wt.datagrams.readable.getReader({ mode: 'byob' }).read(new Uint8Array(8))
  got.push([[...datagram.value], datagram.value.buffer.byteLength])
  return got
}

const READ_BYOB = [
  'TypeError', 'TypeError', 'TypeError', true, 'TypeError',
  [1, 2], [3, 4], [true, 1, false], [true, 0],
  [[9, 8], 8],
]

class ByteWebTransport extends StreamingWebTransport {
  datagrams = { readable: byteStream([[9, 8]], false), writable: new WritableStream() }
  createBidirectionalStream = async () => ({ readable: byteStream([[1, 2, 3, 4, 5]]), writable: new WritableStream() })
}

describe('a worker that reads with its own buffers', () => {
  const install = (WebTransport: unknown) => {
    const scope = fakeDedicated()
    scope.WebTransport = WebTransport
    scope.location = { href: 'https://page.example/w.js' }
    evaluateHook(scope, undefined)
    const seen = () =>
      scope.postMessage.mock.calls
        .map(([m]: AnyScope[]) => m.payload)
        .filter((p: AnyScope) => /^(stream|datagram):/.test(p?.type))
        .map((p: AnyScope) => [p.type, ...new Uint8Array(p.data ?? [])])
    return { wt: new scope.WebTransport('https://relay.example'), seen }
  }

  it('gets what the browser gives, and its bytes are captured', async () => {
    const { wt, seen } = install(ByteWebTransport)
    expect(await readByob(wt)).toEqual(READ_BYOB)
    expect(seen()).toEqual([
      ['stream:data', 1, 2],
      ['stream:data', 3, 4],
      ['stream:data', 5],
      ['stream:closed'],
      ['datagram:data', 9, 8],
    ])
  })

  it('has the bytes of a read that the end of the stream cut short captured', async () => {
    const { wt, seen } = install(
      class extends StreamingWebTransport {
        createBidirectionalStream = async () => ({
          readable: { getReader: () => ({ read: async () => ({ done: true, value: new Uint8Array([7]) }) }) } as never,
          writable: new WritableStream(),
        })
      },
    )
    const { readable } = await wt.createBidirectionalStream()
    await readable.getReader().read()
    expect(seen()).toEqual([['stream:data', 7], ['stream:closed']])
  })

  it('does not report a read it gave up as a failed stream', async () => {
    const { wt, seen } = install(StreamingWebTransport)
    const { readable } = await wt.createBidirectionalStream()
    const reader = readable.getReader()
    await reader.read()
    await reader.read()
    const pending = reader.read()
    reader.releaseLock()
    await expect(pending).rejects.toThrow(TypeError)
    expect(seen()).toEqual([['stream:data', 1], ['stream:data', 2]])
  })

  it('reports a stream that fails', async () => {
    const { wt, seen } = install(
      class extends StreamingWebTransport {
        createBidirectionalStream = async () => ({
          readable: new ReadableStream({ start: (c) => c.error(new TypeError('reset')) }),
          writable: new WritableStream(),
        })
      },
    )
    const { readable } = await wt.createBidirectionalStream()
    await expect(readable.getReader().read()).rejects.toThrow('reset')
    expect(seen()).toEqual([['stream:error']])
  })
})

describe('a dedicated worker still posts through self', () => {
  it('posts natively after the worker replaces or removes self.postMessage', () => {
    const scope = fakeDedicated()
    const native = scope.postMessage
    evaluateHook(scope, undefined)
    scope.postMessage = undefined
    scope.__moqtapPost({ source: 'moqtap-hook-ready' })
    expect(native).toHaveBeenCalledWith({ source: 'moqtap-hook-ready' }, [])
  })

  it('routes messages to self.postMessage', () => {
    const scope = fakeDedicated()
    evaluateHook(scope, undefined)
    scope.__moqtapPost({ hello: 'world' })
    expect(scope.postMessage).toHaveBeenCalledTimes(1)
    expect(scope.postMessage.mock.calls[0]?.[0]).toEqual({ hello: 'world' })
  })
})

describe('a shared worker posts through its connected port', () => {
  it('evaluates without throwing in a scope that has no postMessage', () => {
    const { scope, ctor } = fakeShared()
    expect(scope.postMessage).toBeUndefined()
    expect(() => evaluateHook(scope, ctor)).not.toThrow()
    // A shared worker scope has no self.postMessage, so this export is the
    // only thing that can reach a connected port.
    expect(scope.__moqtapPost).toBeTypeOf('function')
  })

  it('delivers a message posted after a connection', () => {
    const { scope, ctor, connect } = fakeShared()
    evaluateHook(scope, ctor)
    const port = fakePort()
    connect(port)
    scope.__moqtapPost({ source: 'moqtap-worker', payload: { type: 'x' } })
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    expect(port.postMessage.mock.calls[0]?.[0]).toEqual({
      source: 'moqtap-worker',
      payload: { type: 'x' },
    })
  })

  it('holds a message posted before any connection, then delivers it', () => {
    const { scope, ctor, connect } = fakeShared()
    evaluateHook(scope, ctor)
    // The heartbeat is posted at script evaluation, before any page can be
    // attached; dropping it makes a working hook look like a failed one.
    scope.__moqtapPost({ source: 'moqtap-hook-ready' })
    const port = fakePort()
    expect(port.postMessage).not.toHaveBeenCalled()
    connect(port)
    expect(port.postMessage).toHaveBeenCalledTimes(1)
    expect(port.postMessage.mock.calls[0]?.[0]).toEqual({ source: 'moqtap-hook-ready' })
  })

  it('does not transfer when more than one page is connected', () => {
    const { scope, ctor, connect } = fakeShared()
    evaluateHook(scope, ctor)
    const a = fakePort()
    const b = fakePort()
    connect(a)
    connect(b)
    const buf = new ArrayBuffer(8)
    scope.__moqtapPost({ data: buf }, [buf])
    // Both get it, and neither call carries a transfer list: transferring to
    // the first would detach the buffer and the second post would throw.
    expect(a.postMessage).toHaveBeenCalledTimes(1)
    expect(b.postMessage).toHaveBeenCalledTimes(1)
    expect(a.postMessage.mock.calls[0]).toHaveLength(1)
    expect(b.postMessage.mock.calls[0]).toHaveLength(1)
  })

  it('delivers a real intercepted session, not just the shim', () => {
    // The strongest form of the test: drive the actual interception path
    // rather than the transport helper. `__moqtapSend` is what every hooked
    // event goes through, and it is inside the IIFE where a test cannot reach
    // it -- so reach it the way the page does, by constructing a WebTransport.
    const { scope, ctor, connect } = fakeShared()
    class FakeWT {
      constructor(public url: string) {}
    }
    scope.WebTransport = FakeWT
    evaluateHook(scope, ctor)
    const port = fakePort()
    connect(port)

    new scope.WebTransport('https://relay.example/moq')

    const opened = port.postMessage.mock.calls
      .map((c) => c[0])
      .find((m: AnyScope) => m?.payload?.type === 'session:opened')
    expect(opened).toBeDefined()
    expect(opened.source).toBe('moqtap-worker')
    expect(opened.payload.url).toBe('https://relay.example/moq')
  })

  it('replays the backlog only to the first connection', () => {
    const { scope, ctor, connect } = fakeShared()
    evaluateHook(scope, ctor)
    scope.__moqtapPost({ n: 1 })
    const first = fakePort()
    const second = fakePort()
    connect(first)
    connect(second)
    expect(first.postMessage).toHaveBeenCalledTimes(1)
    // A page that connects later did not miss anything it was entitled to;
    // replaying to it would duplicate the event in the panel.
    expect(second.postMessage).not.toHaveBeenCalled()
  })
})

describe('the worker hook routes through the moqtap CLI while the tab has a profile', () => {
  const CERT = 'CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk'
  const TOKEN = 'BwcHBwcHBwcHBwcHBwcHBw'
  const ROUTE = { port: 50001, token: TOKEN, certHash: CERT }

  function routedWorker(init: unknown, permissions?: unknown) {
    const scope = fakeDedicated()
    const listeners: ((e: unknown) => void)[] = []
    const violations: ((e: unknown) => void)[] = []
    scope.addEventListener = (type: string, fn: (e: unknown) => void) => {
      if (type === 'message') listeners.push(fn)
      if (type === 'securitypolicyviolation') violations.push(fn)
    }
    scope.location = { href: 'https://player.example/worker.js' }
    scope.navigator = { permissions }
    scope.__moqtapImpairInit = init
    const built: { url: string; options: AnyScope }[] = []
    let ready: Promise<void> = Promise.resolve()
    let throwing: unknown = null
    class WebTransport {
      static supportsReliableOnly = true
      readonly built: { url: string; options: AnyScope }
      constructor(url: string, options: AnyScope) {
        if (throwing !== null) {
          const err = throwing
          throwing = null
          throw err
        }
        this.built = { url, options }
        built.push(this.built)
      }
      get ready() {
        return ready
      }
      get closed() {
        return new Promise(() => {})
      }
    }
    scope.WebTransport = WebTransport
    evaluateHook(scope, undefined)
    const sent = () => scope.postMessage.mock.calls.map((c: AnyScope) => c[0]?.payload).filter(Boolean)
    const deliver = (data: unknown) => {
      const ev = { data, stopImmediatePropagation: vi.fn() }
      for (const fn of listeners) fn(ev)
      return ev
    }
    const failNext = () => {
      ready = Promise.reject(new Error('refused'))
      ready.catch(() => {})
    }
    const hangNext = () => {
      ready = new Promise(() => {})
    }
    const throwNext = (err: unknown) => {
      throwing = err
    }
    const violate = (e: unknown) => {
      for (const fn of violations) fn(e)
    }
    return { scope, built, sent, deliver, failNext, hangNext, throwNext, violate, WebTransport }
  }

  const state = (any: boolean, answer: unknown) => ({ source: 'moqtap-impair-worker', any, answer })
  const on = state(true, { on: true, route: ROUTE })
  const off = state(false, { on: false, route: null })
  const CLI_PATH = /^https:\/\/127\.0\.0\.1:50001\/moqtap\/u\/BwcHBwcHBwcHBwcHBwcHBw\/[A-Za-z0-9_-]{22}\/[A-Za-z0-9_-]+$/

  it('connects directly with no profile', () => {
    const w = routedWorker(off)
    new w.scope.WebTransport('https://relay.example/moq')
    expect(w.built[0]?.url).toBe('https://relay.example/moq')
    expect(w.sent().some((m: AnyScope) => m.type === 'impair:failed')).toBe(false)
  })

  it('connects directly at once before the page knows, while no tab has a profile', () => {
    const w = routedWorker(state(false, null))
    new w.scope.WebTransport('https://relay.example/moq')
    expect(w.built[0]?.url).toBe('https://relay.example/moq')
  })

  it('opens every session at the tab port, each with its own session id, protocols kept', () => {
    const w = routedWorker(on)
    new w.scope.WebTransport('https://relay.example/moq?x=1', { protocols: ['moqt-16'] })
    new w.scope.WebTransport('https://relay.example/moq?x=2')
    expect(w.built.map((b) => b.url)).toEqual([expect.stringMatching(CLI_PATH), expect.stringMatching(CLI_PATH)])
    expect(w.built[0]!.url.split('/')[6]).not.toBe(w.built[1]!.url.split('/')[6])
    expect(w.built[0]?.options.protocols).toEqual(['moqt-16'])
    expect(w.built[0]?.options.serverCertificateHashes[0].algorithm).toBe('sha-256')
    const opened = w.sent().filter((m: AnyScope) => m.type === 'session:opened')
    expect(opened.map((m: AnyScope) => [m.url, m.cli, m.cliSession])).toEqual([
      ['https://relay.example/moq?x=1', true, w.built[0]!.url.split('/')[6]],
      ['https://relay.example/moq?x=2', true, w.built[1]!.url.split('/')[6]],
    ])
  })

  it('waits while some tab has a profile, then connects where the page says', async () => {
    const w = routedWorker(state(true, null))
    const wt = new w.scope.WebTransport('https://relay.example/moq', { protocols: ['moqt-16'] })
    expect(wt instanceof w.WebTransport).toBe(true)
    expect(w.built).toEqual([])
    const ev = w.deliver(on)
    expect(ev.stopImmediatePropagation).toHaveBeenCalled()
    expect(w.built.map((b) => b.url)).toEqual([expect.stringMatching(CLI_PATH)])
    expect(w.built[0]?.options.protocols).toEqual(['moqt-16'])
    await wt.ready
  })

  it('connects a waiting session directly when the page says the tab has no profile', () => {
    const w = routedWorker(state(true, null))
    new w.scope.WebTransport('https://relay.example/moq')
    w.deliver(state(true, { on: false, route: null }))
    expect(w.built.map((b) => b.url)).toEqual(['https://relay.example/moq'])
  })

  it('fails a waiting session when the answer never came', async () => {
    const w = routedWorker(state(true, null))
    const wt = new w.scope.WebTransport('https://relay.example/moq')
    w.deliver(state(true, 'unanswered'))
    expect(w.built).toEqual([])
    expect(await wt.ready.catch((e: DOMException) => e.name)).toBe('NetworkError')
    expect(w.sent()).toContainEqual({ type: 'impair:failed', failure: 'no-answer', url: 'https://relay.example/moq' })
  })

  it('refuses at once while the tab has a profile but no CLI port', () => {
    const w = routedWorker(state(true, { on: true, route: null }))
    expect(() => new w.scope.WebTransport('https://relay.example/moq')).toThrow('moqtap impairment')
    expect(w.sent()).toContainEqual({ type: 'impair:failed', failure: 'no-cli', url: 'https://relay.example/moq' })
  })

  it('throws a SyntaxError for a URL the browser refuses, even while waiting', () => {
    const w = routedWorker(state(true, null))
    expect(() => new w.scope.WebTransport('http://relay.example/moq')).toThrow(
      expect.objectContaining({ name: 'SyntaxError' }),
    )
  })

  it('throws what the browser throws for the options, even while waiting', () => {
    const w = routedWorker(state(true, null))
    expect(() => new w.scope.WebTransport('https://relay.example/moq', { protocols: 'moqt-16' })).toThrow(TypeError)
    w.deliver(state(true, { on: false, route: null }))
    expect(w.built).toEqual([])
  })

  it('names a CSP block when the constructor throws', () => {
    const w = routedWorker(on)
    w.throwNext(new DOMException('Refused to connect', 'SecurityError'))
    expect(() => new w.scope.WebTransport('https://relay.example/a')).toThrow('Refused to connect')
    expect(w.sent()).toContainEqual({ type: 'impair:failed', failure: 'blocked-by-page', url: 'https://relay.example/a' })
    const closed = w.sent().find((m: AnyScope) => m.type === 'session:closed')
    expect(closed.reason).toBe('Refused to connect')
  })

  it('names a CSP block from the violation event, before or after the rejection', async () => {
    const w = routedWorker(on)
    const failures = () => w.sent().flatMap((m: AnyScope) => (m.type === 'impair:failed' ? [m.failure] : []))
    w.failNext()
    new w.scope.WebTransport('https://relay.example/moq')
    const event = { disposition: 'enforce', effectiveDirective: 'connect-src', blockedURI: w.built[0]!.url }
    w.violate({ ...event, disposition: 'report' })
    await new Promise((r) => setTimeout(r, 0))
    expect(failures()).toEqual(['cli-session'])
    w.violate(event)
    expect(w.sent()).toContainEqual({ type: 'impair:failed', failure: 'blocked-by-page', url: 'https://relay.example/moq' })
    new w.scope.WebTransport('https://relay.example/moq')
    await new Promise((r) => setTimeout(r, 0))
    expect(failures()).toEqual(['cli-session', 'blocked-by-page', 'blocked-by-page'])
  })

  it('says when a session went through the CLI', async () => {
    const w = routedWorker(on)
    new w.scope.WebTransport('https://relay.example/moq')
    await new Promise((r) => setTimeout(r, 0))
    expect(w.sent()).toContainEqual({ type: 'impair:opened', url: 'https://relay.example/moq' })
  })

  it('keeps the constructor statics', () => {
    const w = routedWorker(off)
    expect(w.scope.WebTransport.supportsReliableOnly).toBe(true)
  })

  it('leaves the page its own messages', () => {
    const w = routedWorker(undefined)
    expect(w.deliver({ hello: 1 }).stopImmediatePropagation).not.toHaveBeenCalled()
  })

  it('says while a session waits for the local network prompt, and that it ended', async () => {
    let change = () => {}
    const status = { state: 'prompt', addEventListener: (_: string, fn: () => void) => void (change = fn) }
    const w = routedWorker(on, { query: async () => status })
    w.hangNext()
    new w.scope.WebTransport('https://relay.example/moq')
    await new Promise((r) => setTimeout(r, 0))
    const asking = () => w.sent().flatMap((m: AnyScope) => (m.type === 'impair:asking' ? [m.on] : []))
    expect(asking()).toEqual([true])
    status.state = 'granted'
    change()
    expect(asking()).toEqual([true, false])
  })

  it('says when the local network permission refused the connection', async () => {
    const permissions = {
      query: async ({ name }: { name: string }) => ({ state: name === 'loopback-network' ? 'denied' : 'granted' }),
    }
    const w = routedWorker(on, permissions)
    w.failNext()
    new w.scope.WebTransport('https://relay.example/moq')
    await new Promise((r) => setTimeout(r, 0))
    expect(w.sent()).toContainEqual({ type: 'impair:failed', failure: 'local-network', url: 'https://relay.example/moq', startedAt: expect.any(Number) })
  })
})

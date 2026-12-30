import { describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  ;(globalThis as unknown as Record<string, unknown>).defineContentScript = (c: unknown) => c
})

import * as content from '../content'

type Any = any

/** Fakes that record what the native API would be given. */
function scope(base = 'https://page.example/dir/w.js') {
  const calls: unknown[][] = []
  const rec = (n: string) => (...a: unknown[]) => void calls.push([n, ...a])
  const ctor = (n: string) => {
    const C = { [n]: class { static OPEN = 1; constructor(...a: unknown[]) { calls.push([n, ...a]) } } }[n]!
    return C
  }
  const methods = (n: string, names: string[]) => {
    const C: Any = class {}
    for (const m of names) C.prototype[m] = rec(`${n}.${m}`)
    return C
  }
  const self: Any = {
    fetch: rec('fetch'),
    importScripts: rec('importScripts'),
    XMLHttpRequest: methods('XHR', ['open']),
    Cache: methods('Cache', ['add', 'match', 'put', 'delete', 'matchAll', 'keys', 'addAll']),
    CacheStorage: methods('CacheStorage', ['match']),
    Response: { redirect: rec('redirect') },
    Request: ctor('Request'),
    WebSocket: ctor('WebSocket'),
    Worker: ctor('Worker'),
    EventSource: ctor('EventSource'),
  }
  const native = { ...self }
  new Function('self', content.buildUrlShim(base))(self)
  return { self, native, calls }
}
const at = (p: string) => `https://page.example/dir/${p}`

describe('buildUrlShim', () => {
  it('resolves relative URLs against the original script', () => {
    const { self, calls } = scope()
    self.fetch('a')
    self.fetch('/a', { method: 'POST' })
    self.importScripts('a', '../b')
    new self.XMLHttpRequest().open('GET', 'a', true)
    new self.Cache().put('a', 1)
    new self.Cache().addAll(new Set(['a', 'b']))
    new self.CacheStorage().match('a')
    self.Response.redirect('a', 301)
    for (const n of ['Request', 'WebSocket', 'Worker', 'EventSource']) new self[n]('a')
    expect(calls).toEqual([
      ['fetch', at('a')],
      ['fetch', 'https://page.example/a', { method: 'POST' }],
      ['importScripts', at('a'), 'https://page.example/b'],
      ['XHR.open', 'GET', at('a'), true],
      ['Cache.put', at('a'), 1],
      ['Cache.addAll', [at('a'), at('b')]],
      ['CacheStorage.match', at('a')],
      ['redirect', at('a'), 301],
      ['Request', at('a')],
      ['WebSocket', at('a')],
      ['Worker', at('a')],
      ['EventSource', at('a')],
    ])
  })

  it('passes everything else through as given', () => {
    const { self, calls } = scope()
    const request = new self.Request('https://other.example/x')
    const url = new URL('https://other.example/y')
    const symbol = Symbol('s')
    calls.length = 0
    const args = [[], [request], [url], ['blob:https://page.example/1'], ['data:,x'], ['http://'], [symbol]]
    for (const a of args) self.fetch(...a)
    new self.Cache().keys()
    new self.Cache().keys(undefined)
    new self.Cache().addAll(5)
    expect(calls).toEqual([...args.map((a) => ['fetch', ...a]), ['Cache.keys'], ['Cache.keys', undefined], ['Cache.addAll', 5]])
    expect(calls[2]![1]).toBe(url)
  })

  it('leaves URLs alone when the script itself is a blob or data URL', () => {
    for (const base of ['blob:https://page.example/1', 'data:text/javascript,1']) {
      const { self, calls } = scope(base)
      self.fetch('a')
      expect(calls).toEqual([['fetch', 'a']])
    }
  })

  it('keeps constructors as they were', () => {
    const { self, native } = scope()
    const ws = new self.WebSocket('a')
    class Sub extends self.WebSocket {}
    expect(ws).toBeInstanceOf(self.WebSocket)
    expect(ws.constructor).toBe(self.WebSocket)
    expect(new Sub('a')).toBeInstanceOf(Sub)
    expect(self.WebSocket.prototype).toBe(native.WebSocket.prototype)
    expect([self.WebSocket.name, self.WebSocket.length, self.WebSocket.OPEN]).toEqual(['WebSocket', 0, 1])
    expect(() => self.WebSocket('a')).toThrow(TypeError)
    expect('SharedWorker' in self).toBe(false)
  })
})

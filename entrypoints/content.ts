/**
 * Content script — runs in MAIN world at document_start.
 *
 * Patches WebTransport immediately (before any page JS runs) to intercept the
 * page's connections, and provides the installer that patches Worker and
 * SharedWorker for those inside workers. The background has it called
 * (entrypoints/worker-hook.ts) while a panel is open or a tab has an
 * impairment profile. Intercepted events are buffered until a DevTools panel
 * activates this tab, at which point the buffer is flushed and live
 * forwarding begins.
 *
 * Worker wrapping uses blob URLs with importScripts/import to inject the
 * WebTransport hook before the worker's own code runs. A Proxy-based
 * recovery system handles CSP failures transparently: if the blob worker
 * fails (sync or async), the Proxy terminates it and creates the original
 * uninstrumented worker, replaying any buffered operations. When that one runs,
 * the origin is added to the extension's exclusion list, so later loads skip
 * wrapping once the bridge's verdict arrives.
 */

import { CaptureBuffer } from '@/src/intercept/capture-buffer'
import { PageExclusion } from '@/src/intercept/page-exclusion'
import { classifyConnection } from '@/src/intercept/collector-presence'
import { installWebTransportHook } from '@/src/intercept/webtransport-hook'
import { deferWebTransport } from '@/src/intercept/deferred-webtransport'
import { isLocalOrigin, policyBlock, routeFailure, watchPrompt } from '@/src/impair/local-network'
import { isImpairPageMsg, isTabAnswer, type WorkerImpairMsg } from '@/src/impair/messages'
import { ANY_KEY } from '@/src/impair/flag'
import { PageRoute, type WorkerLink } from '@/src/impair/page-route'
import { checkUrl, decide, routeThroughCli, snapshotOptions } from '@/src/impair/route'
import { answerHooked, HOOK_EVENT, hookedBefore } from '@/src/workers/key'
import { PageWorkers } from '@/src/workers/page-workers'
import { sessionOpened } from '@/src/messaging/session-opened'
import type { ContentToBackgroundMsg } from '@/src/messaging/types'

let currentOrigin = ''
try {
  currentOrigin = location.origin
} catch {
  /* opaque origin */
}

/** Whether this frame's workers are left alone: the bridge's verdict, or a failure this load. */
const exclusion = new PageExclusion(currentOrigin, safeLocalStorage())

function safeLocalStorage(): Storage | null {
  try {
    return localStorage
  } catch {
    return null
  }
}

let activated = false

/** This frame's route for new sessions. Its messages skip the capture buffer. */
const pageRoute = new PageRoute(
  () => (globalThis as Record<symbol, unknown>)[ANY_KEY] === true,
  (msg) => forward(msg),
)

/** An earlier copy of this script has the page's workers, and reports them. */
let replaced = false

const pageWorkers = new PageWorkers((msg) => {
  if (!replaced) forward(msg)
})

export default defineContentScript({
  matches: ['<all_urls>'],
  allFrames: true,
  matchOriginAsFallback: true,
  runAt: 'document_start',
  world: 'MAIN',

  main() {
    replaced = hookedBefore()

    // The bridge's verdict for this origin, from the extension's list. It
    // arrives async; workers created before it go through the Proxy safety net.
    window.addEventListener('message', (event) => {
      if (event.source !== window) return
      exclusion.onMessage(event.data)
    })

    // Listen for activation signal from bridge (ISOLATED world)
    window.addEventListener('message', (event) => {
      if (event.source !== window) return
      if (event.data?.source === 'moqtap-impair' && isTabAnswer(event.data.answer)) {
        pageRoute.apply(event.data.answer)
      }
    })

    window.addEventListener('message', (event) => {
      if (event.source !== window) return
      if (event.data?.source === 'moqtap-stand-down') pageWorkers.standDown()
      if (event.data?.source !== 'moqtap-activate') return
      pageWorkers.activate()
      if (activated) return
      activated = true
      flushBuffers()
    })

    window.addEventListener('securitypolicyviolation', (event) => pageRoute.violated(event), true)

    // Install hooks immediately — before any page JS can run
    bootstrap()
  },
})

// ─── Bootstrap ────────────────────────────────────────────────────────

function bootstrap() {
  installWebTransportHook(
    globalThis,
    (session) => {
      // The collector is read now rather than in the panel: we share the
      // page's global (MAIN world) and the panel does not, and the answer is
      // only true as of the moment the connection opened -- `init()` may be
      // called later.
      send(sessionOpened(session, classifyConnection(session.createdAt)))
    },
    {
      onData(sessionId, streamId, data, direction, bidi, stack, opens) {
        // Copy the buffer so the page retains the original and we can transfer the copy
        const copy = data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength,
        ) as ArrayBuffer
        send({
          type: 'stream:data',
          sessionId,
          streamId,
          direction,
          bidi,
          opens,
          data: copy,
          stack,
          capturedAt: Date.now(),
        })
      },
      onClose(sessionId, streamId) {
        send({ type: 'stream:closed', sessionId, streamId })
      },
      onError(sessionId, streamId, error) {
        send({
          type: 'stream:error',
          sessionId,
          streamId,
          error: String(error),
        })
      },
      onStreamCreated(sessionId, streamId, stack) {
        send({ type: 'stream:created', sessionId, streamId, stack })
      },
      onDatagram(sessionId, data, direction) {
        const copy = data.buffer.slice(
          data.byteOffset,
          data.byteOffset + data.byteLength,
        ) as ArrayBuffer
        send({
          type: 'datagram:data',
          sessionId,
          direction,
          data: copy,
          capturedAt: Date.now(),
        })
      },
    },
    (sessionId, reason) => {
      send({ type: 'session:closed', sessionId, reason })
    },
    (sessionId, protocol) => {
      send({ type: 'session:protocol', sessionId, protocol })
    },
    {
      route: (url, options) => pageRoute.route(url, document.baseURI, options),
      wait: (fn) => pageRoute.wait(fn),
      threw: (url, err) => pageRoute.threw(url, err),
      started: (ready) => {
        void watchPrompt(navigator.permissions, isLocalOrigin(self.origin), ready, (on) => pageRoute.asking(null, on))
      },
      failed: (url, cliUrl, startedAt) => {
        void routeFailure(navigator.permissions, isLocalOrigin(self.origin)).then((failure) => pageRoute.failed(failure, url, cliUrl, startedAt))
      },
      opened: (url) => pageRoute.opened(url),
    },
  )

  // Sent before the page's first script runs, or not at all.
  window.addEventListener(HOOK_EVENT, installWorkerHook, { once: true })
}

function installWorkerHook() {
  if (!pageWorkers.hook()) return
  answerHooked()
  patchWorkerConstructor(buildWorkerHookSource())
}

// ─── Exclusion persistence ────────────────────────────────────────────

/** A worker this frame could not instrument: ask the extension to list the origin. */
function addExclusion(workerUrl: string, error: string) {
  const msg = exclusion.record(workerUrl, error)
  if (msg) send(msg)
}

// ─── Worker Proxy with recovery ──────────────────────────────────────

/** How long a worker that has already posted may run before its heartbeat (ms) */
const PROBATION_MS = 500

type BufferedOp =
  | { k: 'ael'; args: Parameters<Worker['addEventListener']> }
  | { k: 'rel'; args: Parameters<Worker['removeEventListener']> }
  | { k: 'set'; prop: string; value: unknown }

/** Copies a message and moves its transferables now, as `postMessage` does. */
function snapshotPost(
  data: unknown,
  transfer?: Transferable[] | StructuredSerializeOptions,
): [unknown, Transferable[]] {
  const list =
    transfer == null
      ? []
      : Symbol.iterator in transfer
        ? [...transfer]
        : [...(transfer.transfer ?? [])]
  return structuredClone([data, list] as [unknown, Transferable[]], { transfer: list })
}

/**
 * Wrap an instrumented Worker in a Proxy that recovers from a failed load by
 * creating the original uninstrumented Worker.
 *
 * Until the hook's heartbeat, the worker's messages and the page's posts are
 * held: on recovery the original worker runs from the start and sends its own.
 * Listeners go on the worker at once and are recorded for the replacement.
 */
export function createWorkerProxy(
  OrigWorker: new (url: string | URL, options?: WorkerOptions) => Worker,
  instrumentedWorker: Worker,
  originalUrl: string | URL,
  originalOptions: WorkerOptions | undefined,
  onSettled: () => void,
  onGone: () => void,
  /** `ran`: the page's script ran with the hook, so the error is its own. */
  onReplaced: (replacement: Worker, error: string, ran: boolean) => void,
): Worker {
  let worker = instrumentedWorker
  let settled = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const posts: [unknown, Transferable[]][] = []
  const ops: BufferedOp[] = []
  const held: MessageEvent[] = []

  function settle() {
    settled = true
    clearTimeout(timer)
    instrumentedWorker.removeEventListener('error', errorListener, true)
    ops.length = 0
  }

  function flushPosts() {
    for (const [data, transfer] of posts.splice(0)) worker.postMessage(data, transfer)
  }

  // One message per task, so that a page awaiting one can listen for the next.
  const drain = new MessageChannel()
  drain.port1.onmessage = () => {
    const ev = held.shift()
    if (held.length > 0) drain.port2.postMessage(null)
    else drain.port1.close()
    if (ev) worker.dispatchEvent(ev)
  }

  function commit() {
    if (settled) return
    settle()
    flushPosts()
    if (held.length > 0) drain.port2.postMessage(null)
    else drain.port1.close()
    onSettled()
  }

  function recover(errMsg: string) {
    const replay = ops.splice(0)
    const ran = held.length > 0
    settle()
    held.length = 0
    drain.port1.close()
    worker.terminate()
    onGone()
    worker = new OrigWorker(originalUrl, originalOptions)
    onReplaced(worker, errMsg, ran)
    for (const op of replay) {
      if (op.k === 'ael') worker.addEventListener(...op.args)
      else if (op.k === 'rel') worker.removeEventListener(...op.args)
      else (worker as unknown as Record<string, unknown>)[op.prop] = op.value
    }
    flushPosts()
    onSettled()
  }

  const messageListener = (ev: MessageEvent) => {
    // The page's own dispatches, and the held messages.
    if (!ev.isTrusted) return
    const source = ev.data?.source
    if (source === 'moqtap-hook-ready') {
      ev.stopImmediatePropagation()
      commit()
    } else if (source === 'moqtap-worker') {
      ev.stopImmediatePropagation()
      send(ev.data.payload as ContentToBackgroundMsg)
    } else if (!settled || held.length > 0) {
      ev.stopImmediatePropagation()
      held.push(
        new MessageEvent(ev.type, { data: ev.data, origin: ev.origin, ports: [...ev.ports] }),
      )
      // A worker whose script never returns sends no heartbeat.
      if (!settled) timer ??= setTimeout(commit, PROBATION_MS)
    }
  }
  worker.addEventListener('message', messageListener, true)
  worker.addEventListener('messageerror', messageListener as EventListener, true)

  // Error: CSP or other load failure inside the blob worker
  const errorListener = (ev: Event) => {
    if (!ev.isTrusted) return
    ev.stopImmediatePropagation()
    ev.preventDefault()
    recover(String((ev as ErrorEvent).message || 'Worker load error'))
  }
  worker.addEventListener('error', errorListener, true)

  return new Proxy({} as Worker, {
    get(_, prop) {
      if (prop === 'postMessage') {
        return (data: unknown, transfer?: Transferable[] | StructuredSerializeOptions) => {
          if (settled) worker.postMessage(data, (transfer ?? []) as Transferable[])
          else posts.push(snapshotPost(data, transfer))
        }
      }
      if (prop === 'terminate') {
        return () => {
          if (!settled) {
            settle()
            onSettled()
          }
          posts.length = 0
          held.length = 0
          drain.port1.close()
          worker.terminate()
          onGone()
        }
      }
      if (prop === 'addEventListener') {
        return (...args: Parameters<Worker['addEventListener']>) => {
          worker.addEventListener(...args)
          if (!settled) ops.push({ k: 'ael', args })
        }
      }
      if (prop === 'removeEventListener') {
        return (...args: Parameters<Worker['removeEventListener']>) => {
          worker.removeEventListener(...args)
          if (!settled) ops.push({ k: 'rel', args })
        }
      }
      const val = (worker as unknown as Record<string, unknown>)[prop as string]
      return typeof val === 'function' && prop !== 'constructor' && prop in OrigWorker.prototype && !String(prop).startsWith('on')
        ? (val as Function).bind(worker)
        : val
    },

    set(_, prop, value) {
      ;(worker as unknown as Record<string, unknown>)[prop as string] = value
      if (!settled) ops.push({ k: 'set', prop: prop as string, value })
      return true
    },

    has(_, prop) {
      return prop in worker
    },

    getPrototypeOf() {
      return OrigWorker.prototype
    },
  })
}

/**
 * Keeps blob URLs alive while a wrapped worker has yet to load them: a page may
 * revoke its URL as soon as the `Worker` constructor returns.
 *
 * @returns a function that marks a URL in use and returns its release
 */
export function deferRevocation(target: Pick<typeof URL, 'revokeObjectURL'>): (url: string | URL) => () => void {
  const revoke = target.revokeObjectURL.bind(target)
  const inUse = new Map<string, number>()
  const revoked = new Set<string>()
  target.revokeObjectURL = function revokeObjectURL(url: string) {
    const key = String(url)
    if (inUse.has(key)) revoked.add(key)
    else revoke(url)
  }
  return (url) => {
    const key = String(url)
    if (!key.startsWith('blob:')) return () => {}
    inUse.set(key, (inUse.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const n = inUse.get(key)! - 1
      if (n > 0) return void inUse.set(key, n)
      inUse.delete(key)
      if (revoked.delete(key)) revoke(key)
    }
  }
}

// ─── Worker constructor patching ──────────────────────────────────────

type WorkerCtor = new (url: string | URL, options?: WorkerOptions) => Worker
type SharedWorkerCtor = new (url: string | URL, options?: string | WorkerOptions) => SharedWorker

/** Replaces a constructor of the page; all but `construct` stays the native one's. */
function replaceConstructor<T extends object>(
  name: 'Worker' | 'SharedWorker',
  native: new (...args: never[]) => T,
  construct: (args: unknown[], newTarget: Function, patched: Function) => T,
) {
  const patched: Function = new Proxy(native, {
    construct: (_, args, newTarget) => construct(args, newTarget, patched),
  })
  ;(globalThis as Record<string, unknown>)[name] = patched
  Object.defineProperty(native.prototype, 'constructor', {
    value: patched,
    writable: true,
    enumerable: false,
    configurable: true,
  })
}

/**
 * Counts a worker that started without the hook and names it, until it turns
 * out that its script cannot load without the hook either.
 *
 * @param onRuns called when it does run, so that the hook was at fault; null
 *   when its script ran with the hook too, and a message settles nothing
 */
function watchUnhooked(worker: Worker | SharedWorker, url: string, onRuns: (() => void) | null = () => {}) {
  const uncount = pageWorkers.addFailed(url)
  pageRoute.report('worker-uninstrumented', url)
  const messages: EventTarget = 'port' in worker ? worker.port : worker
  const runs = (ev: Event) => {
    if (!ev.isTrusted || !onRuns) return
    stop()
    onRuns()
  }
  const fails = (ev: Event) => {
    if (!ev.isTrusted) return
    stop()
    // A worker that throws goes on running. One that never started gets an
    // event without a message.
    if ('message' in ev) return
    uncount()
    pageRoute.withdraw('worker-uninstrumented', url)
  }
  const stop = () => {
    messages.removeEventListener('message', runs, true)
    worker.removeEventListener('error', fails, true)
  }
  messages.addEventListener('message', runs, true)
  worker.addEventListener('error', fails, true)
}

/** A worker of a frame whose workers are left alone, started by the browser. */
function leaveAlone(worker: Worker | SharedWorker, url: string) {
  pageWorkers.add()
  if (exclusion.failedHere) return watchUnhooked(worker, url)
  pageWorkers.addListed()
  pageRoute.report('worker-uninstrumented', url)
}

function patchWorkerConstructor(hookSource: string) {
  const glob = globalThis as Record<string, unknown>
  const keepUrl = deferRevocation(URL)

  // The policy refuses blob: workers, which every hooked worker is.
  window.addEventListener(
    'securitypolicyviolation',
    (ev) => {
      if (!ev.isTrusted || ev.disposition !== 'enforce' || ev.blockedURI !== 'blob') return
      if (ev.effectiveDirective !== 'worker-src' || pageWorkers.passes() || exclusion.failedHere) return
      addExclusion('', `${ev.effectiveDirective} blocks blob:`)
    },
    true,
  )

  const NativeWorker = glob.Worker as WorkerCtor | undefined
  if (NativeWorker) {
    replaceConstructor('Worker', NativeWorker, (args, newTarget, patched) => {
      const native = () => Reflect.construct(NativeWorker, args, newTarget === patched ? NativeWorker : newTarget)
      if (pageWorkers.passes()) {
        const worker = native()
        pageWorkers.addPassed()
        return worker
      }
      const url = hookableUrl(args)
      // A subclass runs its methods on the worker itself, which the recovery proxy is not.
      if (url === null || newTarget !== patched) {
        const worker = native()
        pageWorkers.add()
        watchUnhooked(worker, url ?? String(args[0]))
        return worker
      }
      if (exclusion.excluded) {
        const worker = native()
        leaveAlone(worker, url)
        return worker
      }

      const options = args[1] as WorkerOptions | undefined
      let target: Worker | null = null
      const link: WorkerLink = { post: (m) => target?.postMessage(m) }
      const init = pageRoute.addWorker(link)
      const wrapped = wrapWorkerScript(url, options, impairPrelude(init) + hookSource)
      try {
        target = new NativeWorker(wrapped.url, wrapped.options)
      } catch (err) {
        pageRoute.removeWorker(link)
        wrapped.revoke()
        const worker = native()
        pageWorkers.add()
        addExclusion(url, String(err))
        watchUnhooked(worker, url)
        return worker
      }
      pageWorkers.add()
      const releaseUrl = keepUrl(url)
      listenImpair(target, link)
      return createWorkerProxy(
        NativeWorker,
        target,
        args[0] as string | URL,
        options,
        () => {
          releaseUrl()
          wrapped.revoke()
        },
        () => pageRoute.removeWorker(link),
        (replacement, error, ran) => watchUnhooked(replacement, url, ran ? null : () => addExclusion(url, error)),
      )
    })
  }

  // SharedWorker (simpler: no recovery, since its port is the page's already)
  const NativeSharedWorker = glob.SharedWorker as SharedWorkerCtor | undefined
  if (NativeSharedWorker) {
    replaceConstructor('SharedWorker', NativeSharedWorker, (args, newTarget, patched) => {
      const proto = newTarget === patched ? NativeSharedWorker : newTarget
      const native = () => Reflect.construct(NativeSharedWorker, args, proto)
      if (pageWorkers.passes()) {
        const worker = native()
        pageWorkers.addPassed()
        return worker
      }
      const url = hookableUrl(args)
      if (url === null) {
        const worker = native()
        pageWorkers.add()
        watchUnhooked(worker, String(args[0]))
        return worker
      }
      if (exclusion.excluded) {
        const worker = native()
        leaveAlone(worker, url)
        return worker
      }

      const options = (typeof args[1] === 'string' ? { name: args[1] } : args[1]) as WorkerOptions | undefined
      let target: MessagePort | null = null
      const link: WorkerLink = { post: (m) => target?.postMessage(m) }
      const init = pageRoute.addWorker(link)
      const wrapped = wrapWorkerScript(url, options, impairPrelude(init) + hookSource)
      let worker: SharedWorker
      try {
        worker = Reflect.construct(NativeSharedWorker, [wrapped.url, wrapped.options], proto)
      } catch (err) {
        pageRoute.removeWorker(link)
        wrapped.revoke()
        const unhooked = native()
        pageWorkers.add()
        addExclusion(url, String(err))
        watchUnhooked(unhooked, url)
        return unhooked
      }
      pageWorkers.add()
      target = worker.port
      listenImpair(worker.port, link)
      const releaseUrl = keepUrl(url)
      // The policy refused the wrapper, or the page's script inside it.
      let counted = false
      const refused = () => {
        if (counted) return
        counted = true
        pageWorkers.addFailed(url)
      }
      attachSharedWorkerListener(worker, releaseUrl, () => {
        refused()
        addExclusion(url, 'script-src blocks the script in a blob: worker')
      })
      worker.addEventListener(
        'error',
        () => {
          releaseUrl()
          if (exclusion.failedHere) refused()
        },
        { once: true },
      )
      return worker
    })
  }
}

/**
 * The URL a worker starts from, or null when only the browser can answer: it
 * is missing, does not resolve, or its origin is not the page's.
 */
function hookableUrl(args: unknown[]): string | null {
  if (args.length === 0) return null
  try {
    const u = new URL(String(args[0]), document.baseURI)
    return u.protocol === 'data:' || u.origin === self.origin ? u.href : null
  } catch {
    return null
  }
}

interface WrappedResult {
  url: string
  options?: WorkerOptions
  /** Frees the wrapper's blob URLs, once the worker has loaded or failed. */
  revoke: () => void
}

/**
 * Snippet prepended to blob workers that restores self.location to match
 * the original worker URL. Without this, self.location.href is "blob:..."
 * which breaks sites that parse their worker's URL (e.g. Google Maps).
 *
 * Uses Object.defineProperty on self — WorkerLocation is typically writable
 * on the global scope. Falls back silently if the property is locked down.
 */
function buildLocationShim(originalUrl: string): string {
  // JSON.stringify to safely embed the URL string in JS source
  const urlStr = JSON.stringify(originalUrl)
  return `try{Object.defineProperty(self,"location",{value:new URL(${urlStr}),configurable:true})}catch(e){}\n`
}

/**
 * Resolves relative URLs against the original script, as an unwrapped worker
 * does: a blob worker's base URL is its own blob URL, which resolves nothing.
 *
 * Only a URL that the script's base changes is replaced, and anything that
 * does not parse goes to the native API as it came, which rejects it its way.
 */
export function buildUrlShim(originalUrl: string): string {
  return `(function(){
var base = ${JSON.stringify(originalUrl)}, NativeURL = URL, NativeRequest = self.Request, R = Reflect;
function abs(u) {
  try {
    var s = "".concat(u), href = new NativeURL(s, base).href;
    try { if (new NativeURL(s).href === href) return u; } catch(e) {}
    return href;
  } catch(e) { return u; }
}
function input(i) { return typeof NativeRequest === "function" && i instanceof NativeRequest ? i : abs(i); }
function first(a) { if (a.length > 0) a[0] = input(a[0]); }
function firstIfGiven(a) { if (a[0] !== undefined) first(a); }
function patch(target, name, map, isConstructor) {
  try {
    var owner = target;
    while (owner && !Object.prototype.hasOwnProperty.call(owner, name)) owner = Object.getPrototypeOf(owner);
    var d = owner && Object.getOwnPropertyDescriptor(owner, name);
    if (!d || typeof d.value !== "function") return;
    var native = d.value;
    var mapped = function(list) { var a = list.slice(); map(a); return a; };
    d.value = new Proxy(native, isConstructor
      ? { construct: function(t, a, nt) { return R.construct(t, mapped(a), nt === d.value ? t : nt); } }
      : { apply: function(t, self_, a) { return R.apply(t, self_, mapped(a)); } });
    Object.defineProperty(owner, name, d);
    if (isConstructor) Object.defineProperty(native.prototype, "constructor", { value: d.value, writable: true, enumerable: false, configurable: true });
  } catch(e) {}
}
patch(self, "fetch", first);
patch(self, "importScripts", function(a) { for (var i = 0; i < a.length; i++) a[i] = abs(a[i]); });
if (self.XMLHttpRequest) patch(self.XMLHttpRequest.prototype, "open", function(a) { if (a.length > 1) a[1] = abs(a[1]); });
if (self.Cache) {
  var cache = self.Cache.prototype;
  ["add", "match", "put", "delete"].forEach(function(n) { patch(cache, n, first); });
  ["matchAll", "keys"].forEach(function(n) { patch(cache, n, firstIfGiven); });
  patch(cache, "addAll", function(a) {
    if (a[0] != null && typeof a[0][Symbol.iterator] === "function") a[0] = Array.from(a[0], input);
  });
}
if (self.CacheStorage) patch(self.CacheStorage.prototype, "match", first);
if (self.Response) patch(self.Response, "redirect", function(a) { if (a.length > 0) a[0] = abs(a[0]); });
patch(self, "Request", first, true);
["EventSource", "WebSocket", "Worker", "SharedWorker"].forEach(function(n) {
  patch(self, n, function(a) { if (a.length > 0) a[0] = abs(a[0]); }, true);
});
})();
`
}

export function wrapWorkerScript(
  url: string | URL,
  options: WorkerOptions | undefined,
  hookSource: string,
): WrappedResult {
  const resolvedUrl = new URL(String(url), document.baseURI).href
  const hook = `${buildLocationShim(resolvedUrl)}${buildUrlShim(resolvedUrl)}${hookSource}\n`
  // Signals that the worker's script loaded.
  const heartbeat =
    'try{(self.__moqtapPost||function(m){self.postMessage(m)})({source:"moqtap-hook-ready"})}catch(e){}'
  const target = JSON.stringify(resolvedUrl)
  const urls: string[] = []
  const script = (source: string) => {
    const u = URL.createObjectURL(new Blob([source], { type: 'application/javascript' }))
    urls.push(u)
    return u
  }
  // A module's imports all load before the first one runs, and one that fails to
  // load is an error on the Worker. Importing dynamically would open the worker
  // to messages before the page's module could listen for them.
  const wrapper =
    options?.type === 'module'
      ? script(`import ${JSON.stringify(script(hook + heartbeat))};\nimport ${target};`)
      : script(`${hook}importScripts(${target});\n${heartbeat}`)
  return { url: wrapper, options, revoke: () => urls.forEach((u) => URL.revokeObjectURL(u)) }
}

/** Sets the worker hook's first impairment state before the worker's own code runs. */
function impairPrelude(init: WorkerImpairMsg): string {
  return `self.__moqtapImpairInit=${JSON.stringify(init)};
`
}

/** Takes the worker hook's impairment reports off the worker's messages. */
function listenImpair(target: Worker | MessagePort, link: WorkerLink) {
  target.addEventListener('message', (event: Event) => {
    const data = (event as MessageEvent).data
    if (data?.source !== 'moqtap-worker' || !isImpairPageMsg(data.payload)) return
    event.stopImmediatePropagation()
    if (data.payload.type === 'impair:opened') pageRoute.opened(data.payload.url)
    else if (data.payload.type === 'impair:asking') pageRoute.asking(link, data.payload.on)
    else pageRoute.report(data.payload.failure, data.payload.url, data.payload.startedAt)
  }, true)
}

function attachSharedWorkerListener(worker: SharedWorker, onReady: () => void, onRefused: () => void) {
  worker.port.addEventListener('message', (event: MessageEvent) => {
    if (event.data?.source === 'moqtap-hook-ready') {
      event.stopImmediatePropagation()
      onReady()
    } else if (event.data?.source === 'moqtap-script-refused') {
      event.stopImmediatePropagation()
      onRefused()
    } else if (event.data?.source === 'moqtap-worker') {
      event.stopImmediatePropagation()
      const payload = event.data.payload as ContentToBackgroundMsg
      send(payload)
    }
  }, true)
  worker.port.start()
}

// ─── Worker hook source builder ───────────────────────────────────────

/**
 * Build the JavaScript source code that will be prepended/imported into workers.
 * Self-contained IIFE — patches WebTransport inside the worker and sends
 * intercepted data back via self.postMessage with a discriminator.
 */
export function buildWorkerHookSource(): string {
  return `(function(){
"use strict";
// A SharedWorkerGlobalScope has no postMessage -- its connections are the
// ports handed over by the connect event -- so posting through self works in
// a dedicated Worker and throws in a shared one. Registering the listener here
// is safe because this hook is evaluated before the worker's own script, so no
// connection can arrive before it is watching.
var __moqtapIsShared = (typeof SharedWorkerGlobalScope !== "undefined") && (self instanceof SharedWorkerGlobalScope);
var __moqtapPorts = [];
var __moqtapPending = [];
var __moqtapPendingMax = 512;
if (__moqtapIsShared) {
  self.addEventListener("connect", function(e) {
    try {
      var p = e.ports && e.ports[0];
      if (!p) return;
      __moqtapPorts.push(p);
      __moqtapImpairListen(p);
      if (typeof p.start === "function") p.start();
      if (__moqtapPorts.length === 1) {
        var q = __moqtapPending;
        __moqtapPending = [];
        for (var i = 0; i < q.length; i++) { try { p.postMessage(q[i]); } catch(_) {} }
      }
    } catch(_) {}
  });
}
// Taken before the worker's script runs, which may replace self.postMessage.
var __moqtapNative = __moqtapIsShared ? null : self.postMessage.bind(self);
function __moqtapPost(payload, transfers) {
  if (!__moqtapIsShared) { __moqtapNative(payload, transfers || []); return; }
  if (__moqtapPorts.length === 0) {
    // Nothing has connected yet. Hold a bounded backlog rather than drop it:
    // the heartbeat is posted at script evaluation, before any page can be
    // attached, and dropping it makes a working hook look like a failed one.
    if (__moqtapPending.length < __moqtapPendingMax) __moqtapPending.push(payload);
    return;
  }
  if (__moqtapPorts.length === 1) { __moqtapPorts[0].postMessage(payload, transfers || []); return; }
  // More than one connection: a transfer detaches the buffer, so every post
  // after the first would throw. Copy to each instead.
  for (var i = 0; i < __moqtapPorts.length; i++) {
    try { __moqtapPorts[i].postMessage(payload); } catch(_) {}
  }
}
self.__moqtapPost = __moqtapPost;

var __moqtapImpair = { any: false, answer: null };
var __moqtapWaiters = [];
function __moqtapImpairApply(d) {
  if (!d || typeof d !== "object" || d.source !== "moqtap-impair-worker") return false;
  var a = d.answer, answer = null;
  if (a === "unanswered") answer = a;
  else if (a && typeof a === "object" && typeof a.on === "boolean") {
    var r = a.route;
    answer = {
      on: a.on,
      route: r && typeof r === "object" && typeof r.port === "number" && typeof r.token === "string" && typeof r.certHash === "string"
        ? { port: r.port, token: r.token, certHash: r.certHash } : null
    };
  }
  __moqtapImpair = { any: d.any === true, answer: answer };
  if (answer !== null) {
    var w = __moqtapWaiters;
    __moqtapWaiters = [];
    for (var i = 0; i < w.length; i++) { try { w[i](); } catch (e) {} }
  }
  return true;
}
__moqtapImpairApply(self.__moqtapImpairInit);
try { delete self.__moqtapImpairInit; } catch(e) {}
function __moqtapImpairListen(target) {
  if (!target || typeof target.addEventListener !== "function") return;
  target.addEventListener("message", function(ev) {
    if (__moqtapImpairApply(ev.data)) ev.stopImmediatePropagation();
  });
}
if (!__moqtapIsShared) __moqtapImpairListen(self);
var __moqtapRoute = ${routeThroughCli.toString()};
var __moqtapDecide = ${decide.toString()};
var __moqtapCheckUrl = ${checkUrl.toString()};
var __moqtapSnapshot = ${snapshotOptions.toString()};
var __moqtapDefer = ${deferWebTransport.toString()};
var __moqtapRouteFailure = ${routeFailure.toString()};
var __moqtapWatchPrompt = ${watchPrompt.toString()};
var __moqtapLocal = (${isLocalOrigin.toString()})(self.origin);
var __moqtapPolicyBlock = ${policyBlock.toString()};
var __moqtapBlocked = null;
self.addEventListener("securitypolicyviolation", function(e) {
  // A SharedWorker cannot be replaced, so the page has to be told why it failed.
  if (__moqtapIsShared && e.disposition === "enforce" && e.effectiveDirective.indexOf("script-src") === 0 && e.blockedURI === String(self.location.href)) {
    __moqtapPost({ source: "moqtap-script-refused" });
    return;
  }
  var b = __moqtapPolicyBlock(e);
  if (b === null) return;
  __moqtapBlocked = b.origin;
  __moqtapSend({ type: "impair:failed", failure: "blocked-by-page", url: b.url });
});
function __moqtapBase() { return String(self.location && self.location.href); }
var __moqtapInstanceId = Math.random().toString(36).slice(2, 10);
var __moqtapSessionCounter = 0;
function __moqtapGenId() { return "wt-w-" + __moqtapInstanceId + "-" + (++__moqtapSessionCounter); }

function __moqtapCopyBuf(bytes) {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

// The bytes of a chunk a page reads or writes: a buffer or any view of one, from
// any realm. Null for anything else and for a detached buffer.
function __moqtapBytes(chunk) {
  if (chunk instanceof Uint8Array) return chunk;
  try {
    if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (Object.prototype.toString.call(chunk) === "[object ArrayBuffer]") return new Uint8Array(chunk);
  } catch(e) {}
  return null;
}

// Whitelist the parseable WebTransportOptions fields. Wrapped because every
// read touches a page-controlled object — a throwing getter here would break
// the page's own connection.
function __moqtapOptions(o) {
  try {
    if (!o || typeof o !== "object") return undefined;
    var info = {};
    if (Array.isArray(o.protocols)) {
      var ps = o.protocols.filter(function(p) { return typeof p === "string"; });
      if (ps.length > 0) info.protocols = ps;
    }
    if (typeof o.congestionControl === "string") info.congestionControl = o.congestionControl;
    if (typeof o.allowPooling === "boolean") info.allowPooling = o.allowPooling;
    if (typeof o.requireUnreliable === "boolean") info.requireUnreliable = o.requireUnreliable;
    if (Array.isArray(o.serverCertificateHashes)) info.serverCertificateHashes = o.serverCertificateHashes.length;
    return Object.keys(info).length > 0 ? info : undefined;
  } catch(e) { return undefined; }
}

var __moqtapCloneWarned = {};
function __moqtapSend(msg) {
  try {
    var transfers = [];
    if (msg.data instanceof ArrayBuffer) transfers.push(msg.data);
    __moqtapPost({ source: "moqtap-worker", payload: msg }, transfers);
  } catch(e) {
    // Surface unserializable payloads — silently dropping them hides the
    // event from the panel with no trace (see forward() on the main thread).
    if (e && e.name === "DataCloneError" && !__moqtapCloneWarned[msg.type]) {
      __moqtapCloneWarned[msg.type] = true;
      try { console.warn('[moqtap] dropped "' + msg.type + '" event from worker — payload is not structured-cloneable:', e.message); } catch(_) {}
    }
  }
}

function __moqtapWrapReadable(rs, sessionId, sid, dir, bidi, opens) {
  if (!rs || typeof rs !== "object" || typeof rs.getReader !== "function") return;
  var orig = rs.getReader.bind(rs);
  rs.getReader = function() {
    var reader = orig.apply(null, arguments);
    var origRead = reader.read.bind(reader);
    reader.read = function() {
      return origRead.apply(null, arguments).then(function(result) {
        var bytes = __moqtapBytes(result.value);
        // A read of at least "min" bytes that the end cuts short is done and has bytes.
        if (bytes && (!result.done || bytes.byteLength > 0)) {
          __moqtapSend({ type: "stream:data", sessionId: sessionId, streamId: sid, direction: dir, bidi: bidi, opens: opens, data: __moqtapCopyBuf(bytes), capturedAt: Date.now() });
          opens = false;
        }
        if (result.done) __moqtapSend({ type: "stream:closed", sessionId: sessionId, streamId: sid });
        return result;
      }, function(err) {
        // A stream that fails rejects "closed" with the same error. A read the page got
        // wrong or gave up by releasing the reader does not.
        reader.closed.then(function() {}, function(reason) {
          if (reason === err) __moqtapSend({ type: "stream:error", sessionId: sessionId, streamId: sid, error: String(err) });
        });
        throw err;
      });
    };
    return reader;
  };
}

function __moqtapWrapWritable(ws, sessionId, sid, dir, bidi, opens, captureStack) {
  if (!ws || typeof ws !== "object" || typeof ws.getWriter !== "function") return;
  var orig = ws.getWriter.bind(ws);
  ws.getWriter = function() {
    var writer = orig();
    var origWrite = writer.write.bind(writer);
    writer.write = function(chunk) {
      var bytes = __moqtapBytes(chunk);
      if (bytes) {
        var stack = captureStack ? (new Error().stack || "") : undefined;
        __moqtapSend({ type: "stream:data", sessionId: sessionId, streamId: sid, direction: dir, bidi: bidi, opens: opens, data: __moqtapCopyBuf(bytes), stack: stack, capturedAt: Date.now() });
        if (bytes.byteLength > 0) opens = false;
      }
      return origWrite(chunk);
    };
    var origClose = writer.close.bind(writer);
    writer.close = function() {
      __moqtapSend({ type: "stream:closed", sessionId: sessionId, streamId: sid });
      return origClose();
    };
    return writer;
  };
}

function __moqtapTapIncoming(incoming, sessionId, isBidi) {
  if (!incoming || typeof incoming !== "object" || typeof incoming.getReader !== "function") return;
  var orig = incoming.getReader.bind(incoming);
  incoming.getReader = function() {
    var reader = orig.apply(null, arguments);
    var origRead = reader.read.bind(reader);
    reader.read = function() {
      return origRead.apply(null, arguments).then(function(result) {
        if (!result.done && result.value) {
          var sid = __moqtapNextStreamId++;
          var stream = result.value;
          if (isBidi) {
            __moqtapWrapReadable(stream.readable, sessionId, sid, "rx", true, true);
            __moqtapWrapWritable(stream.writable, sessionId, sid, "tx", true, false);
          } else {
            __moqtapWrapReadable(stream, sessionId, sid, "rx", false, true);
          }
        }
        return result;
      });
    };
    return reader;
  };
}

function __moqtapInterceptDatagrams(dg, sessionId) {
  if (!dg || typeof dg !== "object") return;
  if (dg.readable && typeof dg.readable === "object" && typeof dg.readable.getReader === "function") {
    var origGetReader = dg.readable.getReader.bind(dg.readable);
    dg.readable.getReader = function() {
      var reader = origGetReader.apply(null, arguments);
      var origRead = reader.read.bind(reader);
      reader.read = function() {
        return origRead.apply(null, arguments).then(function(result) {
          var bytes = __moqtapBytes(result.value);
          if (!result.done && bytes) {
            __moqtapSend({ type: "datagram:data", sessionId: sessionId, direction: "rx", data: __moqtapCopyBuf(bytes), capturedAt: Date.now() });
          }
          return result;
        });
      };
      return reader;
    };
  }
  if (dg.writable && typeof dg.writable === "object" && typeof dg.writable.getWriter === "function") {
    var origGetWriter = dg.writable.getWriter.bind(dg.writable);
    dg.writable.getWriter = function() {
      var writer = origGetWriter();
      var origWrite = writer.write.bind(writer);
      writer.write = function(chunk) {
        var bytes = __moqtapBytes(chunk);
        if (bytes) {
          __moqtapSend({ type: "datagram:data", sessionId: sessionId, direction: "tx", data: __moqtapCopyBuf(bytes), capturedAt: Date.now() });
        }
        return origWrite(chunk);
      };
      return writer;
    };
  }
}

var __moqtapNextStreamId = 0;
var OrigWT = self.WebTransport;
if (OrigWT) {
  var __moqtapOpen = function(url, options, r) {
    var target = url, opts = options, routed = null, cliSession = null;
    if (r !== null) {
      if (r.refused) {
        if (r.name === "SyntaxError") throw new DOMException(r.refused, "SyntaxError");
        if (r.failure) __moqtapSend({ type: "impair:failed", failure: r.failure, url: String(url) });
        var rid = __moqtapGenId();
        __moqtapSend({ type: "session:opened", sessionId: rid, url: String(url), createdAt: Date.now(), options: __moqtapOptions(options) });
        __moqtapSend({ type: "session:closed", sessionId: rid, reason: r.refused });
        throw new DOMException(r.refused, "NetworkError");
      }
      target = r.url;
      opts = r.options;
      cliSession = r.session;
      routed = String(url);
    }
    var inst;
    try {
      inst = new OrigWT(target, opts);
    } catch (err) {
      if (routed !== null) {
        if (err && err.name === "SecurityError") __moqtapSend({ type: "impair:failed", failure: "blocked-by-page", url: routed });
        var tid = __moqtapGenId();
        __moqtapSend({ type: "session:opened", sessionId: tid, url: routed, createdAt: Date.now(), options: __moqtapOptions(options), cli: true });
        __moqtapSend({ type: "session:closed", sessionId: tid, reason: String(err && err.message || err) });
      }
      throw err;
    }
    if (routed !== null && inst.ready && typeof inst.ready.then === "function") {
      var startedAt = Date.now();
      __moqtapWatchPrompt(self.navigator && self.navigator.permissions, __moqtapLocal, inst.ready, function(on) {
        __moqtapSend({ type: "impair:asking", on: on });
      });
      inst.ready.then(function() {
        __moqtapSend({ type: "impair:opened", url: routed });
      }, function() {
        __moqtapRouteFailure(self.navigator && self.navigator.permissions, __moqtapLocal).then(function(f) {
          if (target.indexOf(__moqtapBlocked + "/") === 0) f = "blocked-by-page";
          __moqtapSend({ type: "impair:failed", failure: f, url: routed, startedAt: startedAt });
        });
      });
    }
    // String(url): callers may pass a URL object, which is not structured-cloneable
    var session = { id: __moqtapGenId(), url: String(url), createdAt: Date.now(), options: __moqtapOptions(options) };
    var sessionId = session.id;
    var opened = { type: "session:opened", sessionId: sessionId, url: session.url, createdAt: session.createdAt, options: session.options };
    if (routed !== null) {
      opened.cli = true;
      opened.cliSession = cliSession;
    }
    __moqtapSend(opened);
    var origBidi = inst.createBidirectionalStream;
    if (typeof origBidi === "function") {
      inst.createBidirectionalStream = function() {
        var sid = __moqtapNextStreamId++;
        return origBidi.apply(inst, arguments).then(function(stream) {
          __moqtapWrapReadable(stream.readable, sessionId, sid, "rx", true, false);
          __moqtapWrapWritable(stream.writable, sessionId, sid, "tx", true, true, true);
          return stream;
        });
      };
    }
    var origUni = inst.createUnidirectionalStream;
    if (typeof origUni === "function") {
      inst.createUnidirectionalStream = function() {
        var sid = __moqtapNextStreamId++;
        var stack = new Error().stack || "";
        return origUni.apply(inst, arguments).then(function(writable) {
          __moqtapWrapWritable(writable, sessionId, sid, "tx", false, true);
          __moqtapSend({ type: "stream:created", sessionId: sessionId, streamId: sid, stack: stack });
          return writable;
        });
      };
    }
    __moqtapTapIncoming(inst.incomingBidirectionalStreams, sessionId, true);
    __moqtapTapIncoming(inst.incomingUnidirectionalStreams, sessionId, false);
    __moqtapInterceptDatagrams(inst.datagrams, sessionId);
    var __reported = false;
    function __reportClose(reason) {
      if (__reported) return;
      __reported = true;
      __moqtapSend({ type: "session:closed", sessionId: session.id, reason: reason });
    }
    if (inst.ready && typeof inst.ready.then === "function") {
      // The server's protocol pick — WT-Available-Protocols' other half — is
      // the empty string until the session is established, so it is read here
      // and not at construction. Absent entirely on browsers without
      // WebTransport protocol negotiation.
      inst.ready.then(function() {
        try {
          var proto = inst.protocol;
          if (typeof proto === "string" && proto.length > 0) {
            __moqtapSend({ type: "session:protocol", sessionId: sessionId, protocol: proto });
          }
        } catch(e) {}
      }, function(err) {
        __reportClose(String(err));
      });
    }
    if (inst.closed && typeof inst.closed.then === "function") {
      inst.closed.then(function(info) {
        var reason = (info && typeof info === "object") ? (info.reason || "code " + (info.closeCode || 0)) : "closed";
        __reportClose(reason);
      }, function(err) {
        __reportClose(String(err));
      });
    }
    return inst;
  };
  var PatchedWT = function(url, options) {
    var d = __moqtapDecide(__moqtapImpair, url, __moqtapBase(), options, __moqtapRoute);
    if (d !== "wait") return __moqtapOpen(url, options, d);
    var bad = __moqtapCheckUrl(url, __moqtapBase());
    if (bad !== null) throw new DOMException(bad, "SyntaxError");
    var snap = __moqtapSnapshot(options);
    var def = __moqtapDefer(OrigWT, snap);
    __moqtapWaiters.push(function() {
      if (!def.wanted()) return;
      try {
        var now = __moqtapDecide(__moqtapImpair, url, __moqtapBase(), snap, __moqtapRoute);
        if (now === "wait") throw new DOMException("moqtap impairment: no route.", "NetworkError");
        def.attach(__moqtapOpen(url, snap, now));
      } catch (err) {
        def.fail(err);
      }
    });
    return def.transport;
  };
  PatchedWT.prototype = OrigWT.prototype;
  Object.getOwnPropertyNames(OrigWT).forEach(function(k) {
    if (k === "length" || k === "name" || k === "prototype") return;
    try { Object.defineProperty(PatchedWT, k, Object.getOwnPropertyDescriptor(OrigWT, k)); } catch (e) {}
  });
  Object.defineProperty(PatchedWT, "name", { value: "WebTransport" });
  self.WebTransport = PatchedWT;
}
})();`
}

// ─── Send helpers ─────────────────────────────────────────────────────

const held = new CaptureBuffer()

/** Queue or forward a message depending on activation state */
function send(msg: ContentToBackgroundMsg) {
  if (activated) forward(msg)
  else held.push(msg)
}

/** Flush everything held, in the original arrival order */
function flushBuffers() {
  for (const msg of held.drain()) forward(msg)
}

/**
 * Message types already reported as unserializable, so a repeating failure
 * warns once instead of flooding the page console.
 */
const cloneFailuresWarned = new Set<string>()

/** Actually send to bridge via window.postMessage (transfers ArrayBuffer for zero-copy) */
function forward(msg: ContentToBackgroundMsg) {
  try {
    const transfers: Transferable[] = []
    if (
      (msg.type === 'stream:data' || msg.type === 'datagram:data') &&
      msg.data instanceof ArrayBuffer
    ) {
      transfers.push(msg.data)
    }
    window.postMessage(
      { source: 'moqtap-content', payload: msg },
      '*',
      transfers,
    )
  } catch (err) {
    // A DataCloneError means the payload picked up a value the structured
    // clone algorithm rejects (e.g. a URL object handed to the WebTransport
    // constructor). That drops the event, so surface it rather than let the
    // session silently never appear in the panel.
    if (
      err instanceof DOMException &&
      err.name === 'DataCloneError' &&
      !cloneFailuresWarned.has(msg.type)
    ) {
      cloneFailuresWarned.add(msg.type)
      console.warn(
        `[moqtap] dropped "${msg.type}" event — payload is not structured-cloneable:`,
        err.message,
      )
      return
    }
    // Otherwise: extension context invalidated (disabled/uninstalled/updated)
  }
}

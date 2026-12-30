type Ev = Event & { data?: unknown }
type Fn = (e: Ev) => void

/** A Worker whose events are trusted, which node's EventTarget cannot dispatch. */
export class FakeWorker {
  static made: FakeWorker[] = []
  readonly url: string
  posted: unknown[] = []
  terminated = false
  private listeners: { type: string; fn: Fn; capture: boolean; once: boolean }[] = []
  private handlers: Record<string, Fn | null> = {}
  constructor(...args: [url?: string, options?: WorkerOptions]) {
    if (args.length === 0) throw new TypeError('1 argument required')
    this.url = args[0]!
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

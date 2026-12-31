/**
 * Why a session routed to the CLI failed to establish: `local-network` when
 * the browser's local network permission for this page is denied,
 * `local-network-unanswered` when the page still has to be given it, otherwise
 * `cli-session`.
 *
 * @param local {@link isLocalOrigin} of the page
 *
 * Self-contained: the worker hook embeds this function's source.
 */
export async function routeFailure(
  permissions: { query(desc: { name: string }): Promise<{ state: string }> } | undefined,
  local: boolean,
): Promise<'local-network' | 'local-network-unanswered' | 'cli-session'> {
  if (!permissions || typeof permissions.query !== 'function') return 'cli-session'
  let prompt = false
  // Chromium names it `loopback-network` for 127.0.0.1, earlier `local-network-access`.
  for (const name of ['loopback-network', 'local-network-access']) {
    try {
      const status = await permissions.query({ name })
      if (status.state === 'denied') return 'local-network'
      if (status.state === 'prompt') prompt = true
    } catch {
      // Not a permission this browser knows.
    }
  }
  return prompt && !local ? 'local-network-unanswered' : 'cli-session'
}

/**
 * Whether a page of `origin` reaches 127.0.0.1 without the permission. Its
 * state is `prompt` there too, though the browser does not ask.
 *
 * Self-contained: the worker hook embeds this function's source.
 */
export function isLocalOrigin(origin: string): boolean {
  return /^https?:\/\/(localhost|[^/:]+\.localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/.test(origin)
}

interface PermissionStatusLike {
  readonly state: string
  addEventListener(type: 'change', fn: () => void): void
}

/**
 * Calls `asking(true)` when a session routed to the CLI waits for the browser's
 * local network prompt, and `asking(false)` once that is answered or the
 * session's `ready` settles.
 *
 * Self-contained: the worker hook embeds this function's source.
 */
export async function watchPrompt(
  permissions: { query(desc: { name: string }): Promise<PermissionStatusLike> } | undefined,
  local: boolean,
  ready: Promise<unknown>,
  asking: (on: boolean) => void,
): Promise<void> {
  if (local || !permissions || typeof permissions.query !== 'function') return
  let over = false
  let on = false
  const end = () => {
    over = true
    if (on) asking(false)
    on = false
  }
  ready.then(end, end)
  for (const name of ['loopback-network', 'local-network-access']) {
    try {
      const status = await permissions.query({ name })
      if (over || status.state !== 'prompt') return
      status.addEventListener('change', () => {
        if (status.state !== 'prompt') end()
      })
      on = true
      asking(true)
      return
    } catch {
      // Not a permission this browser knows.
    }
  }
}

/**
 * The CLI origin and the page's URL when `e` says the page's Content Security
 * Policy refused a connection to the CLI; null for any other violation. The
 * rejection of `ready` does not name the policy, only this event does, and it
 * arrives after the rejection. For a worker, Chromium fires it in the worker
 * and Firefox in the document that started it.
 *
 * Self-contained: the worker hook embeds this function's source.
 */
export function policyBlock(e: {
  readonly disposition: string
  readonly effectiveDirective: string
  readonly blockedURI: string
}): { origin: string; url: string } | null {
  if (e.disposition !== 'enforce' || e.effectiveDirective !== 'connect-src') return null
  const m = /^(https:\/\/127\.0\.0\.1:\d+)\/moqtap\/u\/[\w-]{22}\/[\w-]{22}\/([\w-]+)/.exec(e.blockedURI)
  if (m === null) return null
  try {
    const bin = atob(m[2]!.replace(/-/g, '+').replace(/_/g, '/'))
    return { origin: m[1]!, url: new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))) }
  } catch {
    return null
  }
}

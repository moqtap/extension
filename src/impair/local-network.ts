/**
 * Why a session routed to the CLI failed to establish: `local-network` when
 * the browser's local network permission for this page is denied, otherwise
 * `cli-session`.
 *
 * Self-contained: the worker hook embeds this function's source.
 */
export async function routeFailure(
  permissions: { query(desc: { name: string }): Promise<{ state: string }> } | undefined,
): Promise<'local-network' | 'cli-session'> {
  if (!permissions || typeof permissions.query !== 'function') return 'cli-session'
  // Chromium names it `loopback-network` for 127.0.0.1, earlier `local-network-access`.
  for (const name of ['loopback-network', 'local-network-access']) {
    try {
      const status = await permissions.query({ name })
      if (status.state === 'denied') return 'local-network'
    } catch {
      // Not a permission this browser knows.
    }
  }
  return 'cli-session'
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

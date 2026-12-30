/**
 * Upload a session and share it: redact, serialise, upload to
 * the chosen org's library, then create the share the dialog asked for.
 */

import type { CreatedShare, LibraryClient, UploadedTrace } from '@/src/account/library'
import { type Trace, writeMoqtrace } from '@moqtap/trace'
import { type CatalogTracks, redactTrace, type ShareContent } from './redact-trace'

export type Audience = { readonly kind: 'link'; readonly days: number } | { readonly kind: 'org' }

export interface ShareRequest {
  readonly trace: Trace
  readonly draft: string | null
  readonly content: ShareContent
  /** Ids of the session's control and request streams. */
  readonly controlStreams: ReadonlySet<bigint>
  /** The session's catalog tracks. */
  readonly catalogs?: CatalogTracks
  readonly orgId: string
  readonly title: string | null
  readonly audience: Audience
}

export interface ShareResult {
  readonly trace: UploadedTrace
  readonly share: CreatedShare
}

export async function shareTrace(
  library: LibraryClient,
  req: ShareRequest,
  progress: (step: 'uploading' | 'sharing') => void = () => {},
): Promise<ShareResult> {
  const bytes = writeMoqtrace(
    await redactTrace(
      req.trace,
      req.content,
      req.draft,
      req.controlStreams,
      req.catalogs,
    ),
  )
  progress('uploading')
  const trace = await library.upload(req.orgId, bytes, req.title)
  progress('sharing')
  const share =
    req.audience.kind === 'link'
      ? await library.createLink(trace.id, req.audience.days)
      : await library.shareWithOrg(trace.id)
  return { trace, share }
}

/**
 * What an upload sends, for the question the dialog asks in Firefox before
 * each one. Firefox's own prompt cannot open from a DevTools panel, which has
 * no `browser.permissions`.
 */
export function sentData(content: ShareContent): string {
  const extra = [
    ...(content.payloads ? ['object payloads'] : []),
    ...(content.auth ? ['authorization tokens'] : []),
  ]
  const parts = ["the relay's address", 'stream and datagram details', 'control messages', ...extra]
  return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`
}

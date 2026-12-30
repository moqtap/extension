/**
 * Registered by the background, MAIN world at document_start, while a panel is
 * open or a tab has an impairment profile: has the page script patch the
 * page's worker constructors, and tells the bridge that it did. The page script
 * and the bridge run before it.
 */

import { HOOK_EVENT } from '@/src/workers/key'

export default defineUnlistedScript(() => {
  window.dispatchEvent(new Event(HOOK_EVENT))
})

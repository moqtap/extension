/** The background's CLI bridge and tab impairment, on the real browser APIs. */

import { browser } from 'wxt/browser'
import { storageArea } from '@/src/account/stores'
import { ImpairManager } from '@/src/impair/manager'
import { FLAG_SCRIPT_ID } from '@/src/impair/flag'
import type { TabAnswerMsg } from '@/src/impair/messages'
import { WORKER_SCRIPT_ID } from '@/src/workers/key'
import { serveCliPort, type CliPortLike } from './background'
import { CLI_PORT } from './messages'
import { toBase64Url } from './protocol'
import { CliBridge } from './service'

const newOwner = () => toBase64Url(crypto.getRandomValues(new Uint8Array(16)))

/** @param onProfiles told whether some tab has a profile, before its sessions are routed */
export function startCli(
  sendToFrame: (tabId: number, frameId: number, msg: TabAnswerMsg) => void,
  onProfiles: (any: boolean) => Promise<void>,
): ImpairManager {
  const bridge = new CliBridge({
    fetch: (input, init) => fetch(input, init),
    local: storageArea(browser.storage.local),
    subtle: crypto.subtle,
    randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    now: () => Date.now(),
    extensionId: browser.runtime.id,
    newOwner,
  })
  const impair = new ImpairManager({
    cli: bridge,
    store: storageArea(browser.storage.session),
    sendToFrame,
    // An extension API call also keeps the service worker alive between lease renewals.
    tabExists: (tabId) => browser.tabs.get(tabId).then(() => true, () => false),
    newOwner,
    every: (ms, fn) => {
      const t = setInterval(fn, ms)
      return () => clearInterval(t)
    },
    setFlag: async (any) => {
      const was = await setScript(FLAG_SCRIPT_ID, 'impair-flag.js', any)
      await onProfiles(any)
      return was
    },
  })
  const extensionBase = browser.runtime.getURL('/')
  browser.runtime.onConnect.addListener((port) => {
    if (port.name === CLI_PORT) serveCliPort(bridge, impair, port as unknown as CliPortLike, extensionBase)
  })
  return impair
}

/** Registers `worker-hook.js` in every frame, or removes it. */
export const setWorkerScript = (on: boolean) => setScript(WORKER_SCRIPT_ID, 'worker-hook.js', on)

export const workerScriptRegistered = async () =>
  (await browser.scripting.getRegisteredContentScripts({ ids: [WORKER_SCRIPT_ID] })).length > 0

/** Registers a MAIN-world script that runs first in every new document, or removes it; whether it was registered. */
async function setScript(id: string, file: 'impair-flag.js' | 'worker-hook.js', on: boolean): Promise<boolean> {
  const registered = await browser.scripting.getRegisteredContentScripts({ ids: [id] })
  if (on && registered.length === 0) {
    await browser.scripting.registerContentScripts([
      {
        id,
        js: [file],
        matches: ['<all_urls>'],
        allFrames: true,
        matchOriginAsFallback: true,
        runAt: 'document_start',
        world: 'MAIN',
        persistAcrossSessions: false,
      },
    ])
  } else if (!on && registered.length > 0) {
    await browser.scripting.unregisterContentScripts({ ids: [id] })
  }
  return registered.length > 0
}

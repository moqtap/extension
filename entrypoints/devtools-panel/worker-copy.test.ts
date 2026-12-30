import { describe, expect, it } from 'vitest'
import type { TabWorkers } from '@/src/workers/messages'
import { failedNotice, listedNotice, passedNotice, workerCount } from './worker-copy'

const W: TabWorkers = { late: false, created: 0, failed: 0, urls: [], listed: 0, passed: 0 }

describe('worker notices', () => {
  it('are quiet when there is nothing to say', () => {
    for (const w of [null, W]) {
      expect([failedNotice(w), listedNotice(w), passedNotice(w), workerCount(w)]).toEqual([null, null, null, null])
    }
  })

  it('count the workers, unless some may be unknown', () => {
    expect(workerCount({ ...W, created: 1 })).toBe('This page created 1 worker.')
    expect(workerCount({ ...W, created: 3 })).toBe('This page created 3 workers.')
    expect(workerCount({ ...W, created: 3, late: true })).toBeNull()
  })

  it('name the workers the hook failed in', () => {
    expect(failedNotice({ ...W, created: 1, failed: 1, urls: ['https://a.example/w.js'] })).toBe(
      "The extension can't see into the worker this page created: https://a.example/w.js. Its connections aren't shown.",
    )
    expect(failedNotice({ ...W, created: 5, failed: 3, urls: ['a', 'b'] })).toBe(
      "The extension can't see into 3 of the 5 workers this page created: a, b, 1 more. Their connections aren't shown.",
    )
  })

  it('say which workers were made while the panel was closed', () => {
    expect(passedNotice({ ...W, created: 2, passed: 1 })).toBe(
      "This page created 1 worker while the panel was closed. Its connections aren't shown.",
    )
    expect(passedNotice({ ...W, created: 2, passed: 2 })).toBe(
      "This page created 2 workers while the panel was closed. Their connections aren't shown.",
    )
  })

  it('say why workers of a listed site are left alone', () => {
    expect(listedNotice({ ...W, created: 2, listed: 2 })).toBe(
      "The extension left 2 workers alone because the site is in Worker exclusions in Settings. Their connections aren't shown.",
    )
  })
})

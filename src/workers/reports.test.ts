import { describe, expect, it } from 'vitest'
import type { WorkersMsg } from './messages'
import { TabReports } from './reports'

const msg = (created: number, more: Partial<WorkersMsg> = {}): WorkersMsg => ({
  type: 'workers', hooked: true, created, failed: 0, urls: [], listed: 0, passed: 0, ...more,
})

describe('TabReports', () => {
  it('says nothing before the hook is registered: a reload would not help', () => {
    const r = new TabReports()
    r.report(1, 0, msg(0, { hooked: false }))
    expect(r.view(1, false)).toBeNull()
    expect(r.view(1, true)).toMatchObject({ late: true })
    expect(r.view(2, true)).toBeNull()
  })

  it('keeps what a removed or navigated frame did', () => {
    const r = new TabReports()
    r.report(1, 0, msg(1))
    r.report(1, 5, msg(2, { failed: 1, urls: ['a'] }))
    r.documentGone(1, 5)
    r.documentGone(1, 5)
    expect(r.view(1, true)).toMatchObject({ late: false, created: 3, failed: 1, urls: ['a'] })
    r.report(1, 5, msg(4))
    r.documentGone(1, 5)
    r.report(1, 6, msg(1))
    expect(r.view(1, true)).toMatchObject({ created: 8, failed: 1 })
  })

  it('starts over with the page', () => {
    const r = new TabReports()
    r.report(1, 0, msg(1))
    r.report(1, 5, msg(2))
    r.report(2, 0, msg(7))
    r.documentGone(1, 0)
    r.documentGone(1, 5)
    r.report(1, 0, msg(1))
    expect(r.view(1, true)).toMatchObject({ created: 1 })
    r.forget(1)
    expect([r.view(1, true), r.view(2, true)?.created]).toEqual([null, 7])
  })
})

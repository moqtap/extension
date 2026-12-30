import { describe, expect, it } from 'vitest'
import { MAX_NAMED, readWorkersMsg, tabWorkers, type WorkersMsg } from './messages'

const OK: WorkersMsg = { type: 'workers', hooked: true, created: 2, failed: 1, urls: ['https://a.example/w.js'], listed: 0, passed: 1 }

describe('readWorkersMsg', () => {
  it('takes a report', () => {
    expect(readWorkersMsg(OK)).toEqual(OK)
  })

  it.each([
    ['a negative count', { created: -1 }],
    ['a fraction', { failed: 0.5 }],
    ['a huge count', { listed: 1e9 }],
    ['no flag', { hooked: 'yes' }],
    ['no list', { urls: 'x' }],
    ['a missing count', { passed: undefined }],
  ])('refuses %s', (_, bad) => {
    expect(readWorkersMsg({ ...OK, ...bad })).toBeNull()
  })

  it('bounds what a page can send', () => {
    const m = readWorkersMsg({ ...OK, urls: [1, ...Array(50).fill('x'.repeat(9_999))] })!
    expect(m.urls).toHaveLength(MAX_NAMED)
    expect(m.urls[0]).toHaveLength(2_048)
  })
})

describe('tabWorkers', () => {
  it('is null until a document reports', () => {
    expect(tabWorkers([])).toBeNull()
  })

  it('adds the documents up, late when one lacks the hook', () => {
    expect(tabWorkers([OK, OK])).toEqual({ late: false, created: 4, failed: 2, urls: [...OK.urls, ...OK.urls], listed: 0, passed: 2 })
    expect(tabWorkers([OK, { ...OK, hooked: false }])!.late).toBe(true)
  })
})

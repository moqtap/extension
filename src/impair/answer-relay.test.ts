import { describe, expect, it } from 'vitest'
import { AnswerRelay } from './answer-relay'
import type { TabAnswer } from './messages'

const OFF: TabAnswer = { on: false, route: null }
const ON: TabAnswer = { on: true, route: null }

describe('AnswerRelay', () => {
  it('tells a page nothing when no profile is set', () => {
    const r = new AnswerRelay()
    expect(r.needed(OFF, false)).toBe(false)
    expect(r.needed(OFF, false)).toBe(false)
  })

  it('answers a page that may be waiting', () => {
    expect(new AnswerRelay().needed(OFF, true)).toBe(true)
  })

  it('tells a page that had a profile when it goes', () => {
    const r = new AnswerRelay()
    expect(r.needed(ON, false)).toBe(true)
    expect(r.needed(OFF, false)).toBe(true)
    expect(r.needed(OFF, false)).toBe(false)
  })
})

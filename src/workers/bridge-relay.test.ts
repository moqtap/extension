import { describe, expect, it } from 'vitest'
import { WorkerRelay } from './bridge-relay'

const ALONE = { source: 'moqtap-stand-down' }
const LISTED = { source: 'moqtap-exclusions', excluded: true } as const

function setup() {
  const posted: object[] = []
  return { posted, relay: new WorkerRelay((m) => posted.push(m)) }
}

describe('WorkerRelay', () => {
  it('posts nothing to a page without the hook', () => {
    const { posted, relay } = setup()
    relay.standDown()
    relay.listed(LISTED)
    relay.activate()
    relay.standDown()
    expect(posted).toEqual([])
  })

  it('tells a hooked page whichever comes first', () => {
    const a = setup()
    a.relay.hook()
    a.relay.listed(LISTED)
    a.relay.standDown()
    expect(a.posted).toEqual([LISTED, ALONE])
    const b = setup()
    b.relay.standDown()
    b.relay.listed(LISTED)
    b.relay.hook()
    expect(b.posted).toEqual([LISTED, ALONE])
  })

  it('says it once, and again after a panel was open', () => {
    const { posted, relay } = setup()
    relay.hook()
    relay.standDown()
    relay.standDown()
    expect(posted).toEqual([ALONE])
    relay.activate()
    relay.standDown()
    expect(posted).toEqual([ALONE, ALONE])
  })
})

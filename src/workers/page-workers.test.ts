import { describe, expect, it } from 'vitest'
import { MAX_NAMED, type WorkersMsg } from './messages'
import { PageWorkers } from './page-workers'

function setup() {
  const posted: WorkersMsg[] = []
  const queue: (() => void)[] = []
  const page = new PageWorkers((m) => posted.push(m), (fn) => queue.push(fn))
  const last = () => {
    for (const fn of queue.splice(0)) fn()
    return posted.at(-1)
  }
  return { page, posted, last }
}

describe('PageWorkers', () => {
  it('posts nothing in a page nobody inspects', () => {
    const { page, last } = setup()
    page.hook()
    page.add()
    page.addFailed('https://a.example/w.js')
    expect(last()).toBeUndefined()
  })

  it('says that a document lacks the hook, and says it again after a reconnect', () => {
    const { page, posted, last } = setup()
    page.activate()
    expect(last()).toMatchObject({ hooked: false, created: 0 })
    page.activate()
    last()
    expect(posted).toHaveLength(2)
  })

  it('reports workers made before the panel, and later ones, once per task', () => {
    const { page, posted, last } = setup()
    expect(page.hook()).toBe(true)
    expect(page.hook()).toBe(false)
    page.add()
    page.activate()
    expect(last()).toMatchObject({ hooked: true, created: 1 })
    page.add()
    page.add()
    expect(last()).toMatchObject({ created: 3 })
    expect(posted).toHaveLength(2)
  })

  it('passes workers through only while standing down, and counts those', () => {
    const { page, last } = setup()
    page.hook()
    expect(page.passes()).toBe(false)
    page.standDown()
    page.activate()
    expect(last()).toMatchObject({ hooked: true })
    page.standDown()
    expect(page.passes()).toBe(true)
    page.addPassed()
    page.activate()
    expect(page.passes()).toBe(false)
    expect(last()).toMatchObject({ hooked: true, created: 1, passed: 1 })
  })

  it('stops reporting once the panel closes', () => {
    const { page, last, posted } = setup()
    page.hook()
    page.activate()
    last()
    page.standDown()
    page.add()
    last()
    expect(posted).toHaveLength(1)
  })

  it('takes a failure back once', () => {
    const { page, last } = setup()
    page.hook()
    page.activate()
    const uncount = page.addFailed('https://a.example/a.js')
    page.addFailed('https://a.example/b.js')
    uncount()
    uncount()
    expect(last()).toMatchObject({ failed: 1, urls: ['https://a.example/b.js'] })
  })

  it('names the first failed workers and counts the rest', () => {
    const { page, last } = setup()
    page.hook()
    page.activate()
    for (let i = 0; i < MAX_NAMED + 2; i++) page.addFailed(`https://a.example/${i}.js`)
    page.addListed()
    expect(last()).toMatchObject({ failed: MAX_NAMED + 2, listed: 1 })
    expect(last()!.urls).toHaveLength(MAX_NAMED)
  })
})

import { expect, it } from 'vitest'
import { PageWorkers } from './page-workers'

it('hooks a document once, and passes workers through only while standing down', () => {
  const page = new PageWorkers()
  expect([page.hook(), page.hook()]).toEqual([true, false])
  expect(page.passes()).toBe(false)
  page.standDown()
  expect(page.passes()).toBe(true)
  page.activate()
  expect(page.passes()).toBe(false)
})

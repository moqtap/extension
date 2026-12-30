import { describe, expect, it } from 'vitest'
import { sentData } from './share-trace'

describe('sentData', () => {
  it('names payloads and tokens only when they are included', () => {
    const base = "the relay's address, stream and datagram details"
    expect(sentData({ payloads: false, auth: false })).toBe(`${base} and control messages`)
    expect(sentData({ payloads: true, auth: false })).toBe(`${base}, control messages and object payloads`)
    expect(sentData({ payloads: false, auth: true })).toBe(`${base}, control messages and authorization tokens`)
    expect(sentData({ payloads: true, auth: true })).toBe(
      `${base}, control messages, object payloads and authorization tokens`,
    )
  })
})

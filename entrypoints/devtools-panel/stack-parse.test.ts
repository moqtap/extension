import { describe, expect, it } from 'vitest'
import { parseStack } from './stack-parse'

const frames = (stack: string) =>
  parseStack(stack).map((g) => [g.isAsync, ...g.frames.map((f) => `${f.functionName} ${f.url} ${f.line}:${f.column}`)])

describe('parseStack', () => {
  it('reads a Firefox stack, without our own frames', () => {
    const stack = [
      'Q/u.getWriter/p.write@<anonymous code>:1:16386',
      'sendSetup@https://player.example/app.js:10:5',
      '@https://player.example/app.js?v=a@2:20:7',
      'async*start@https://player.example/app.js:30:9',
      'setTimeout handler*boot@https://player.example/app.js:40:1',
      '',
    ].join('\n')
    expect(frames(stack)).toEqual([
      [
        false,
        'sendSetup https://player.example/app.js 10:5',
        '(anonymous) https://player.example/app.js?v=a@2 20:7',
      ],
      [true, 'start https://player.example/app.js 30:9'],
      [true, 'boot https://player.example/app.js 40:1'],
    ])
  })

  it('leaves out the script that starts a worker', () => {
    const blob = 'blob:https://player.example/cfac9291'
    const stack = [
      `__moqtapWrapWritable/ws.getWriter/writer.write@${blob}:238:37`,
      'sendMax@https://player.example/w.js:5:12',
      'setTimeout handler*start/<@https://player.example/w.js:17:15',
      `async*apply@${blob}:24:51`,
      `@${blob}:451:14`,
      '',
    ].join('\n')
    expect(frames(stack)).toEqual([
      [false, 'sendMax https://player.example/w.js 5:12'],
      [true, 'start/< https://player.example/w.js 17:15'],
    ])
  })

  it('reads a Chrome stack, without our own frames', () => {
    const stack = [
      'Error',
      '    at Object.write (chrome-extension://abc/content-scripts/content.js:12:3456)',
      '    at sendSetup (https://player.example/app.js:10:5)',
      '    at async start (https://player.example/app.js:30:9)',
    ].join('\n')
    expect(frames(stack)).toEqual([
      [false, 'sendSetup https://player.example/app.js 10:5'],
      [true, 'start https://player.example/app.js 30:9'],
    ])
  })
})

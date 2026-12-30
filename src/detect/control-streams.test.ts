/**
 * Tests for control-plane stream recognition.
 *
 * These matter because the shape of the control plane changed twice in the
 * draft series and we have no draft-17+ relay to test against: the wire ids
 * come from the codec's own per-draft maps, so a draft that renumbers its
 * messages fails here rather than silently in the field.
 */

import { describe, it, expect } from 'vitest'
import {
  classifyStreamOpener,
  hasRequestStreams,
  streamOpeners,
  REQUEST_STREAM_OPENERS,
} from './control-streams'
import { getMessageIdMap } from '../codec/message-ids'
import { encodeVarintForDraft } from '../codec/varint'
import { readStreamHeader } from '@/entrypoints/devtools-panel/stream-framing'
import type { SupportedDraft } from '../types/common'

const ALL_DRAFTS: SupportedDraft[] = [
  '07',
  '08',
  '09',
  '10',
  '11',
  '12',
  '13',
  '14',
  '15',
  '16',
  '17',
  '18',
  '19',
  '20',
  '21',
  '22',
  '23',
]

/**
 * Wire bytes that open a stream with the named message, in the varint encoding
 * that draft actually writes — draft-17 replaced the RFC 9000 one, so encoding
 * these the old way would let the test agree with a decoder that is wrong.
 */
function opener(draft: SupportedDraft, name: string): Uint8Array {
  const id = getMessageIdMap(draft).get(name)
  if (id == null) throw new Error(`draft-${draft} has no message "${name}"`)
  return encodeVarintForDraft(draft, Number(id))
}

describe('hasRequestStreams', () => {
  it('is false through draft-16, true from draft-17', () => {
    // Draft-17 moved requests onto their own bidirectional streams (#1389).
    for (const draft of ALL_DRAFTS) {
      expect(hasRequestStreams(draft)).toBe(Number(draft) >= 17)
    }
  })
})

describe('streamOpeners', () => {
  it('finds a SETUP opener in every draft', () => {
    for (const draft of ALL_DRAFTS) {
      expect(streamOpeners(draft).control.size).toBeGreaterThan(0)
    }
  })

  it('resolves every request opener the draft defines', () => {
    // A rename in a future draft silently shrinks this set and stops request
    // streams being recognised, so pin the expected count per era.
    // Draft-17 §3.3 lists six openers; draft-18 added SUBSCRIBE_TRACKS.
    // Draft-20 §3.3 lists the same seven; PUBLISH_STATE_NOTIFY (0x22) is new
    // but rides an already-open subscription stream and never opens one.
    // Draft-21 §6.3 is that same list renumbered — it restructures draft-20
    // and assigns no code point differently. Draft-22 gives every message type
    // the same code point as draft-21. Draft-23 Section 9, Table 5 marks the
    // same seven "Request, First"; the one it drops, FETCH_OK, never opened a
    // stream.
    const expected: Record<string, number> = {
      '17': 6,
      '18': 7,
      '19': 7,
      '20': 7,
      '21': 7,
      '22': 7,
      '23': 7,
    }
    for (const draft of ALL_DRAFTS.filter(hasRequestStreams)) {
      const map = getMessageIdMap(draft)
      const found = REQUEST_STREAM_OPENERS.filter((n) => map.get(n) != null)
      expect(found.length, `draft-${draft} openers: ${found.join()}`).toBe(
        expected[draft],
      )
      expect(streamOpeners(draft).request.size).toBe(expected[draft])
    }
  })

  it('has only SUBSCRIBE_NAMESPACE as a request opener in draft-16, none before', () => {
    for (const draft of ALL_DRAFTS.filter((d) => !hasRequestStreams(d))) {
      const id = getMessageIdMap(draft).get('subscribe_namespace')
      expect([...streamOpeners(draft).request], draft).toEqual(draft === '16' ? [Number(id)] : [])
    }
  })

  it('keeps control and request openers disjoint', () => {
    for (const draft of ALL_DRAFTS) {
      const { control, request } = streamOpeners(draft)
      for (const id of request) expect(control.has(id)).toBe(false)
    }
  })
})

describe('classifyStreamOpener', () => {
  it('recognises the SETUP that opens a control stream, every draft', () => {
    for (const draft of ALL_DRAFTS) {
      const names = ['setup', 'client_setup'].filter(
        (n) => getMessageIdMap(draft).get(n) != null,
      )
      for (const name of names) {
        expect(
          classifyStreamOpener(opener(draft, name), draft, !hasRequestStreams(draft)),
          `draft-${draft} ${name}`,
        ).toBe('control')
      }
    }
  })

  it('recognises each request opener in the draft-17+ era', () => {
    for (const draft of ALL_DRAFTS.filter(hasRequestStreams)) {
      const defined = REQUEST_STREAM_OPENERS.filter(
        (n) => getMessageIdMap(draft).get(n) != null,
      )
      for (const name of defined) {
        expect(
          classifyStreamOpener(opener(draft, name), draft, true),
          `draft-${draft} ${name}`,
        ).toBe('request')
      }
    }
  })

  it('treats data stream types as data', () => {
    // FETCH_HEADER (0x05) and a SUBGROUP_HEADER (0b0XX1XXXX), draft-19 §3.4
    expect(classifyStreamOpener(new Uint8Array([0x05]), '19', false)).toBe('data')
    expect(classifyStreamOpener(new Uint8Array([0x10]), '19', false)).toBe('data')
    expect(classifyStreamOpener(new Uint8Array([0x1f]), '19', false)).toBe('data')
  })

  it('never takes an Annex-B video chunk for control', () => {
    const nal = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x09, 0x10])
    for (const draft of ALL_DRAFTS) {
      for (const bidi of [false, true]) expect(classifyStreamOpener(nal, draft, bidi)).toBe('unknown')
    }
  })

  it('stays pending on an incomplete leading varint', () => {
    // 0xaf opens a two-byte MoQT varint; one byte is not yet a verdict.
    expect(classifyStreamOpener(new Uint8Array([0xaf]), '19', false)).toBe('pending')
    expect(classifyStreamOpener(new Uint8Array(), '19', false)).toBe('pending')
  })

  it('reads the opener with the draft-17+ varint, not RFC 9000', () => {
    // SETUP is 0x2F00, which is `af 00` under MoQT's encoding and `6f 00`
    // under RFC 9000. Reading the wrong way round yields a plausible number
    // rather than an error, so a draft-17+ control stream would be filed as
    // media and never decoded.
    expect(classifyStreamOpener(new Uint8Array([0xaf, 0x00]), '19', false)).toBe(
      'control',
    )
    expect(classifyStreamOpener(new Uint8Array([0x6f, 0x00]), '19', false)).not.toBe(
      'control',
    )
  })

  it('does not treat request openers as request streams before draft-17', () => {
    // Through draft-16 requests ride the control stream, so no stream opens
    // with SUBSCRIBE. Treating one as control-plane would start decoding media
    // as control messages — SUBSCRIBE is 0x03, a plausible first media byte.
    for (const draft of ALL_DRAFTS.filter((d) => !hasRequestStreams(d))) {
      for (const bidi of [false, true]) {
        expect(classifyStreamOpener(opener(draft, 'subscribe'), draft, bidi)).not.toBe('request')
      }
    }
  })

  it('SUBSCRIBE_NAMESPACE moved wire id between draft-17 and draft-18', () => {
    // 0x11 -> 0x50, which is why openers are resolved per draft rather than
    // hardcoded. Cross-applying the ids misclassifies both.
    expect(
      classifyStreamOpener(opener('17', 'subscribe_namespace'), '17', true),
    ).toBe('request')
    expect(
      classifyStreamOpener(opener('19', 'subscribe_namespace'), '19', true),
    ).toBe('request')
    expect(
      classifyStreamOpener(opener('17', 'subscribe_namespace'), '19', true),
    ).not.toBe('request')
  })

  it('does not let draft-20’s PUBLISH_STATE_NOTIFY open a stream', () => {
    // 0x22 is new in draft-20, but §10.10 sends it on a subscription's
    // already-open bidirectional stream and Table 5 does not mark it "First".
    // Admitting it as an opener would start decoding media whose first byte is
    // 0x22 as control messages.
    expect(getMessageIdMap('20').get('publish_state_notify')).toBe(0x22n)
    expect(streamOpeners('20').request.has(0x22)).toBe(false)
    expect(streamOpeners('20').control.has(0x22)).toBe(false)
    expect(classifyStreamOpener(new Uint8Array([0x22]), '20', true)).toBe('unknown')
  })

  it('opens a draft-20 request stream with each of the seven openers', () => {
    for (const name of REQUEST_STREAM_OPENERS) {
      expect(classifyStreamOpener(opener('20', name), '20', true), name).toBe(
        'request',
      )
    }
  })
})

describe('a type means what its direction gives it', () => {
  const at = (draft: SupportedDraft, type: number, bidi: boolean) =>
    classifyStreamOpener(encodeVarintForDraft(draft, type), draft, bidi)
  /** Every type below 0x100 of one verdict, as hex. */
  const types = (draft: SupportedDraft, bidi: boolean, verdict: string) =>
    Array.from({ length: 0x100 }, (_, i) => i).filter((i) => at(draft, i, bidi) === verdict)
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i)

  // Each draft's table of unidirectional streams, and what SUBGROUP_HEADER's own
  // section adds: draft-12 and draft-13 Table 13, draft-15 Table 6,
  // draft-16 Section 10.4.2 (as in draft-17).
  const DATA: [SupportedDraft[], number[]][] = [
    [['07', '08', '09', '10'], [4, 5]],
    [['11'], [5, ...range(0x08, 0x0d)]],
    [['12', '13'], [5, ...range(0x08, 0x0d), ...range(0x10, 0x15), ...range(0x18, 0x1d)]],
    [['14'], [5, ...range(0x10, 0x1d)]],
    [['15'], [5, ...range(0x10, 0x1d), ...range(0x30, 0x35), ...range(0x38, 0x3d)]],
    [['16', '17'], [5, ...range(0x10, 0x1f), ...range(0x30, 0x3f)]],
    [
      ['18', '19', '20', '21', '22', '23'],
      [5, ...range(0x10, 0x1f), ...range(0x30, 0x3f), ...range(0x50, 0x5f), ...range(0x70, 0x7f)],
    ],
  ]
  it.each(DATA.flatMap(([drafts, list]) => drafts.map((d) => [d, list] as const)))(
    'draft-%s: data stream types, on unidirectional streams only',
    (draft, list) => {
      expect(types(draft, false, 'data')).toEqual(list)
      expect(types(draft, false, 'request')).toEqual([])
      expect(types(draft, false, 'control')).toEqual([])
      expect(types(draft, true, 'data')).toEqual([])
    },
  )

  it.each(ALL_DRAFTS)('draft-%s: every type whose header the panel reads is data', (draft) => {
    const fields = [new Uint8Array(24), new Uint8Array(24).fill(1)]
    const read = range(0, 0xff).filter((type) =>
      fields.some(
        (f) =>
          readStreamHeader(new Uint8Array([...encodeVarintForDraft(draft, type), ...f]), draft).state === 'done',
      ),
    )
    // FETCH_HEADER and at least one SUBGROUP_HEADER, so that the check has something to check.
    expect(read).toContain(5)
    expect(read.length).toBeGreaterThan(1)
    expect(read.filter((type) => at(draft, type, false) !== 'data')).toEqual([])
  })

  it('draft-22: 0x1D, 0x50 and 0x51 are subgroups one way and requests the other', () => {
    for (const type of [0x1d, 0x50, 0x51]) {
      expect(at('22', type, false)).toBe('data')
      expect(at('22', type, true)).toBe('request')
    }
  })

  it('draft-16: 0x11 is a subgroup one way and SUBSCRIBE_NAMESPACE the other', () => {
    expect(at('16', 0x11, false)).toBe('data')
    expect(at('16', 0x11, true)).toBe('request')
    expect(at('15', 0x11, true)).toBe('unknown')
  })

  it('SETUP opens a control stream only in its own direction', () => {
    expect(at('22', 0x2f00, true)).toBe('unknown')
    expect(at('16', 0x20, false)).toBe('unknown')
    expect(at('10', 0x40, false)).toBe('unknown')
  })

  it('PADDING is a stream type from draft-18', () => {
    expect(at('17', 0x132b3e28, false)).toBe('unknown')
    for (const draft of ['18', '20', '21', '23'] as const) expect(at(draft, 0x132b3e28, false)).toBe('data')
  })
})

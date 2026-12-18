/**
 * fold-turns.spec.ts — pure folding model coverage (≈20 cases).
 */
import { describe, expect, it } from 'vitest'
import { foldTurns, stepsOf, compact, PREVIEW_MAX } from '../src/trail-model'

interface Ev {
  type: string
  seq: number
  time?: number
  data?: Record<string, unknown>
}

const ev = (type: string, seq: number, data: Record<string, unknown> = {}): Ev => ({ type, seq, data })
const timed = (type: string, seq: number, time: number, data: Record<string, unknown> = {}): Ev => ({ type, seq, time, data })

const user = (seq: number, content: unknown): Ev => ev('user/message', seq, {
  content,
  message: { source: { kind: 'user' } },
})
const assistant = (seq: number, content: unknown): Ev => ev('assistant/message', seq, {
  message: { content },
})
const turnStart = (seq: number, turn: number): Ev => ev('turn/start', seq, { turn })
const turnEnd = (seq: number, turn: number): Ev => ev('turn/end', seq, { turn })
const toolCall = (seq: number, name: string, args = '', callId = `c${seq}`): Ev => ev('tool/call', seq, {
  name,
  ...(args.length > 0 ? { arguments: args } : {}),
  ...(callId !== '' ? { callId } : {}),
})

describe('foldTurns — boundaries', () => {
  it('empty stream → no turns', () => {
    expect(foldTurns([])).toEqual([])
  })

  it('skips null / malformed events', () => {
    const events = [null, 42, 'x', user(1, 'hi'), turnStart(2, 1), turnEnd(3, 1)] as unknown as Ev[]
    const turns = foldTurns(events)
    expect(turns).toHaveLength(1)
    expect(turns[0].inputPreview).toBe('hi')
  })

  it('one full turn: input + tool + output, ordered', () => {
    const turns = foldTurns([
      user(1, 'hello'),
      turnStart(2, 1),
      toolCall(3, 'bash', 'pwd'),
      assistant(4, [{ type: 'text', text: 'done' }]),
      turnEnd(5, 1),
    ])
    expect(turns).toHaveLength(1)
    const turn = turns[0]
    expect(turn.turn).toBe(1)
    expect(turn.status).toBe('done')
    expect(turn.anchorSeq).toBe(1)
    expect(turn.inputPreview).toBe('hello')
    expect(turn.outputPreview).toBe('done')
    expect(turn.items.map((item) => item.kind)).toEqual(['input', 'tool', 'output'])
    // No step/end in this synthetic stream → no native steps (calls are separate).
    expect(turn.stepsCount).toBe(0)
  })

  it('two sequential turns are separated', () => {
    const turns = foldTurns([
      user(1, 'a'), turnStart(2, 1), assistant(3, 'A'), turnEnd(4, 1),
      user(5, 'b'), turnStart(6, 2), assistant(7, 'B'), turnEnd(8, 2),
    ])
    expect(turns).toHaveLength(2)
    expect(turns[0].index).toBe(0)
    expect(turns[1].index).toBe(1)
    expect(turns[1].inputPreview).toBe('b')
    expect(turns[1].outputPreview).toBe('B')
  })

  it('turn identity comes from data.turn numbers, not stream order', () => {
    const turns = foldTurns([
      turnStart(1, 7),
      user(2, 'x'),
      assistant(3, 'ok'),
      turnEnd(4, 7),
    ])
    expect(turns[0].turn).toBe(7)
  })

  it('fallback mode: no turn/start events → user/message boundaries', () => {
    const turns = foldTurns([
      user(1, 'one'),
      assistant(2, 'resp1'),
      user(3, 'two'),
      assistant(4, 'resp2'),
    ])
    expect(turns).toHaveLength(2)
    expect(turns[0].inputPreview).toBe('one')
    expect(turns[1].inputPreview).toBe('two')
  })

  it('fallback mode counts a tool call once; the error row stays a detail row only', () => {
    const turns = foldTurns([
      user(1, 'one'),
      assistant(2, 'resp1'),
      toolCall(3, 'bash', 'npm test'),
      ev('tool/result', 4, { callId: 'c3', error: { name: 'TimeoutError' } }),
    ])
    expect(turns).toHaveLength(1)
    expect(turns[0].stepsCount).toBe(0)
    expect(turns[0].callsCount).toBe(1)
    expect(stepsOf(turns[0])).toHaveLength(2)
    expect(stepsOf(turns[0])[1].kind).toBe('error')
  })
})

describe('foldTurns — fields', () => {
  it('user text from data.content (bare string)', () => {
    const turns = foldTurns([user(1, 'bare string'), turnStart(2, 1), turnEnd(3, 1)])
    expect(turns[0].inputPreview).toBe('bare string')
  })

  it('user text from data.content block array', () => {
    const turns = foldTurns([user(1, [{ type: 'text', text: 'block text' }]), turnStart(2, 1), turnEnd(3, 1)])
    expect(turns[0].inputPreview).toBe('block text')
  })

  it('keeps the WHOLE block-array message for the input row (v0.12.12)', () => {
    const long = `你是 dsh-commander 的实现 agent，工作目录：\n${'补充说明 '.repeat(600)}`
    const turns = foldTurns([user(1, [{ type: 'text', text: long }]), turnStart(2, 1), turnEnd(3, 1)])
    const input = turns[0].items[0]
    expect(input.kind).toBe('input')
    if (input.kind !== 'input') return
    // Real logs carry the text in a block array; the fold used to store the
    // 120-char one-line preview here, so `还有 N 字符` was always 88.
    expect(input.text).toBe(long)
    expect(input.chars).toBe(long.length)
    expect(input.preview).toBe(compact(long))
    expect(input.preview.length).toBeLessThanOrEqual(PREVIEW_MAX)
    // The header preview stays the compacted one-liner.
    expect(turns[0].inputPreview).toBe(compact(long))
  })

  it('uses the wire pre-clip textBytes when the route clipped the message', () => {
    const full = 'x'.repeat(3586)
    const clipped = `${full.slice(0, 2048)}…`
    const turns = foldTurns([
      ev('user/message', 1, {
        content: [{ type: 'text', text: clipped }],
        textBytes: full.length,
        message: { source: { kind: 'user' } },
      }),
      turnStart(2, 1),
      turnEnd(3, 1),
    ])
    const input = turns[0].items[0]
    expect(input.kind).toBe('input')
    if (input.kind !== 'input') return
    expect(input.text).toBe(clipped)
    expect(input.chars).toBe(full.length)
  })

  it('assistant text from data.message.content (block array, last text wins)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      assistant(3, [{ type: 'text', text: 'first' }, { type: 'tool_use', id: 't' }, { type: 'text', text: 'last' }]),
      turnEnd(4, 1),
    ])
    expect(turns[0].outputPreview).toBe('last')
  })

  it('assistant text from bare string content', () => {
    const turns = foldTurns([user(1, 'x'), turnStart(2, 1), assistant(3, 'plain'), turnEnd(4, 1)])
    expect(turns[0].outputPreview).toBe('plain')
  })

  it('callId from data.callId and from data.message.source.callId', () => {
    const viaDirect = foldTurns([user(1, 'x'), turnStart(2, 1), toolCall(3, 'read', '', 'direct-id'), turnEnd(4, 1)])
    expect(stepsOf(viaDirect[0])[0].callId).toBe('direct-id')
    const viaSource = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      ev('tool/call', 3, { name: 'read', message: { source: { callId: 'nested-id' } } }),
      turnEnd(4, 1),
    ])
    expect(stepsOf(viaSource[0])[0].callId).toBe('nested-id')
  })

  it('preview truncation at PREVIEW_MAX with ellipsis', () => {
    const long = 'x'.repeat(300)
    const turns = foldTurns([user(1, long), turnStart(2, 1), turnEnd(3, 1)])
    expect(turns[0].inputPreview.endsWith('…')).toBe(true)
    expect(turns[0].inputPreview.length).toBeLessThan(130)
    expect(compact(long)).toBe(turns[0].inputPreview)
  })
})

describe('foldTurns — tool steps', () => {
  it('consecutive tool/call steps stay flat (one row each)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      toolCall(3, 'bash'), toolCall(4, 'bash'), toolCall(5, 'read'),
      turnEnd(6, 1),
    ])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'tool', 'tool', 'tool'])
    // Native steps come from step/end events, not from the number of tool rows.
    expect(turns[0].stepsCount).toBe(0)
    expect(turns[0].callsCount).toBe(3)
  })

  it('single tool/call stays a plain row', () => {
    const turns = foldTurns([user(1, 'x'), turnStart(2, 1), toolCall(3, 'bash'), turnEnd(4, 1)])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'tool'])
  })

  it('an assistant output keeps tools flat around it', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      toolCall(3, 'a'), toolCall(4, 'b'), assistant(5, 'mid'), toolCall(6, 'c'),
      turnEnd(7, 1),
    ])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'tool', 'tool', 'output', 'tool'])
  })

  it('a tool/result error produces an error step (flat)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      toolCall(3, 'a'), toolCall(4, 'b'),
      ev('tool/result', 5, { callId: 'c4', error: { name: 'TimeoutError', code: 'ETIMEDOUT' } }),
      toolCall(6, 'c'),
      turnEnd(7, 1),
    ])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'tool', 'tool', 'tool', 'tool'])
    const steps = stepsOf(turns[0])
    expect(steps[2].kind).toBe('error')
    expect(steps[2].error).toContain('TimeoutError')
    expect(steps[2].error).toContain('ETIMEDOUT')
    expect(turns[0].hasError).toBe(true)
    expect(turns[0].status).toBe('error')
  })

  it('compaction/summary appears as a checkpoint row', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      ev('compaction/summary', 3, { summary: [{ type: 'text', text: 'earlier context' }] }),
      turnEnd(4, 1),
    ])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'compaction'])
  })

  it('compaction stats: shadowed tokens + start→summary time roll into the turn (v0.12.18)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      toolCall(3, 'bash', 'pwd'),
      timed('compaction/start', 4, 1_000, { compactionId: 'cp1', turn: 1 }),
      timed('compaction/summary', 5, 3_500, {
        compactionId: 'cp1',
        summary: [{ type: 'text', text: '## Primary Request\n- folded' }],
        shadowedTokenCount: 473_332,
      }),
      timed('compaction/end', 6, 3_501, { compactionId: 'cp1', turn: 1 }),
      turnEnd(7, 1),
    ])
    const turn = turns[0]
    // DSH logs these two fields on the summary: the shadowed surface's
    // heuristic tokens and (via the paired start) the compaction wall time.
    expect(turn.compactions).toBe(1)
    expect(turn.compactionTokens).toBe(473_332)
    expect(turn.compactionMs).toBe(2_500)
    const item = turn.items.find((entry) => entry.kind === 'compaction')
    expect(item).toMatchObject({ tokens: 473_332, ms: 2_500, compactionId: 'cp1' })
  })

  it('a compaction between turns is folded into the turn it just summarized (v0.12.18)', () => {
    const turns = foldTurns([
      user(1, 'a'), turnStart(2, 1), turnEnd(3, 1),
      timed('compaction/start', 4, 1_000, { compactionId: 'cp1' }),
      timed('compaction/summary', 5, 2_000, {
        compactionId: 'cp1',
        summary: [{ type: 'text', text: 'folded earlier context' }],
        shadowedTokenCount: 1_500,
      }),
      timed('compaction/end', 6, 2_001, { compactionId: 'cp1' }),
      user(7, 'b'), turnStart(8, 2), turnEnd(9, 2),
    ])
    // A manual /compact (standalone bracket, start turn = null) still shows on
    // the turn whose history it folded, so row and badge agree.
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'compaction'])
    expect(turns[0].compactions).toBe(1)
    expect(turns[0].compactionTokens).toBe(1_500)
    expect(turns[0].compactionMs).toBe(1_000)
    expect(turns[1].compactions).toBe(0)
  })

  it('a compaction row without stats fields still counts, with 0 savings/time (old logs)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      ev('compaction/summary', 3, { summary: [{ type: 'text', text: 'older host' }] }),
      turnEnd(4, 1),
    ])
    expect(turns[0].compactions).toBe(1)
    expect(turns[0].compactionTokens).toBe(0)
    expect(turns[0].compactionMs).toBe(0)
  })

  it('command/run is ignored', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      ev('command/run', 3, { args: '/plan' }),
      assistant(4, 'plan'),
      turnEnd(5, 1),
    ])
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'output'])
  })

  it('a successful tool/result attaches its content to the tool step', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      toolCall(3, 'bash', 'pwd', 'c3'),
      ev('tool/result', 4, { callId: 'c3', content: [{ type: 'text', text: 'ok' }] }),
      turnEnd(5, 1),
    ])
    const steps = stepsOf(turns[0])
    expect(steps).toHaveLength(1)
    expect(steps[0].result?.text).toBe('ok')
    expect(steps[0].result?.isError).toBe(false)
  })

  it('a tool/result with no matching call becomes an orphan placeholder (not a call/step)', () => {
    const turns = foldTurns([
      user(1, 'x'), turnStart(2, 1),
      ev('tool/result', 3, { callId: 'missing', content: [{ type: 'text', text: 'body' }] }),
      turnEnd(4, 1),
    ])
    expect(turns[0].stepsCount).toBe(0)
    expect(turns[0].callsCount).toBe(0)
    const step = stepsOf(turns[0])[0]
    expect(step.orphan).toBe(true)
    expect(step.result?.text).toBe('body')
  })
})

describe('foldTurns — pending and status', () => {
  it('a user message before the first turn/start attaches to that turn', () => {
    const turns = foldTurns([user(1, 'early'), turnStart(2, 1), assistant(3, 'ok'), turnEnd(4, 1)])
    expect(turns).toHaveLength(1)
    expect(turns[0].inputPreview).toBe('early')
    expect(turns[0].items[0].kind).toBe('input')
  })

  it('a trailing user message with no turn becomes its own turn', () => {
    const turns = foldTurns([user(1, 'solo')])
    expect(turns).toHaveLength(1)
    expect(turns[0].turn).toBeNull()
    expect(turns[0].inputPreview).toBe('solo')
  })

  it('status running when turn/end is missing; pending when empty', () => {
    const running = foldTurns([user(1, 'x'), turnStart(2, 1), toolCall(3, 'bash')])
    expect(running[0].status).toBe('running')
    const pending = foldTurns([turnStart(1, 1)])
    expect(pending[0].status).toBe('pending')
  })

  it('context (system-reminder) messages become context rows, still counted', () => {
    const turns = foldTurns([
      user(1, 'real input'),
      turnStart(2, 1),
      ev('user/message', 3, { content: 'injected reminder', message: { source: { kind: 'context' } } }),
      ev('user/message', 4, { content: 'another reminder', message: { source: { kind: 'context' } } }),
      turnEnd(5, 1),
    ])
    expect(turns[0].inputPreview).toBe('real input')
    expect(turns[0].items.map((item) => item.kind)).toEqual(['input', 'context', 'context'])
    expect(turns[0].contextCount).toBe(2)
    const first = turns[0].items[1]
    expect(first.kind).toBe('context')
    if (first.kind !== 'context') throw new Error('expected a context item')
    expect(first.source).toBe('context')
    expect(first.label).toBe('context')
    expect(first.form).toBeNull()
    expect(first.summary).toBe('injected reminder')
    expect(first.sections).toEqual([])
    expect(first.text).toBe('injected reminder')
  })

  it('a snapshot injection keeps its producer label, form and named sections (v0.10.46)', () => {
    const line = 'Time sampled while preparing turn 1, step 1: 2026-11-13T16:38:48+08:00[Asia/Shanghai]'
    const text = `${line}\nBrowser time zone for this request: Asia/Shanghai.`
    const turns = foldTurns([
      user(1, 'go'),
      turnStart(2, 1),
      ev('user/message', 3, {
        content: [{ type: 'text', text }],
        source: {
          kind: 'time-context',
          form: 'snapshot',
          sections: [{ name: 'time-context', text }],
        },
      }),
      turnEnd(4, 1),
    ])
    const item = turns[0].items[1]
    expect(item.kind).toBe('context')
    if (item.kind !== 'context') throw new Error('expected a context item')
    expect(item.source).toBe('time-context')
    expect(item.label).toBe('time-context')
    expect(item.form).toBe('snapshot')
    // The folded row shows the first line, not the whole model-facing block.
    expect(item.summary).toBe(line)
    expect(item.sections).toHaveLength(1)
    expect(item.sections[0].name).toBe('time-context')
    expect(item.sections[0].text).toBe(text)
    expect(item.text).toBe(text)
  })

  it('a skill invocation names the skill, not the generic kind (v0.10.46)', () => {
    const turns = foldTurns([
      user(1, 'go'),
      turnStart(2, 1),
      ev('user/message', 3, { content: 'skill body', source: { kind: 'skill-invocation', name: 'figma-workbench' } }),
      turnEnd(4, 1),
    ])
    const item = turns[0].items[1]
    expect(item.kind).toBe('context')
    if (item.kind !== 'context') throw new Error('expected a context item')
    expect(item.source).toBe('skill-invocation')
    expect(item.label).toBe('figma-workbench')
  })
})

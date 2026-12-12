import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

/** $.ui.status に渡された文字を順に記録する（ここに置いた hook がエンジンの代わり） */
function recordStatus(on: On): (string | undefined)[] {
  const seen: (string | undefined)[] = []
  on('ui.status', (_, e) => {
    seen.push(e.text)
    return { value: undefined }
  })
  return seen
}

test('起動すると入力待ち、ターンの間は作業中、終わると入力待ち', async ($, on) => {
  const seen = recordStatus(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: '' }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(seen.at(-1)).toBe('[nagaya:idle]')

  await $.turn.start({ text: 'hi', turnId: 't1' })
  expect(seen.at(-1)).toBe('[nagaya:working]')

  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '', durationMs: 1, isAborted: false })
  expect(seen.at(-1)).toBe('[nagaya:idle]')
})

test('サブエージェントのターンはメインの状態を変えない', async ($, on) => {
  const seen = recordStatus(on)
  on('turn.start', () => ({ turnId: 't2' }))
  on('turn.complete', () => ({ text: '' }))

  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'a1' })
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: '', durationMs: 1, isAborted: false, agentId: 'a1' })
  expect(seen).toEqual([])
})

test('AskUserQuestion の間は回答待ち、答えたら作業中に戻る', async ($, on) => {
  const seen = recordStatus(on)
  let during: string | undefined
  on('tool.call', () => {
    during = seen.at(-1)
    return { result: {} }
  })

  await $.tool.call({ tool: 'AskUserQuestion', questions: [] })
  expect(during).toBe('[nagaya:blocked]')
  expect(seen.at(-1)).toBe('[nagaya:working]')
})

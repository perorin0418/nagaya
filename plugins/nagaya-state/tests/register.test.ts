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

/** $.agent.list() の答えを差し替える（ここに置いた hook がエンジンの代わり） */
function stubAgents(on: On, list: () => { id: string; status: string }[]): void {
  on('agent.list', () => ({ value: list() as never }))
}

test('サブエージェントが動いている間は、メインのターンが終わっても作業中', async ($, on) => {
  const seen = recordStatus(on)
  stubAgents(on, () => [{ id: 'a1', status: 'running' }])
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: '' }))

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '', durationMs: 1, isAborted: false })
  expect(seen.at(-1)).toBe('[nagaya:working]')

  // 最後のサブエージェントが終わったら入力待ち（終わる本人は list でまだ running）
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: '', durationMs: 1, isAborted: false, agentId: 'a1' })
  expect(seen.at(-1)).toBe('[nagaya:idle]')
})

test('メインのターン中にサブエージェントが終わっても、作業中のまま', async ($, on) => {
  const seen = recordStatus(on)
  stubAgents(on, () => [{ id: 'a1', status: 'running' }])
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: '' }))

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({ turnId: 't2', reason: 'answer', answer: '', durationMs: 1, isAborted: false, agentId: 'a1' })
  expect(seen.at(-1)).toBe('[nagaya:working]')
})

test('メッセージ待ちのチームメイト（idle）は、動いているとみなさない', async ($, on) => {
  const seen = recordStatus(on)
  stubAgents(on, () => [{ id: 'tm', status: 'idle' }])
  on('turn.start', () => ({ turnId: 't1' }))
  on('turn.complete', () => ({ text: '' }))

  await $.turn.start({ text: 'hi', turnId: 't1' })
  await $.turn.complete({ turnId: 't1', reason: 'answer', answer: '', durationMs: 1, isAborted: false })
  expect(seen.at(-1)).toBe('[nagaya:idle]')
})

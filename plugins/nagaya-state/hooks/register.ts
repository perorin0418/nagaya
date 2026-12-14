import type { AgentInfo, EngineInterface, Register } from 'claude-code'

/**
 * Claude Code の状態を、ステータスライン（入力欄の下）に `[nagaya:<状態>]` と書く。
 * nagaya の判定ルール（rules/claude.json）がこの文字を読む。
 *
 * - working: メインのターンが始まった（turn.start）。
 *            メインのターンが終わっても、サブエージェントが動いている間は working のまま
 * - idle:    メインのターンが終わり、動いているサブエージェントもない（中断・エラーで終わったときも）
 * - blocked: AskUserQuestion の質問に答えるのを待っている
 *
 * 許可の確認待ちは mod からは分からない（確認の画面はエンジンだけが描き、知らせるイベントがない）。
 * その間も `[nagaya:working]` のままなので、nagaya は画面の選択肢の行で blocked を判定する（ルールの順で選択肢が先）。
 */
const mark = (state: 'working' | 'idle' | 'blocked') => `[nagaya:${state}]`

/** 動いているとみなすエージェントの状態（idle はメッセージ待ちのチームメイトなので含めない） */
const ACTIVE: ReadonlySet<AgentInfo['status']> = new Set(['pending', 'running', 'waiting'])

/** except 以外に動いているサブエージェントがあるか */
async function hasActiveAgent($: EngineInterface, except?: string): Promise<boolean> {
  try {
    const agents = await $.agent.list()
    return agents.some((a) => a.id !== except && ACTIVE.has(a.status))
  } catch {
    return false // 一覧を取れないときは、いないとみなす（working のまま残さない）
  }
}

export const register: Register = (on) => {
  // メインのターンは終わったが、サブエージェントが動いているので working にしているか。
  // モジュールの変数なので、mod の再読み込みで false に戻る
  let heldForAgents = false

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (e.isInteractive) $.ui.status(mark('idle'))
    return r
  })

  // サブエージェントのターン（agentId あり）は、メインの状態を working にしない
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      heldForAgents = false
      $.ui.status(mark('working'))
    }
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) {
      // バックグラウンドのサブエージェントに任せてメインが止まったときは、working のまま
      heldForAgents = await hasActiveAgent($)
      $.ui.status(mark(heldForAgents ? 'working' : 'idle'))
    } else if (heldForAgents && !(await hasActiveAgent($, e.agentId))) {
      // メインが止まっている間に、最後のサブエージェントが終わった
      heldForAgents = false
      $.ui.status(mark('idle'))
    }
    return r
  })

  on('tool.call', { tool: 'AskUserQuestion' }, async ($, e, next) => {
    $.ui.status(mark('blocked'))
    try {
      return await next(e)
    } finally {
      $.ui.status(mark('working'))
    }
  }).catch(($, e, next) => next(e)) // 状態を書けなくても、質問そのものは止めない
}

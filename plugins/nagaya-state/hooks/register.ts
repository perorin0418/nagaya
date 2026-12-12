import type { Register } from 'claude-code'

/**
 * Claude Code の状態を、ステータスライン（入力欄の下）に `[nagaya:<状態>]` と書く。
 * nagaya の判定ルール（rules/claude.json）がこの文字を読む。
 *
 * - working: メインのターンが始まった（turn.start）
 * - idle:    メインのターンが終わった（turn.complete。中断・エラーで終わったときも）
 * - blocked: AskUserQuestion の質問に答えるのを待っている
 *
 * 許可の確認待ちは mod からは分からない（確認の画面はエンジンだけが描き、知らせるイベントがない）。
 * その間も `[nagaya:working]` のままなので、nagaya は画面の選択肢の行で blocked を判定する（ルールの順で選択肢が先）。
 */
const mark = (state: 'working' | 'idle' | 'blocked') => `[nagaya:${state}]`

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (e.isInteractive) $.ui.status(mark('idle'))
    return r
  })

  // サブエージェントのターン（agentId あり）は、メインの状態を変えない
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) $.ui.status(mark('working'))
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) $.ui.status(mark('idle'))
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

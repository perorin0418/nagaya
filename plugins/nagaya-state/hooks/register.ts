import type { AgentInfo, EngineInterface, Register } from 'claude-code'

/**
 * Claude Code の状態を、ステータスライン（入力欄の下）に `[nagaya:<状態>]` と書く。
 * nagaya の判定ルール（rules/claude.json）がこの文字を読む。
 *
 * - working: メインのターンが始まった（turn.start）。
 *            メインのターンが終わっても、バックグラウンドの作業（サブエージェント・シェル・モニター・
 *            ワークフロー）が動いている間は working のまま。終われば Claude Code が自分で続きを始めるので、
 *            人が答える必要はない
 * - idle:    メインのターンが終わり、動いているバックグラウンドの作業もない（中断・エラーで終わったときも）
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

/**
 * メインの状態の覚え書き。モジュールの変数なので、mod の再読み込みで初期値に戻る
 */
const main = {
  /** メインのターンが終わったか（turn.complete）。turn.start で false に戻す */
  done: false,
  /** メインのターンは終わったが、バックグラウンドの作業が動いているので working にしているか */
  held: false,
  /**
   * 直近の Stop フックが知らせた、動いているバックグラウンドの作業（サブエージェント以外）があるか。
   * サブエージェントは $.agent.list() で見るので、ここには数えない
   */
  otherBackground: false,
}

/** メインのターンが終わった後の印を書く（exceptAgent: 終わったばかりで、一覧ではまだ動いているサブエージェント） */
async function settle($: EngineInterface, exceptAgent?: string): Promise<void> {
  main.held = main.otherBackground || (await hasActiveAgent($, exceptAgent))
  $.ui.status(mark(main.held ? 'working' : 'idle'))
}

export const register: Register = (on) => {
  main.done = false
  main.held = false
  main.otherBackground = false

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (e.isInteractive) $.ui.status(mark('idle'))
    return r
  })

  // サブエージェントのターン（agentId あり）は、メインの状態を working にしない
  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      main.done = false
      main.held = false
      main.otherBackground = false
      $.ui.status(mark('working'))
    }
    return next(e)
  })

  // メインが止まるときの Stop フックは、動いているバックグラウンドの作業の一覧（background_tasks）を持つ。
  // turn.complete との前後が決まっていないので、ターンが終わった後に来たときは、ここで印を書き直す
  on('classic.Stop', async ($, e, next) => {
    const r = await next(e)
    main.otherBackground = (e.background_tasks ?? []).some((t) => t.type !== 'subagent')
    if (main.done) await settle($)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) {
      main.done = true
      await settle($)
    } else if (main.held) {
      // メインが止まっている間に、サブエージェントが終わった（終わる本人は一覧でまだ running なので除く）
      await settle($, e.agentId)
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

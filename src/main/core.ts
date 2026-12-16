/**
 * 中継機の本体（Electron 版とコマンド版で共通）。
 * セッションの保存・判定ルール・前回の表示・端末（PTY と画面のない xterm）・ブラウザから呼べる機能・
 * AppSync Events・ローカル接続（LAN）との中継をつなぎ合わせる。画面（トレイ・設定の窓・端末への入出力）は、それぞれの入り口が受け持つ。
 * Electron に依存しない。
 */
import { join } from 'node:path'
import type { FetchLike } from '@shared/remote/cognito'
import type { RemoteStatus, TabConfig } from '@shared/types'
import { ControlApi } from './control/api'
import type { ControlEvent } from './control/protocol'
import { ControlServer } from './control/server'
import { HostApi, type UpdateStatus } from './host/api'
import { HostTerminals } from './host/terminals'
import { logger } from './log'
import { existsSync } from 'node:fs'
import { OyaSupervisor } from './oya'
import { deskSessionParams, deskTab, DESK_SESSION, initOya, oyaEnabled } from '../oya/setup'
import { oyaPaths } from '../oya/files'
import { readOyaConfig, writeDeskConfig } from '../oya/config'
import { chatStamp, listThreads, postUserMessage, readMessages, removeThread } from '../oya/chat'
import { matchLabels } from './control/resolve'
import { defaultShell, PtyManager } from './pty'
import type { WebFiles } from './local/server'
import { RemoteService, type SecretBox } from './remote/service'
import { RulesLoader } from './rules'
import { ScreenStore } from './screens'
import { SessionStore } from './store'
import { resolveFfmpeg, SpeechService } from './speech'

export interface CoreOptions {
  /** 設定・セッション・前回の表示を置くフォルダー */
  dataDir: string
  /** 同梱の判定ルールのフォルダー */
  bundledRules: string
  version: string
  /** ログイン・サイトの設定の取得に使う fetch */
  fetch: FetchLike
  /** 更新のトークン・合言葉を暗号化する仕組み（なければ、そのまま置く） */
  secrets: SecretBox
  /** リモートの接続の状態が変わった */
  onStatus?(s: RemoteStatus): void
  /** タブの状態が変わった（トレイの表示などのため） */
  onTabsChanged?(): void
  /** ブラウザから: 更新できるか */
  updateStatus(): Promise<UpdateStatus>
  /** ブラウザから: 更新して起動し直す（始めたら返す） */
  updateAndRestart(): Promise<{ version: string }>
  /** 操作の窓口（同じ PC のプログラムから操作する通り道）を開くか（既定は開く） */
  control?: boolean
  /** ログ（操作の窓口を開けなかったなど）。なければ src/main/log.ts のログ（[core]）に書く */
  log?(msg: string): void
  /** ローカル接続で配るブラウザ用の画面（dist-web）。なければ null */
  webFiles?(): WebFiles | null
  /** 操作の窓口から知らせを頼まれた（トレイの通知を出すなど） */
  onNotify?(n: { title: string; body: string; session: string | null }): void
  /**
   * 大家デーモン（nagaya-oya）の実行ファイル。あれば、起動したときに設定の場所の oya/ を用意し（初めてなら受付セッションも作る）、
   * 子プロセスとして動かす（docs/oya.md）。
   * 省くか null なら動かさない。操作の窓口を開かないとき（control: false）も動かさない
   */
  oyaExe?: string | null
  /**
   * 選択範囲の読み上げで、音声を MP3 にする同梱の ffmpeg。無いか見つからなければ PATH の ffmpeg、
   * それも無ければ WAV のまま送る
   */
  ffmpegExe?: string | null
}

/** 期限（expiresAt）を過ぎたセッションを確かめる間隔 */
const EXPIRE_CHECK_MS = 15_000

type RemoveReason = 'request' | 'exit' | 'expired' | 'other'

/** 接続の状態の要約（変わったときだけログに書くため） */
function statusSummary(s: RemoteStatus): string {
  const l = s.local
  const local = l.enabled ? `ローカル接続 ${l.running ? `ポート ${l.port}` : `開けていない${l.detail ? `（${l.detail}）` : ''}`}` : 'ローカル接続 閉じている'
  const remote = !s.loggedIn ? 'ログインなし' : !s.enabled ? '受け付けない' : `${s.connection}${s.detail ? `（${s.detail}）` : ''}`
  return `リモート ${remote}・${local}`
}

export function createCore(o: CoreOptions) {
  const log = logger('core')
  const remoteLog = logger('remote')
  const coreLog = (m: string): void => (o.log ? o.log(m) : log.info(m))
  const store = new SessionStore(join(o.dataDir, 'sessions.json'))
  const rules = new RulesLoader(o.bundledRules, join(o.dataDir, 'rules'))
  const screens = new ScreenStore(join(o.dataDir, 'screens'))

  // ---- 端末 ----

  const ptys = new PtyManager(
    (id, data) => terminals.ptyData(id, data),
    (id, exitCode) => terminals.ptyExit(id, exitCode),
  )

  const terminals: HostTerminals = new HostTerminals({
    pty: {
      // 端末の中のプログラムが、自分のセッションとタブを知れるようにする（大家の作業セッションなど。docs/oya.md）
      start: (cfg, cols, rows, reconnect) =>
        ptys.start(cfg, cols, rows, reconnect, { NAGAYA_SESSION_ID: store.tab(cfg.id)?.session.id ?? '', NAGAYA_TAB_ID: cfg.id }),
      write: (id, d) => ptys.write(id, d),
      resize: (id, c, r) => ptys.resize(id, c, r),
      kill: (id) => ptys.kill(id),
    },
    loadSaved: (id) => (store.settings.keepScreen ? screens.load(id) : null),
    onState: (id, state) => {
      remote.tabChanged(id)
      o.onTabsChanged?.()
      const sid = store.tab(id)?.session.id
      if (sid) emit({ type: 'state', session: sid, tab: id, state })
    },
    onConn: (id, info) => {
      if (info.status === 'exited' || info.status === 'running') {
        const t = store.tab(id)
        const name = t ? `${t.session.name} / ${t.tab.name || t.tab.host || 'ローカル'}（${id}）` : id
        log.info(info.status === 'running' ? `タブを起動しました: ${name}` : `タブのプロセスが終わりました: ${name}（終了コード ${info.exitCode ?? '不明'}）`)
      }
      remote.tabChanged(id)
      o.onTabsChanged?.()
      const found = store.tab(id)
      if (!found) return
      emit({ type: 'conn', session: found.session.id, tab: id, conn: info.status, ...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}) })
      if (info.status === 'exited' && found.session.removeOnExit) {
        // 端末の後始末の途中なので、終わってから消す
        const sid = found.session.id
        setTimeout(() => {
          // 終わるときにプロセスを終えたのは、消す理由にしない
          if (stopped) return
          const s = store.get(sid)
          if (s && s.tabs.every((t) => terminals.conn(t.id).status === 'exited')) removeSession(sid, 'exit')
        }, 0)
      }
    },
    onOutput: (id, d) => remote.output(id, d),
    onResize: (id, c, r) => remote.resized(id, c, r),
    onClipboard: (text) => remote.event('clipboard', text),
  })

  /** タブを忘れる（タブ・セッションを消したとき） */
  function forgetTab(tabId: string): void {
    terminals.dispose(tabId)
    screens.remove(tabId)
  }

  // ---- 状態の変化などの知らせ（操作の窓口の watch・wait へ） ----

  const listeners = new Set<(e: ControlEvent) => void>()
  function emit(e: ControlEvent): void {
    for (const cb of [...listeners]) {
      try {
        cb(e)
      } catch {
        // 1 つが失敗しても、ほかには届ける
      }
    }
  }
  function subscribe(cb: (e: ControlEvent) => void): () => void {
    listeners.add(cb)
    return () => listeners.delete(cb)
  }

  /** 消した理由（次の保存で「消えた」を知らせるときに使う） */
  const removeReasons = new Map<string, RemoveReason>()

  /** セッションを消す（タブの表示も忘れる） */
  function removeSession(id: string, reason: RemoveReason): void {
    const s = store.get(id)
    if (!s) return
    removeReasons.set(id, reason)
    log.info(`セッションを消します: ${s.name}（${s.id}、理由 ${reason}）`)
    for (const t of s.tabs) forgetTab(t.id)
    store.remove(id)
  }

  /** 期限を過ぎたセッションを消す */
  function removeExpired(): void {
    const now = Date.now()
    for (const s of store.layout().sessions) if (s.expiresAt !== undefined && s.expiresAt <= now) removeSession(s.id, 'expired')
  }

  /** 前に知らせたセッション（id → 名前）。増えた・消えたを知らせるため */
  let known = new Map(store.layout().sessions.map((s) => [s.id, s.name]))
  function diffSessions(): void {
    const next = new Map(store.layout().sessions.map((s) => [s.id, s.name]))
    for (const [id, name] of known) {
      if (next.has(id)) continue
      emit({ type: 'session-removed', session: id, name, reason: removeReasons.get(id) ?? 'other' })
      removeReasons.delete(id)
    }
    for (const [id, name] of next) {
      if (known.has(id)) continue
      log.info(`セッションを作りました: ${name}（${id}）`)
      emit({ type: 'session-added', session: id, name })
    }
    known = next
  }

  function allTabs(): TabConfig[] {
    return store.layout().sessions.flatMap((s) => s.tabs)
  }

  // ---- リモート ----

  const speechLog = logger('speech')
  const speech = new SpeechService({ settings: () => store.speech, ffmpeg: () => resolveFfmpeg(o.ffmpegExe), log: (m) => speechLog.info(m) })

  const api = new HostApi({
    store,
    rules,
    terminals,
    forgetTab,
    info: () => ({ platform: process.platform, defaultShell: defaultShell(), version: o.version }),
    setKeepScreen: (keep) => {
      store.setKeepScreen(keep)
      if (!keep) screens.clear()
      remote.event('settings', { keepScreen: store.settings.keepScreen })
    },
    updateStatus: () => o.updateStatus(),
    updateAndRestart: () => o.updateAndRestart(),
    speech,
    oyaDeskStatus: () => ({
      available: oyaReady(),
      exists: store.layout().sessions.some((s) => matchLabels(s, DESK_SESSION.labels)),
    }),
    oyaChat: {
      threads: () => (oyaReady() ? listThreads(oyaPaths(o.dataDir)) : []),
      messages: (thread) => (oyaReady() ? readMessages(oyaPaths(o.dataDir), thread) : []),
      post: (thread, text) => {
        if (!oyaReady()) throw new Error('大家が動いていません（大家デーモン nagaya-oya が見つかりません）')
        return { thread: postUserMessage(oyaPaths(o.dataDir), thread, text).thread.id }
      },
      removeThread: (thread) => removeThread(oyaPaths(o.dataDir), thread),
    },
    oyaDesk: {
      get: () => {
        if (!oyaReady()) throw new Error('大家が動いていません（大家デーモン nagaya-oya が見つかりません）')
        const r = readOyaConfig(oyaPaths(o.dataDir))
        return { desk: r.config.desk, error: r.error }
      },
      set: async (d) => {
        if (!oyaReady()) throw new Error('大家が動いていません（大家デーモン nagaya-oya が見つかりません）')
        const desk = writeDeskConfig(oyaPaths(o.dataDir), d)
        coreLog(`ブラウザから頼まれて、大家の受付の設定を変えました（プロファイル ${desk.profile}、起動するもの ${desk.command}、判定ルール ${desk.agent}）`)
        return { desk, restarted: await updateOyaDesk() }
      },
    },
    createOyaDesk: async () => {
      if (!oyaReady()) throw new Error('大家が動いていません（大家デーモン nagaya-oya が見つかりません）')
      const r = (await controlApi.call('createSession', deskSessionParams(oyaPaths(o.dataDir)))) as { created: boolean; session: { id: string; tabs: { id: string }[] } }
      if (r.created) coreLog('ブラウザから頼まれて、大家の受付セッションを作りました')
      return { created: r.created, session: r.session.id, tab: r.session.tabs[0]?.id ?? null }
    },
  })

  /**
   * 大家の設定（oya/config.yaml）を変えた後に、今ある受付セッションのタブに当てて起動し直す。
   * 受付セッションがなければ何もしない（false を返す）
   */
  async function updateOyaDesk(): Promise<boolean> {
    const s = store.layout().sessions.find((x) => matchLabels(x, DESK_SESSION.labels))
    const tab = s?.tabs[0]
    if (!tab) return false
    const next = deskTab(oyaPaths(o.dataDir)).tab
    store.updateTab({ ...tab, command: next.command, cwd: next.cwd, agent: next.agent })
    await terminals.restart(tab.id)
    coreLog(`大家の受付セッションの設定を変えて、起動し直しました（${next.command}）`)
    return true
  }

  /** 大家を使えるか（大家デーモンの実行ファイルがあり、oya/ を用意してある） */
  function oyaReady(): boolean {
    return !!o.oyaExe && existsSync(o.oyaExe) && oyaEnabled(o.dataDir)
  }

  const remote: RemoteService = new RemoteService({
    file: join(o.dataDir, 'remote.json'),
    version: o.version,
    fetch: o.fetch,
    secrets: o.secrets,
    onStatus: (s) => {
      const summary = statusSummary(s)
      if (summary !== lastStatus) remoteLog.info((lastStatus = summary))
      o.onStatus?.(s)
    },
    webFiles: () => o.webFiles?.() ?? null,
    log: (m) => remoteLog.info(m),
    host: {
      layout: () => store.layout(),
      tabStatus: (id) => ({ tab: id, state: terminals.state(id), ...connOf(id) }),
      snapshot: (id, cb) => terminals.snapshot(id, cb),
      input: (id, d) => terminals.input(id, d),
      resize: (id, c, r) => terminals.resize(id, c, r),
      rpc: (m, a) => api.call(m, a),
    },
  })

  /** 前にログに書いた接続の状態 */
  let lastStatus = ''

  function connOf(id: string) {
    const c = terminals.conn(id)
    return { conn: c.status, ...(c.attempt ? { attempt: c.attempt } : {}), ...(c.delaySec ? { delaySec: c.delaySec } : {}) }
  }

  // ---- 操作の窓口 ----

  const controlApi = new ControlApi({
    store,
    terminals,
    removeSession,
    forgetTab,
    subscribe,
    info: () => ({ platform: process.platform, version: o.version }),
    notify: (n) => notify(n.title, n.body, n.session),
    aws: () => remote.awsSession(),
  })
  const control = o.control === false ? null : new ControlServer({ dataDir: o.dataDir, api: controlApi, subscribe, version: o.version, log: coreLog })
  let expireTimer: ReturnType<typeof setInterval> | null = null
  /** 大家のチャットが変わったかを見る（大家デーモンが別のプロセスから書くので、時刻のファイルを見る） */
  let chatTimer: ReturnType<typeof setInterval> | null = null
  let chatSeen = 0

  /** 大家デーモンがあれば、oya/ を用意する。初めてなら受付セッションも作る（消されたものは作り直さない） */
  function prepareOya(): void {
    if (!o.oyaExe || !existsSync(o.oyaExe)) return
    try {
      const fresh = !oyaEnabled(o.dataDir)
      const p = initOya(o.dataDir)
      if (fresh) {
        void controlApi.call('createSession', deskSessionParams(p)).then(
          () => coreLog(`大家を用意し、受付セッションを作りました（${p.root}）`),
          (e: Error) => coreLog(`大家の受付セッションを作れませんでした: ${e.message}`),
        )
      }
    } catch (e) {
      coreLog(`大家を用意できませんでした: ${(e as Error).message}`)
    }
  }

  /** ブラウザに、窓ではなく通知で知らせる（大家の作業が終わったなど） */
  function notify(title: string, body: string, session: string | null): void {
    log.info(`知らせます: ${title}（${body.replace(/\n/g, ' ')}）`)
    remote.event('notice', { message: title, detail: body, notify: true, session })
    o.onNotify?.({ title, body, session })
  }
  const oya = control && o.oyaExe !== undefined ? new OyaSupervisor({ dataDir: o.dataDir, exe: o.oyaExe, log: (m) => logger('oya').info(m) }) : null

  // セッション一覧が変わったら、端末をそろえてブラウザに知らせる
  store.onSaved = () => {
    terminals.sync(allTabs())
    remote.layoutChanged()
    o.onTabsChanged?.()
    diffSessions()
  }

  /** 端末の表示を残す（次に起動したときに出すため） */
  function saveScreens(): void {
    if (!store.settings.keepScreen) return
    const keep = store.tabIds()
    const savedAt = Date.now()
    for (const { id, data } of terminals.serializeAll()) {
      if (!keep.has(id)) continue
      try {
        screens.save(id, { data, savedAt })
      } catch (e) {
        // 書けなくても終了は止めない
        log.warn(`端末の表示を残せませんでした（${id}）`, e)
      }
    }
    screens.prune(keep)
  }

  let started = false
  let stopped = false

  return {
    store,
    rules,
    terminals,
    remote,
    controlApi,
    subscribe,

    /** 動かし始める（ルールを読み、タブを起動し、ログイン済みならつなぐ） */
    start(): void {
      if (started) return
      started = true
      log.info(`動かし始めます（nagaya ${o.version}、設定 ${o.dataDir}、セッション ${store.layout().sessions.length}、タブ ${allTabs().length}）`)
      const first = rules.get()
      if (first.errors.length) log.warn(`判定ルールに読めないものがあります:\n${first.errors.join('\n')}`)
      terminals.setRules(first)
      rules.watch((p) => {
        log.info(`判定ルールを読み直しました（${p.ruleSets.length} 個）`)
        if (p.errors.length) log.warn(`判定ルールに読めないものがあります:\n${p.errors.join('\n')}`)
        terminals.setRules(p)
        remote.event('rules', p)
      })
      removeExpired()
      terminals.sync(allTabs())
      terminals.start()
      remote.init()
      expireTimer = setInterval(removeExpired, EXPIRE_CHECK_MS)
      if (control) {
        void control.start().then((ok) => {
          if (ok) coreLog(`操作の窓口を開きました（${control.path}）`)
          // 大家デーモンは操作の窓口につなぐので、開いてから動かす
          if (ok && oya) {
            prepareOya()
            oya.start()
            chatSeen = chatStamp(oyaPaths(o.dataDir))
            chatTimer = setInterval(() => {
              const st = chatStamp(oyaPaths(o.dataDir))
              if (st === chatSeen) return
              chatSeen = st
              remote.event('oya', { kind: 'chat' })
            }, 1000)
          }
        })
      }
    },

    /** 終わる（表示を残し、つなぐのをやめ、プロセスを終える）。何度呼んでもよい */
    shutdown(): void {
      if (stopped) return
      stopped = true
      log.info(`終わります（動いているタブ ${terminals.runningCount}）`)
      if (expireTimer) clearInterval(expireTimer)
      if (chatTimer) clearInterval(chatTimer)
      oya?.stop()
      control?.stop()
      saveScreens()
      terminals.stop()
      remote.shutdown()
      rules.close()
      ptys.killAll()
    },

    updateOyaDesk,

    /** ブラウザに知らせる（更新に失敗したなど） */
    notice(message: string, detail: string): void {
      log.info(`ブラウザに知らせます: ${message}（${detail.replace(/\n/g, ' ')}）`)
      remote.event('notice', { message, detail })
    },

    allTabs,
    /** 確認待ちのタブの数 */
    blockedCount(): number {
      return allTabs().filter((t) => terminals.state(t.id) === 'blocked').length
    },
  }
}

export type Core = ReturnType<typeof createCore>

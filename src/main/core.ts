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
import { defaultShell, PtyManager } from './pty'
import type { WebFiles } from './local/server'
import { RemoteService, type SecretBox } from './remote/service'
import { RulesLoader } from './rules'
import { ScreenStore } from './screens'
import { SessionStore } from './store'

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
      start: (cfg, cols, rows, reconnect) => ptys.start(cfg, cols, rows, reconnect),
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
  })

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
  })
  const control = o.control === false ? null : new ControlServer({ dataDir: o.dataDir, api: controlApi, subscribe, version: o.version, log: coreLog })
  let expireTimer: ReturnType<typeof setInterval> | null = null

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
        })
      }
    },

    /** 終わる（表示を残し、つなぐのをやめ、プロセスを終える）。何度呼んでもよい */
    shutdown(): void {
      if (stopped) return
      stopped = true
      log.info(`終わります（動いているタブ ${terminals.runningCount}）`)
      if (expireTimer) clearInterval(expireTimer)
      control?.stop()
      saveScreens()
      terminals.stop()
      remote.shutdown()
      rules.close()
      ptys.killAll()
    },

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

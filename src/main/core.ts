/**
 * 中継機の本体（Electron 版とコマンド版で共通）。
 * セッションの保存・判定ルール・前回の表示・端末（PTY と画面のない xterm）・ブラウザから呼べる機能・
 * AppSync Events との中継をつなぎ合わせる。画面（トレイ・設定の窓・端末への入出力）は、それぞれの入り口が受け持つ。
 * Electron に依存しない。
 */
import { join } from 'node:path'
import type { FetchLike } from '@shared/remote/cognito'
import type { RemoteStatus, TabConfig } from '@shared/types'
import { HostApi, type UpdateStatus } from './host/api'
import { HostTerminals } from './host/terminals'
import { defaultShell, PtyManager } from './pty'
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
}

export function createCore(o: CoreOptions) {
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
    onState: (id) => {
      remote.tabChanged(id)
      o.onTabsChanged?.()
    },
    onConn: (id) => {
      remote.tabChanged(id)
      o.onTabsChanged?.()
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
    onStatus: (s) => o.onStatus?.(s),
    host: {
      layout: () => store.layout(),
      tabStatus: (id) => ({ tab: id, state: terminals.state(id), ...connOf(id) }),
      snapshot: (id, cb) => terminals.snapshot(id, cb),
      input: (id, d) => terminals.input(id, d),
      resize: (id, c, r) => terminals.resize(id, c, r),
      rpc: (m, a) => api.call(m, a),
    },
  })

  function connOf(id: string) {
    const c = terminals.conn(id)
    return { conn: c.status, ...(c.attempt ? { attempt: c.attempt } : {}), ...(c.delaySec ? { delaySec: c.delaySec } : {}) }
  }

  // セッション一覧が変わったら、端末をそろえてブラウザに知らせる
  store.onSaved = () => {
    terminals.sync(allTabs())
    remote.layoutChanged()
    o.onTabsChanged?.()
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
      } catch {
        // 書けなくても終了は止めない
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

    /** 動かし始める（ルールを読み、タブを起動し、ログイン済みならつなぐ） */
    start(): void {
      if (started) return
      started = true
      terminals.setRules(rules.get())
      rules.watch((p) => {
        terminals.setRules(p)
        remote.event('rules', p)
      })
      terminals.sync(allTabs())
      terminals.start()
      remote.init()
    },

    /** 終わる（表示を残し、つなぐのをやめ、プロセスを終える）。何度呼んでもよい */
    shutdown(): void {
      if (stopped) return
      stopped = true
      saveScreens()
      terminals.stop()
      remote.stop()
      rules.close()
      ptys.killAll()
    },

    /** ブラウザに知らせる（更新に失敗したなど） */
    notice(message: string, detail: string): void {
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

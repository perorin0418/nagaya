/**
 * ブラウザ版の window.nagaya（PC 版の画面が使う API）。
 * セッションなどの操作は、その持ち主の PC（中継機）の機能を呼び（rpc）、メニューと確認は HTML で出す。
 * つながっているすべての PC を MultiPc で束ねて、1 つの一覧として見せる。
 * フォント・テーマ・選んでいるセッションは、このブラウザだけのもの（localStorage）。
 */
import type {
  AppInfo,
  GroupMenuAction,
  MenuAction,
  NagayaApi,
  PcMenuAction,
  SessionMenuAction,
  TabMenuAction,
} from '@shared/api'
import { normalizeFont } from '@shared/font'
import {
  tabLabel,
  type FontSetting,
  type Layout,
  type PcView,
  type RulesPayload,
  type SessionConfig,
  type Settings,
  type TabConfig,
  type ThemeSetting,
} from '@shared/types'
import { alertDialog, confirmDialog, showMenu } from '../renderer/src/menu'
import { getTheme, setTheme } from '../renderer/src/termTheme'
import { terminals } from '../renderer/src/terminals'
import { ensureWebFont } from '../renderer/src/webfonts'
import { openKeyRemapSettings } from './keyRemap'
import type { MultiPc } from './multi'
import { openOyaDeskSettings } from './oyaDesk'
import type { Speaker } from './speech'

const FONT_KEY = 'nagaya.font'
const SELECTED_KEY = 'nagaya.selected'

type Fn<A extends unknown[]> = (...a: A) => void

function emitter<A extends unknown[]>() {
  const ls = new Set<Fn<A>>()
  return {
    on: (l: Fn<A>) => {
      ls.add(l)
      return () => void ls.delete(l)
    },
    emit: (...a: A) => ls.forEach((l) => l(...a)),
  }
}

function loadFont(): FontSetting {
  try {
    const raw = localStorage.getItem(FONT_KEY)
    if (raw) return normalizeFont(JSON.parse(raw))
  } catch {
    // 既定のフォント
  }
  // スマホでは少し小さく
  return normalizeFont({ family: '', size: window.innerWidth < 720 ? 11 : 13 })
}

export interface RemoteApiOptions {
  multi: MultiPc
  logout(): void
  /** ローカル接続（ログインがない。ログアウトは暗号化の鍵を消すだけ） */
  local?: boolean
  /** 合言葉の窓を出す */
  unlock(): void
  /** 宅配ボックスの窓を出す（サイトに宅配ボックスがないとき・ローカル接続のときは undefined） */
  openBox?: () => void
  /** 音声入力の欄を、サイドバーの置き場に付ける。返す関数で外す */
  mountVoice?: (host: HTMLElement) => () => void
  /** 選択範囲の読み上げ（≡ の「読み上げの設定…」と Ctrl+Shift+E） */
  speaker?: Speaker
}

export function createRemoteApi(opts: RemoteApiOptions): NagayaApi {
  const { multi } = opts
  let font = loadFont()
  ensureWebFont(font.family)
  let keepScreen = true
  const menu = emitter<[MenuAction]>()
  const select = emitter<[string, string | null]>()
  const settings = emitter<[Settings]>()
  const rules = emitter<[RulesPayload]>()
  const layoutChanged = emitter<[Layout]>()
  const pcsChanged = emitter<[PcView[]]>()
  const oyaChat = emitter<[string]>()

  const currentSettings = (): Settings => ({ theme: getTheme(), font, keepScreen })

  // PC からの知らせ
  multi.on({
    changed: () => {
      layoutChanged.emit(multi.layout())
      pcsChanged.emit(multi.list())
    },
    status: (s) => {
      const prev = terminals.candidate(s.tab)
      terminals.applyStatus(s)
      if (s.state === 'blocked' && s.conn === 'running' && prev !== 'blocked') notifyBlocked(s.tab)
    },
    stream: (tab, actions) => terminals.applyStream(tab, actions),
    rules: () => rules.emit(multi.rules()),
    settings: (_pc, d) => {
      keepScreen = (d as { keepScreen?: boolean })?.keepScreen !== false
      settings.emit(currentSettings())
    },
    clipboard: (text) => void navigator.clipboard?.writeText(text).catch(() => undefined),
    oyaChat: (pcId) => oyaChat.emit(pcId),
    notice: (pcId, message, detail, opts) => {
      if (opts?.notify) notifyNotice(pcId, message, detail, opts.session)
      else void alertDialog(`${multi.nameOf(pcId)}: ${message}`, detail)
    },
  })

  const layout = (): Layout => multi.layout()

  /** PC からの知らせ（大家の作業が終わったなど）を、ブラウザの通知で出す。通知を許していなければ出さない */
  function notifyNotice(pcId: string, message: string, detail: string, sessionId: string | null): void {
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const n = new Notification(`${multi.nameOf(pcId)}: ${message}`, { body: detail, tag: `notice-${pcId}-${message}` })
    n.onclick = () => {
      window.focus()
      const s = sessionId ? layout().sessions.find((x) => x.id === sessionId) : undefined
      if (s) select.emit(s.id, s.tabs[0]?.id ?? null)
      n.close()
    }
  }

  /** 見ていないあいだに確認待ちになったら、ブラウザの通知を出す */
  function notifyBlocked(tabId: string): void {
    if (document.visibilityState === 'visible' && document.hasFocus()) return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const found = findTab(tabId)
    if (!found) return
    const { session, tab } = found
    const where = session.tabs.length > 1 ? `${session.name} / ${tabLabel(tab)}` : `${tab.host ? `${tab.host} / ` : ''}${session.name}`
    const n = new Notification(`確認待ち: ${where}`, {
      body: `${multi.nameOf(session.pcId)} の Claude Code が許可・回答を待っています。クリックで切り替えます。`,
      tag: tabId,
    })
    n.onclick = () => {
      window.focus()
      select.emit(session.id, tabId)
      n.close()
    }
  }

  function findTab(tabId: string): { session: SessionConfig; tab: TabConfig } | null {
    for (const session of layout().sessions) {
      const tab = session.tabs.find((t) => t.id === tabId)
      if (tab) return { session, tab }
    }
    return null
  }

  /** 同じ PC のものか（PC をまたいだ移動はできない） */
  const samePc = (a: string, b: string | null): boolean => b === null || multi.pcOf(a) === multi.pcOf(b)

  // ---- ≡ のメニュー（PC 版のメニューバーの代わり） ----

  type AppMenuValue =
    | { k: 'menu'; a: MenuAction }
    | { k: 'theme'; t: ThemeSetting }
    | { k: 'keep' }
    | { k: 'key-remap' }
    | { k: 'reload-rules' }
    | { k: 'notify' }
    | { k: 'speech' }
    | { k: 'logout' }

  async function showAppMenu(): Promise<void> {
    const theme = getTheme()
    const m = (a: MenuAction): AppMenuValue => ({ k: 'menu', a })
    const notifySupported = typeof Notification !== 'undefined'
    const v = await showMenu<AppMenuValue>([
      { label: '新しいセッション…', value: m('new-session') },
      { label: '新しいグループ…', value: m('new-group') },
      { label: '新しいタブ…', value: m('new-tab') },
      { separator: true },
      { label: 'ダッシュボード', value: m('toggle-dashboard'), hint: 'Ctrl+Shift+O' },
      { label: 'ボード', value: m('toggle-board'), hint: 'Ctrl+Shift+K' },
      { label: '判定の詳細', value: m('toggle-explain'), hint: 'Ctrl+Shift+D' },
      { label: '画面をテキストで保存', value: m('save-screen'), hint: 'Ctrl+Shift+S' },
      { separator: true },
      {
        label: 'テーマ',
        submenu: (['system', 'light', 'dark'] as ThemeSetting[]).map((t) => ({
          label: { system: 'システムに合わせる', light: 'ライト', dark: 'ダーク' }[t],
          checked: theme === t,
          value: { k: 'theme', t } as AppMenuValue,
        })),
      },
      { label: '端末のフォント…', value: m('font-settings') },
      { label: 'キーの置き換え…', value: { k: 'key-remap' } },
      ...(opts.speaker ? [{ label: '読み上げの設定…', value: { k: 'speech' } as AppMenuValue }] : []),
      { label: '終了したときの画面を次の起動でも出す（すべての PC）', checked: keepScreen, value: { k: 'keep' } },
      {
        label: notifySupported && Notification.permission === 'granted' ? '確認待ちの通知: オン' : '確認待ちを通知する…',
        enabled: notifySupported && Notification.permission !== 'granted',
        value: { k: 'notify' },
      },
      { separator: true },
      { label: 'ルールを再読み込み', value: { k: 'reload-rules' }, hint: 'Ctrl+Shift+R' },
      { separator: true },
      { label: opts.local ? '暗号化の鍵を消す' : 'ログアウト', value: { k: 'logout' } },
    ])
    if (!v) return
    switch (v.k) {
      case 'menu':
        menu.emit(v.a)
        break
      case 'theme':
        setTheme(v.t)
        settings.emit(currentSettings())
        break
      case 'keep':
        await Promise.all(multi.onlinePcs().map((pc) => multi.rpc(pc, 'setKeepScreen', !keepScreen).catch(() => undefined)))
        break
      case 'reload-rules':
        rules.emit(await multi.reloadRules())
        break
      case 'notify':
        await Notification.requestPermission()
        break
      case 'key-remap':
        openKeyRemapSettings()
        break
      case 'speech':
        opts.speaker?.openSettings()
        break
      case 'logout':
        if (
          opts.local
            ? await confirmDialog('暗号化の鍵を消しますか？', 'このブラウザに覚えた通信の暗号化の鍵を消します（次は合言葉の入れ直しになります）。', '消す')
            : await confirmDialog('ログアウトしますか？', 'このブラウザに残したログインと、通信の暗号化の鍵を消します（次は合言葉も入れ直しになります）。', 'ログアウト')
        )
          opts.logout()
        break
    }
  }

  // ショートカット（ブラウザが使うキーとぶつからないもの）
  window.addEventListener(
    'keydown',
    (e) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return
      // Ctrl+Shift+E: 選択範囲を解説して読み上げる
      if (e.key.toLowerCase() === 'e' && opts.speaker) {
        e.preventDefault()
        e.stopPropagation()
        if (!terminals.speakSelection()) opts.speaker.notice('読み上げる文字を、端末で選択してください')
        return
      }
      const action: Record<string, MenuAction | 'reload-rules'> = {
        o: 'toggle-dashboard',
        k: 'toggle-board',
        d: 'toggle-explain',
        s: 'save-screen',
        r: 'reload-rules',
        arrowdown: 'next-session',
        arrowup: 'prev-session',
        arrowright: 'next-tab',
        arrowleft: 'prev-tab',
      }
      const a = action[e.key.toLowerCase()]
      if (!a) return
      e.preventDefault()
      e.stopPropagation()
      if (a === 'reload-rules') void multi.reloadRules().then((p) => rules.emit(p))
      else menu.emit(a)
    },
    true,
  )

  // ---- 右クリックのメニュー（PC 版では Electron のメニューだったもの） ----

  async function sessionMenu(id: string): Promise<SessionMenuAction> {
    const cfg = layout().sessions.find((s) => s.id === id)
    if (!cfg) return null
    // 移せるのは同じ PC のグループだけ
    const groups = layout().groups.filter((g) => g.pcId === cfg.pcId)
    const picked = await showMenu<NonNullable<SessionMenuAction>>([
      { label: '編集…', value: { type: 'edit' } },
      { label: '複製…', value: { type: 'duplicate' } },
      { label: '新しいタブ…', value: { type: 'new-tab' } },
      { label: cfg.tabs.length > 1 ? 'すべてのタブを再起動' : '再起動', value: { type: 'restart' } },
      {
        label: 'グループへ移動',
        submenu: [
          ...groups.map((g) => ({
            label: g.name,
            checked: cfg.groupId === g.id,
            enabled: cfg.groupId !== g.id,
            value: { type: 'move', groupId: g.id } as NonNullable<SessionMenuAction>,
          })),
          ...(groups.length ? [{ separator: true }] : []),
          { label: '新しいグループ…', value: { type: 'move-new-group' } },
          { label: 'グループから外す', enabled: cfg.groupId !== null, value: { type: 'move', groupId: null } },
        ],
      },
      { separator: true },
      { label: '削除…', value: { type: 'delete' } },
    ])
    if (picked?.type === 'delete') {
      const ok = await confirmDialog(`セッション「${cfg.name}」を削除しますか？`, '実行中のプロセスは終了します。', '削除')
      return ok ? picked : null
    }
    return picked
  }

  async function tabMenu(id: string): Promise<TabMenuAction> {
    const found = findTab(id)
    if (!found) return null
    const last = found.session.tabs.length <= 1
    const picked = await showMenu<NonNullable<TabMenuAction>>([
      { label: '編集…', value: { type: 'edit' } },
      { label: '複製…', value: { type: 'duplicate' } },
      { label: '再起動', value: { type: 'restart' } },
      { separator: true },
      {
        label: last ? 'タブを閉じる（最後の1枚は閉じられません）' : 'タブを閉じる…',
        enabled: !last,
        value: { type: 'close' },
      },
    ])
    if (picked?.type === 'close') {
      const ok = await confirmDialog(`タブ「${tabLabel(found.tab)}」を閉じますか？`, '実行中のプロセスは終了します。', '閉じる')
      return ok ? picked : null
    }
    return picked
  }

  async function groupMenu(id: string): Promise<GroupMenuAction> {
    const g = layout().groups.find((x) => x.id === id)
    if (!g) return null
    const picked = await showMenu<NonNullable<GroupMenuAction>>([
      { label: 'このグループに新しいセッション…', value: { type: 'new-session' } },
      { label: '名前を変更…', value: { type: 'rename' } },
      { separator: true },
      { label: 'グループを削除…', value: { type: 'delete' } },
    ])
    if (picked?.type === 'delete') {
      const ok = await confirmDialog(`グループ「${g.name}」を削除しますか？`, '中のセッションは消えずに「グループなし」に移ります。', '削除')
      return ok ? picked : null
    }
    return picked
  }

  async function pcMenu(pcId: string): Promise<PcMenuAction> {
    const pc = multi.list().find((p) => p.id === pcId)
    if (!pc) return null
    if (pc.locked) {
      const v = await showMenu<'unlock'>([{ label: '合言葉を入れる…', value: 'unlock' }])
      if (v === 'unlock') opts.unlock()
      return null
    }
    if (!pc.online) {
      const v = await showMenu<'forget'>([
        { label: `${pc.name}（オフライン）`, enabled: false },
        { separator: true },
        { label: '一覧から外す', value: 'forget' },
      ])
      if (v === 'forget') multi.forget(pcId)
      return null
    }
    // 更新できるかを PC に聞いてからメニューを出す（新しい版があって、更新できるときだけ押せる）
    let update: { current: string; latest: string | null; blocker: string | null } | null = null
    if (!pc.incompatible) {
      try {
        update = await multi.rpc(pcId, 'updateStatus')
      } catch {
        update = null
      }
    }
    // 大家の受付セッションを作れるか（古い版の PC は答えないので、そのときは項目を出さない）
    let desk: { available: boolean; exists: boolean } | null = null
    if (!pc.incompatible) {
      try {
        desk = await multi.rpc(pcId, 'oyaDeskStatus')
      } catch {
        desk = null
      }
    }
    const updateLabel = !update
      ? 'アップデートして再起動（確かめられませんでした）'
      : update.blocker
        ? `アップデートして再起動（${update.blocker}）`
        : `アップデートして再起動（${update.current} → ${update.latest}）…`
    const picked = await showMenu<NonNullable<PcMenuAction>>([
      { label: 'この PC に新しいセッション…', value: { type: 'new-session' }, enabled: !pc.incompatible },
      { label: 'この PC に新しいグループ…', value: { type: 'new-group' }, enabled: !pc.incompatible },
      ...(desk?.available
        ? [
            { label: desk.exists ? '大家の受付セッションを作る（もうあります）' : '大家の受付セッションを作る', value: { type: 'oya-desk' as const }, enabled: !desk.exists },
            { label: '大家の受付の設定…', value: { type: 'oya-desk-settings' as const } },
          ]
        : []),
      { separator: true },
      { label: updateLabel, value: { type: 'update' }, enabled: !!update && !update.blocker },
    ])
    if (picked?.type === 'oya-desk') {
      try {
        const r = await multi.rpc<{ created: boolean; session: string; tab: string | null }>(pcId, 'createOyaDesk')
        if (!r.created) await alertDialog('大家の受付セッションはもうあります', `「${pc.name}」の「大家の受付」を開いてください。`)
        // 一覧が届いてから開く
        else setTimeout(() => select.emit(r.session, r.tab), 300)
      } catch (e) {
        await alertDialog('大家の受付セッションを作れませんでした', (e as Error).message)
      }
      return null
    }
    if (picked?.type === 'oya-desk-settings') {
      await openOyaDeskSettings(multi, pcId)
      return null
    }
    if (picked?.type !== 'update') return picked
    // 動いているタブの数（この PC のもの）
    const running = layout()
      .sessions.filter((s) => s.pcId === pcId)
      .flatMap((s) => s.tabs)
      .filter((t) => terminals.isRunning(t.id)).length
    const ok = await confirmDialog(
      `「${pc.name}」の nagaya を ${update!.latest} に更新しますか？`,
      'PC で新しい版をダウンロードしてから、中継機を再起動します。' +
        (running > 0 ? `\n動いているタブ（${running} 枚）のプロセスはすべて終了します（SSH が切れ、Claude Code も止まります）。` : '') +
        '\n端末の表示は、設定に従って残します。再起動が終わると、自動でつなぎ直します。',
      '更新して再起動',
    )
    if (!ok) return null
    try {
      await multi.rpc(pcId, 'updateAndRestart')
      await alertDialog('更新を始めました', `「${pc.name}」でダウンロードしています。終わると中継機が再起動し、つなぎ直します。`)
    } catch (e) {
      await alertDialog('更新できませんでした', (e as Error).message)
    }
    return null
  }

  const noop = (): void => undefined
  const off = (): (() => void) => noop

  return {
    showAppMenu: () => void showAppMenu(),
    openBox: opts.openBox,
    mountVoice: opts.mountVoice,
    pcs: () => multi.list(),
    onPcsChanged: pcsChanged.on,
    pcMenu,
    setPcCollapsed: (pcId, collapsed) => multi.setCollapsed(pcId, collapsed),

    info: async (): Promise<AppInfo> => multi.info(),

    getLayout: async () => {
      let selectedId: string | null = null
      try {
        selectedId = localStorage.getItem(SELECTED_KEY)
      } catch {
        // 覚えていなければ最初のセッション
      }
      const l = layout()
      return { ...l, selectedId: selectedId && l.sessions.some((s) => s.id === selectedId) ? selectedId : null }
    },
    createSession: (input) => {
      const pc = multi.targetPc(input.pcId ?? multi.pcOf(input.groupId))
      const { pcId: _p, ...rest } = input
      return multi.rpcWithLayout(pc, 'createSession', rest)
    },
    updateSession: (id, meta) =>
      samePc(id, meta.groupId) ? multi.rpcLayout(multi.pcOf(id), 'updateSession', id, { name: meta.name, groupId: meta.groupId }) : Promise.resolve(layout()),
    duplicateSession: (id, meta) => multi.rpcWithLayout(multi.pcOf(id)!, 'duplicateSession', id, { name: meta.name, groupId: meta.groupId }),
    removeSession: (id) => multi.rpcLayout(multi.pcOf(id), 'removeSession', id),
    moveSession: (id, groupId, beforeId) =>
      samePc(id, groupId) && samePc(id, beforeId)
        ? multi.rpcLayout(multi.pcOf(id), 'moveSession', id, groupId, beforeId)
        : Promise.resolve(layout()),
    sessionMenu,

    addTab: (sessionId, input, afterId) => multi.rpcWithLayout(multi.pcOf(sessionId)!, 'addTab', sessionId, input, afterId),
    updateTab: (cfg) => multi.rpcLayout(multi.pcOf(cfg.id), 'updateTab', cfg),
    removeTab: (id) => multi.rpcLayout(multi.pcOf(id), 'removeTab', id),
    tabMenu,

    splitTab: (sessionId, input, targetId, dir) =>
      multi.rpcWithLayout(multi.pcOf(sessionId)!, 'splitTab', sessionId, input, targetId, dir),
    unsplitTab: (id) => multi.rpcLayout(multi.pcOf(id), 'unsplitTab', id),
    setSplits: (sessionId, splits) => multi.rpcLayout(multi.pcOf(sessionId), 'setSplits', sessionId, splits),
    terminalMenu: async () => null, // 端末の右クリックは terminals.ts が出す

    createGroup: (name, pcId) => multi.rpcWithLayout(multi.targetPc(pcId), 'createGroup', name),
    renameGroup: (id, name) => multi.rpcLayout(multi.pcOf(id), 'renameGroup', id, name),
    removeGroup: (id) => multi.rpcLayout(multi.pcOf(id), 'removeGroup', id),
    setGroupCollapsed: (id, collapsed) => multi.rpcLayout(multi.pcOf(id), 'setGroupCollapsed', id, collapsed),
    moveGroup: (id, beforeId) =>
      samePc(id, beforeId) ? multi.rpcLayout(multi.pcOf(id), 'moveGroup', id, beforeId) : Promise.resolve(layout()),
    groupMenu,

    // 端末は PC が持つ（ブラウザ版の terminals.ts は使わない）
    ptyStart: async () => ({ ok: true }),
    ptyWrite: (id, data) => multi.input(id, data),
    ptyResize: noop,
    ptyKill: noop,
    onPtyData: off,
    onPtyExit: off,

    getRules: async () => multi.rules(),
    reloadRules: () => multi.reloadRules(),
    openRulesFolder: () =>
      alertDialog('ルールのフォルダー', 'ルールのファイルは PC にあります。PC のトレイのメニュー「ルールのフォルダーを開く」から開いてください。'),
    onRulesChanged: rules.on,

    getSettings: async () => {
      const pc = multi.onlinePcs()[0]
      if (pc) {
        try {
          keepScreen = (await multi.rpc<{ keepScreen: boolean }>(pc, 'getSettings')).keepScreen !== false
        } catch {
          // PC の設定が読めなければ、既定のまま
        }
      }
      return currentSettings()
    },
    setFont: async (f) => {
      font = normalizeFont(f)
      ensureWebFont(font.family)
      try {
        localStorage.setItem(FONT_KEY, JSON.stringify(font))
      } catch {
        // 覚えておけなくても使う
      }
      settings.emit(currentSettings())
    },
    onSettingsChanged: settings.on,

    reportState: noop,
    reportSelected: (sessionId, _tabId, visibleIds) => {
      try {
        if (sessionId) localStorage.setItem(SELECTED_KEY, sessionId)
      } catch {
        // 覚えておけなくてもよい
      }
      terminals.setVisible(visibleIds)
    },
    onSelectSession: select.on,
    onMenu: menu.on,
    onLayoutChanged: layoutChanged.on,
    oyaChatThreads: (pcId) => multi.rpc(pcId, 'oyaChatThreads'),
    oyaChatMessages: (pcId, thread) => multi.rpc(pcId, 'oyaChatMessages', thread),
    oyaChatPost: (pcId, thread, text) => multi.rpc(pcId, 'oyaChatPost', thread, text),
    oyaChatRemoveThread: (pcId, thread) => multi.rpc(pcId, 'oyaChatRemoveThread', thread),
    onOyaChat: oyaChat.on,

    clipboardRead: async () => (await navigator.clipboard?.readText().catch(() => '')) ?? '',
    clipboardWrite: (text) => void navigator.clipboard?.writeText(text).catch(() => undefined),
    saveScreen: async (defaultName, text) => {
      // ブラウザではダウンロードにする
      const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }))
      const a = document.createElement('a')
      a.href = url
      a.download = defaultName
      a.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
      return defaultName
    },
    loadSavedScreen: async () => null,
    onCollectScreens: off,

    // 別ウィンドウはブラウザ版にはない
    onPopoutOpened: off,
    onPopoutClosed: off,
    onPopoutInput: off,
    onPopoutResize: off,
    onPopoutFocus: off,
    popoutRelay: noop,
    popoutClose: noop,
    popoutShow: noop,
    popoutReady: noop,
    popoutInput: noop,
    popoutResize: noop,
    popoutMenu: async () => null,
    onPopoutData: off,

    restartTab: (id) => multi.restart(id),
    explain: (id) => multi.explain(id),
    setKeepScreen: async (keep) => {
      await Promise.all(multi.onlinePcs().map((pc) => multi.rpc(pc, 'setKeepScreen', keep).catch(() => undefined)))
    },
    setTheme: (t) => {
      setTheme(t)
      settings.emit(currentSettings())
    },
  }
}

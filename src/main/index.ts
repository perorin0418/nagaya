/**
 * PC の nagaya（中継機）。画面は持たず、タスクトレイに常駐する。
 * セッションの端末（PTY）を動かし、状態を判定して、ブラウザとのあいだを AppSync Events で中継する。
 * 画面と操作はすべてブラウザ（リモート）で行う。トレイからは、リモート接続の設定・終了などだけを行う
 */
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  net,
  Notification,
  safeStorage,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron'
import type { RemoteLoginInput } from '@shared/types'
import icon from '../../resources/icon.png?asset'
import { HostApi } from './host/api'
import { HostTerminals } from './host/terminals'
import { defaultShell, PtyManager } from './pty'
import { RemoteService } from './remote/service'
import { RulesLoader } from './rules'
import { ScreenStore } from './screens'
import { downloadUpdate, launchUpdater, selfUpdateUnsupported, takeUpdateResult } from './selfUpdate'
import { SessionStore } from './store'
import { UpdateChecker } from './update'
import type { ReleaseInfo } from '@shared/version'

const APP_ID = 'io.github.perorin0418.nagaya'

// 2つ目を起動したら、1つ目の設定の窓を出して終わる（同じセッションが二重に起動しないように）
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  main()
}

function main(): void {
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
  // macOS ではドックに出さない（トレイだけ）
  app.dock?.hide()

  let tray: Tray | null = null
  let settingsWin: BrowserWindow | null = null
  // 通知は参照を持っておかないと GC されてクリックが効かなくなる
  let updateNotification: Notification | null = null

  const userData = app.getPath('userData')
  const store = new SessionStore(join(userData, 'sessions.json'))
  const bundledRules = app.isPackaged ? join(process.resourcesPath, 'rules') : join(app.getAppPath(), 'rules')
  const rules = new RulesLoader(bundledRules, join(userData, 'rules'))
  const screens = new ScreenStore(join(userData, 'screens'))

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
      updateTray()
    },
    onConn: (id) => remote.tabChanged(id),
    onOutput: (id, d) => remote.output(id, d),
    onResize: (id, c, r) => remote.resized(id, c, r),
    onClipboard: (text) => remote.event('clipboard', text),
  })

  /** タブを忘れる（タブ・セッションを消したとき） */
  function forgetTab(tabId: string): void {
    terminals.dispose(tabId)
    screens.remove(tabId)
  }

  function allTabs() {
    return store.layout().sessions.flatMap((s) => s.tabs)
  }

  // ---- リモート ----

  const api = new HostApi({
    store,
    rules,
    terminals,
    forgetTab,
    info: () => ({ platform: process.platform, defaultShell: defaultShell(), version: app.getVersion() }),
    setKeepScreen: (keep) => {
      store.setKeepScreen(keep)
      if (!keep) screens.clear()
      remote.event('settings', { keepScreen: store.settings.keepScreen })
    },
    updateStatus: () => updateStatus(),
    // ブラウザから頼まれた更新。ダウンロードには時間がかかるので、始めたことだけをすぐ返す
    updateAndRestart: async () => {
      const latest = updates.latest
      const blocker = updateBlocker(latest)
      if (blocker || !latest) throw new Error(blocker ?? '最新の版です')
      void runUpdate(latest, (message, detail) => remote.event('notice', { message, detail }))
      return { version: latest.version }
    },
  })

  const remote: RemoteService = new RemoteService({
    file: join(userData, 'remote.json'),
    version: app.getVersion(),
    // Electron の net.fetch は OS のプロキシの設定に従う
    fetch: (url, init) =>
      net.fetch(url, init.method === 'GET' ? { method: 'GET', headers: init.headers } : init).then((r) => ({
        ok: r.ok,
        status: r.status,
        json: () => r.json(),
      })),
    secrets: {
      available: () => safeStorage.isEncryptionAvailable(),
      encrypt: (v) => safeStorage.encryptString(v).toString('base64'),
      decrypt: (v) => safeStorage.decryptString(Buffer.from(v, 'base64')),
    },
    onStatus: (s) => {
      if (settingsWin && !settingsWin.isDestroyed()) settingsWin.webContents.send('remote:status', s)
      updateTray()
    },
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
  }

  // ---- 終了 ----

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

  /** 終わる（動いているプロセスがあれば確かめる） */
  async function quit(confirmFirst = true): Promise<void> {
    const n = terminals.runningCount
    if (confirmFirst && n > 0) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        buttons: ['終了する', 'キャンセル'],
        defaultId: 1,
        cancelId: 1,
        message: 'nagaya を終了しますか？',
        detail:
          `動いているタブ（${n} 枚）のプロセスはすべて終了します（SSH が切れ、Claude Code も止まります）。` +
          (store.settings.keepScreen ? '\n端末の表示は、次に起動したときに出ます。' : ''),
      })
      if (response !== 0) return
    }
    app.quit()
  }

  // ---- 更新 ----

  const updates = new UpdateChecker(app.getVersion(), (release) => {
    updateTray()
    if (!Notification.isSupported()) return
    updateNotification?.close()
    updateNotification = new Notification({
      title: `nagaya ${release.version} が出ています`,
      body: `今の版は ${app.getVersion()} です。トレイのメニューから更新できます。`,
    })
    updateNotification.on('click', () => void shell.openExternal(release.url))
    updateNotification.show()
  })
  let updateProgress: number | null = null

  async function checkUpdateNow(): Promise<void> {
    const r = await updates.check()
    if (r.type === 'newer') {
      const canUpdate = !selfUpdateUnsupported() && r.release.winZip !== null
      const buttons = canUpdate ? ['再起動して更新…', 'リリースのページを開く', '閉じる'] : ['リリースのページを開く', '閉じる']
      const { response } = await dialog.showMessageBox({
        type: 'info',
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
        message: `nagaya ${r.release.version} が出ています`,
        detail: `今の版は ${app.getVersion()} です。`,
      })
      if (buttons[response] === '再起動して更新…') void updateAndRestart(r.release)
      else if (buttons[response] === 'リリースのページを開く') void shell.openExternal(r.release.url)
    } else if (r.type === 'latest') {
      await dialog.showMessageBox({ type: 'info', message: '最新の版です', detail: `nagaya ${app.getVersion()}` })
    } else {
      await dialog.showMessageBox({ type: 'warning', message: '更新を確認できませんでした', detail: r.message })
    }
  }

  /** 更新できない理由（できるなら null） */
  function updateBlocker(release: ReleaseInfo | null): string | null {
    if (updateProgress !== null) return '更新をダウンロードしています'
    if (!release) return '最新の版です'
    return selfUpdateUnsupported() ?? (release.winZip ? null : 'このリリースには Windows 用の zip がありません')
  }

  /** トレイから: 確かめてから更新して起動し直す */
  async function updateAndRestart(release: ReleaseInfo): Promise<void> {
    const blocker = updateBlocker(release)
    if (blocker) {
      await dialog.showMessageBox({ type: 'warning', message: '再起動して更新できません', detail: `${blocker}。` })
      return
    }
    const n = terminals.runningCount
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['更新する', 'キャンセル'],
      defaultId: 1,
      cancelId: 1,
      message: `nagaya ${release.version} に更新しますか？`,
      detail:
        `zip（${Math.round(release.winZip!.size / 1024 / 1024)} MB）をダウンロードしてから、nagaya を再起動します。` +
        (n > 0 ? `\n動いているタブ（${n} 枚）のプロセスはすべて終了します。` : ''),
    })
    if (response !== 0) return
    await runUpdate(release, (message, detail) => void dialog.showMessageBox({ type: 'error', message, detail }))
  }

  /**
   * 更新する: zip をダウンロード → 更新のスクリプトを起動 → 表示を残して終わる（スクリプトが置き換えて起動し直す）。
   * 失敗したら onError で知らせる（トレイからならダイアログ、ブラウザからならブラウザへの知らせ）
   */
  async function runUpdate(release: ReleaseInfo, onError: (message: string, detail: string) => void): Promise<void> {
    const asset = release.winZip!
    updateProgress = 0
    updateTray()
    let zip: string
    try {
      zip = await downloadUpdate(asset, (ratio) => {
        const before = Math.floor((updateProgress ?? 0) * 20)
        updateProgress = ratio
        if (Math.floor(ratio * 20) !== before) updateTray()
      })
    } catch (e) {
      updateProgress = null
      updateTray()
      onError('更新をダウンロードできませんでした', (e as Error).message)
      return
    }
    try {
      launchUpdater(zip, release.version)
    } catch (e) {
      updateProgress = null
      updateTray()
      onError('更新を始められませんでした', (e as Error).message)
      return
    }
    // 古い版が残ると、更新のスクリプトがファイルを置き換えられないので、確実に終わらせる
    setTimeout(() => app.exit(0), 5000)
    void quit(false)
  }

  /** 新しい版を確かめ直す間隔（ブラウザのメニューを開くたびに GitHub に聞かないように） */
  const UPDATE_RECHECK_MS = 5 * 60_000
  let lastUpdateCheck = 0

  /** ブラウザから: 更新できるか（新しい版・できない理由・ダウンロードの進み具合） */
  async function updateStatus() {
    if (updateProgress === null && Date.now() - lastUpdateCheck > UPDATE_RECHECK_MS) {
      lastUpdateCheck = Date.now()
      await updates.check().catch(() => undefined)
    }
    const latest = updates.latest
    return {
      current: app.getVersion(),
      latest: latest?.version ?? null,
      blocker: updateBlocker(latest),
      progress: updateProgress,
    }
  }

  function reportUpdateResult(): void {
    const r = takeUpdateResult()
    if (!r) return
    if (r.type === 'ok') {
      if (Notification.isSupported()) new Notification({ title: `nagaya ${app.getVersion()} に更新しました`, body: '' }).show()
    } else {
      void dialog.showMessageBox({ type: 'error', message: '更新できませんでした', detail: `${r.message}\n今の版は ${app.getVersion()} です。` })
    }
  }

  // ---- トレイ ----

  function statusLine(): string {
    const s = remote.status()
    if (!s.loggedIn) return 'リモート: ログインしていません'
    if (!s.enabled) return 'リモート: つないでいません'
    if (s.connection === 'connected') return s.watching > 0 ? `リモート: つながっています（見られているタブ ${s.watching}）` : 'リモート: つながっています'
    if (s.connection === 'connecting') return 'リモート: つないでいます…'
    return 'リモート: 切れています（つなぎ直します）'
  }

  function updateTray(): void {
    if (!tray) return
    const s = remote.status()
    const tabs = allTabs()
    const blocked = tabs.filter((t) => terminals.state(t.id) === 'blocked').length
    tray.setToolTip(`nagaya${blocked > 0 ? `（確認待ち ${blocked}）` : ''}\n${statusLine()}`)
    const latest = updates.latest
    const template: MenuItemConstructorOptions[] = [
      { label: `nagaya ${app.getVersion()}`, enabled: false },
      { label: statusLine(), enabled: false },
      { label: `タブ ${tabs.length} 枚（動いている ${terminals.runningCount}・確認待ち ${blocked}）`, enabled: false },
      { type: 'separator' },
      { label: 'ブラウザで開く', enabled: s.siteUrl !== '', click: () => void shell.openExternal(s.siteUrl) },
      { label: 'リモート接続の設定…', click: () => openSettings() },
      {
        label: 'ブラウザからの接続を受け付ける',
        type: 'checkbox',
        enabled: s.loggedIn,
        checked: s.enabled && s.loggedIn,
        click: (item) => remote.setEnabled(item.checked),
      },
      { type: 'separator' },
      ...(latest
        ? [
            updateProgress !== null
              ? { label: `nagaya ${latest.version} をダウンロード中…（${Math.floor(updateProgress * 100)}%）`, enabled: false }
              : { label: `再起動して nagaya ${latest.version} に更新…`, click: () => void updateAndRestart(latest) },
          ]
        : []),
      { label: '更新を確認…', click: () => void checkUpdateNow() },
      {
        label: 'ルールのフォルダーを開く',
        click: () => {
          rules.ensureUserDir()
          void shell.openPath(rules.userDir)
        },
      },
      { type: 'separator' },
      { label: '終了', click: () => void quit() },
    ]
    tray.setContextMenu(Menu.buildFromTemplate(template))
  }

  function createTray(): void {
    let img = nativeImage.createFromPath(icon)
    if (process.platform !== 'darwin') img = img.resize({ width: 16, height: 16 })
    tray = new Tray(img)
    // 左クリックでもメニューを出す（Windows は右クリックだけなので）
    tray.on('click', () => tray?.popUpContextMenu())
    updateTray()
  }

  // ---- リモート接続の設定の窓（トレイから開く。これだけが PC 側の画面） ----

  function openSettings(): void {
    if (settingsWin && !settingsWin.isDestroyed()) {
      settingsWin.show()
      settingsWin.focus()
      return
    }
    settingsWin = new BrowserWindow({
      width: 520,
      height: 600,
      resizable: true,
      title: 'nagaya - リモート接続の設定',
      icon,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    })
    if (process.platform !== 'darwin') settingsWin.setMenu(null)
    settingsWin.on('ready-to-show', () => settingsWin?.show())
    settingsWin.on('closed', () => (settingsWin = null))
    settingsWin.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https:/i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) {
      void settingsWin.loadURL(new URL('settings.html', process.env.ELECTRON_RENDERER_URL.replace(/\/?$/, '/')).toString())
    } else {
      void settingsWin.loadFile(join(__dirname, '../renderer/settings.html'))
    }
  }

  const fromSettings = (e: Electron.IpcMainInvokeEvent | Electron.IpcMainEvent): boolean =>
    !!settingsWin && !settingsWin.isDestroyed() && e.sender === settingsWin.webContents

  ipcMain.handle('remote:status', (e) => (fromSettings(e) ? remote.status() : null))
  ipcMain.handle('remote:login', async (e, input: RemoteLoginInput) => {
    if (!fromSettings(e)) return null
    try {
      return { status: await remote.login(input) }
    } catch (err) {
      return { status: remote.status(), error: (err as Error).message }
    }
  })
  ipcMain.handle('remote:logout', (e) => (fromSettings(e) ? remote.logout() : null))
  ipcMain.handle('remote:enabled', (e, enabled: boolean) => (fromSettings(e) ? remote.setEnabled(enabled === true) : null))
  ipcMain.handle('remote:passphrase', (e, passphrase: string) => {
    if (!fromSettings(e)) return null
    try {
      return { status: remote.setPassphrase(String(passphrase ?? '')) }
    } catch (err) {
      return { status: remote.status(), error: (err as Error).message }
    }
  })
  ipcMain.on('remote:open-site', (e) => {
    const url = remote.status().siteUrl
    if (fromSettings(e) && /^https:\/\//i.test(url)) void shell.openExternal(url)
  })

  // ---- 起動 ----

  app.on('second-instance', () => openSettings())
  // 窓を閉じても終わらない（トレイに残る）
  app.on('window-all-closed', () => undefined)

  app.whenReady().then(() => {
    terminals.setRules(rules.get())
    rules.watch((p) => {
      terminals.setRules(p)
      remote.event('rules', p)
    })
    terminals.sync(allTabs())
    terminals.start()
    createTray()
    remote.init()
    updates.start()
    reportUpdateResult()
    // まだログインしていなければ、設定の窓を出す
    if (!remote.status().loggedIn) openSettings()
  })

  app.on('before-quit', () => {
    // トレイの「終了」以外（OS の終了など）で終わるときも、表示は残す
    saveScreens()
    updates.stop()
    terminals.stop()
    remote.stop()
    rules.close()
    ptys.killAll()
  })
}

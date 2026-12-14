/**
 * PC の nagaya（中継機）。画面は持たず、タスクトレイに常駐する。
 * セッションの端末（PTY）を動かし、状態を判定して、ブラウザとのあいだを AppSync Events（とローカル接続）で中継する。
 * 画面と操作はすべてブラウザ（リモート）で行う。トレイからは、リモート接続の設定・終了などだけを行う
 */
import { existsSync } from 'node:fs'
import { release as osRelease } from 'node:os'
import { dirname, join } from 'node:path'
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
import { createCore } from './core'
import { siblingOyaExe } from './oya'
import { siblingFfmpeg } from './speech'
import { OyaTray } from './oyaTray'
import { PENDING_TITLE } from '../oya/daemon'
import { dirWebFiles } from './local/server'
import { configureLog, logFile, logger, logUncaught } from './log'
import { TRAY_NAME, trayDataDir } from './paths'
import { cleanupAfterUpdate, downloadUpdate, installUpdate, localRelease, selfUpdateUnsupported, takeUpdateResult } from './selfUpdate'
import { UpdateChecker } from './update'
import type { ReleaseInfo } from '@shared/version'

const APP_ID = 'io.github.perorin0418.nagaya'

// 名前と設定の場所を nagaya-tray にそろえる（二重起動の確かめも、設定の場所で行うので、その前に）
app.setName(TRAY_NAME)
app.setPath('userData', trayDataDir())

// ログ（userData/logs/nagaya-tray.log）。二重起動で終わる 2 つ目も、そのことを残す
configureLog({ file: join(app.getPath('userData'), 'logs', 'nagaya-tray.log') })
const log = logger('tray')
const updateLog = logger('update')
logUncaught((err) => {
  // 既定の動き（エラーのダイアログを出して動き続ける）に合わせる
  dialog.showErrorBox('nagaya で想定していないエラーが起きました', `${(err as Error)?.stack ?? String(err)}\n\nログ: ${logFile()}`)
})

// 2つ目を起動したら、1つ目の設定の窓を出して終わる（同じセッションが二重に起動しないように）
if (!app.requestSingleInstanceLock()) {
  log.info(`ほかの nagaya が動いているので終わります（pid ${process.pid}）`)
  app.quit()
} else {
  main()
}

function main(): void {
  log.info(
    `nagaya ${app.getVersion()} を起動しました（pid ${process.pid}、${process.platform} ${osRelease()} ${process.arch}、` +
      `Electron ${process.versions.electron}、Node ${process.versions.node}、${app.isPackaged ? '配布物' : '開発中'}、` +
      `実行ファイル ${process.execPath}、設定 ${app.getPath('userData')}）`,
  )
  // 画面・GPU・ユーティリティのプロセスが落ちたら残す
  app.on('render-process-gone', (_e, wc, d) => log.error(`画面のプロセスが終わりました（${d.reason}、終了コード ${d.exitCode}、${wc.getURL()}）`))
  app.on('child-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit') log.error(`子のプロセスが終わりました（${d.type}${d.name ? ` ${d.name}` : ''}、${d.reason}、終了コード ${d.exitCode}）`)
  })
  if (process.platform === 'win32') app.setAppUserModelId(APP_ID)
  // macOS ではドックに出さない（トレイだけ）
  app.dock?.hide()

  let tray: Tray | null = null
  let settingsWin: BrowserWindow | null = null
  // 通知は参照を持っておかないと GC されてクリックが効かなくなる
  let updateNotification: Notification | null = null

  const core = createCore({
    dataDir: app.getPath('userData'),
    bundledRules: app.isPackaged ? join(process.resourcesPath, 'rules') : join(app.getAppPath(), 'rules'),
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
    onTabsChanged: () => updateTray(),
    // ローカル接続で配るブラウザ用の画面（配布物では resources/web、開発中は npm run build:web で作る dist-web）
    webFiles: () => {
      const dir = app.isPackaged ? join(process.resourcesPath, 'web') : join(app.getAppPath(), 'dist-web')
      return existsSync(join(dir, 'index.html')) ? dirWebFiles(dir) : null
    },
    // 大家デーモン（配布物では nagaya-tray.exe と同じフォルダーの nagaya-oya.exe。Windows 用だけ同梱）。設定の場所に oya/ があれば動かす
    oyaExe: app.isPackaged ? siblingOyaExe(process.execPath) : (process.env.NAGAYA_OYA ?? null),
    // 読み上げの音声を MP3 にする ffmpeg（配布物では nagaya-tray.exe と同じフォルダーの ffmpeg.exe。Windows 用だけ同梱）
    ffmpegExe: siblingFfmpeg(process.execPath),
    // 大家の作業が終わったなどの知らせは、ブラウザに加えて OS の通知でも出す（承認を待つ案はトレイの見張りが出す）
    onNotify: (n) => {
      if (n.title !== PENDING_TITLE) oyaTray.toast(n.title, n.body)
    },
    updateStatus: () => updateStatus(),
    // ブラウザから頼まれた更新。ダウンロードには時間がかかるので、始めたことだけをすぐ返す
    updateAndRestart: async () => {
      const latest = updates.latest
      const blocker = updateBlocker(latest)
      if (blocker || !latest) throw new Error(blocker ?? '最新の版です')
      updateLog.info(`ブラウザから更新を頼まれました: ${latest.version}`)
      void runUpdate(latest, (message, detail) => core.notice(message, detail))
      return { version: latest.version }
    },
  })
  const { store, rules, terminals, remote } = core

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
    log.info(`終わります（動いているタブ ${n} 枚）`)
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
  }, (input, init) => net.fetch(input as string, init), localRelease)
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
      updateLog.warn(`再起動して更新できません: ${blocker}`)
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
    updateLog.info(`トレイから更新を始めます: ${release.version}`)
    await runUpdate(release, (message, detail) => void dialog.showMessageBox({ type: 'error', message, detail }))
  }

  /**
   * 更新する: zip をダウンロード → 展開してファイルを置き換える → 表示を残して終わり、新しい版で起動し直す。
   * 失敗したら onError で知らせる（トレイからならダイアログ、ブラウザからならブラウザへの知らせ）
   */
  async function runUpdate(release: ReleaseInfo, onError: (message: string, detail: string) => void): Promise<void> {
    const asset = release.winZip!
    updateLog.info(`${app.getVersion()} → ${release.version} に更新します（実行ファイル ${process.execPath}）`)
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
      updateLog.error('更新をダウンロードできませんでした', e)
      updateProgress = null
      updateTray()
      onError('更新をダウンロードできませんでした', `${(e as Error).message}\nログ: ${logFile()}`)
      return
    }
    try {
      await installUpdate(zip, release.version)
    } catch (e) {
      // nagaya のフォルダーには何もしていないので、古い版のまま動き続ける
      updateLog.error(`更新を入れられませんでした（${app.getVersion()} のまま動き続けます）`, e)
      updateProgress = null
      updateTray()
      onError('更新を入れられませんでした', `${(e as Error).message}\n今の版（${app.getVersion()}）のまま動いています。\nログ: ${logFile()}`)
      return
    }
    // 更新役が動き始めたので終わる（更新役が、終わるのを待って置き換え、nagaya を起動する）
    updateLog.info('終わります（更新役が置き換えて起動し直します）')
    // 終わりの処理が止まっても、確実に終わらせる（更新役は 60 秒まで待つ）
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
    if (r.type === 'ok') updateLog.info(`更新して起動し直しました（${r.version} を入れ、今の版は ${app.getVersion()}）`)
    else updateLog.error(`前回の更新の結果: 失敗（${r.message}）`)
    if (r.type === 'ok') {
      if (Notification.isSupported()) new Notification({ title: `nagaya ${app.getVersion()} に更新しました`, body: '' }).show()
    } else {
      void dialog.showMessageBox({ type: 'error', message: '更新できませんでした', detail: `${r.message}\n今の版は ${app.getVersion()} です。` })
    }
  }

  // ---- トレイ ----

  function localLine(): string {
    const l = remote.status().local
    if (!l.enabled) return 'ローカル接続: 閉じています'
    if (!l.running) return `ローカル接続: 開けません${l.detail ? `（${l.detail}）` : ''}`
    return `ローカル接続: ポート ${l.port}（つながっているブラウザ ${l.clients}）`
  }

  function statusLine(): string {
    const s = remote.status()
    if (!s.loggedIn) return 'リモート: ログインしていません'
    if (!s.enabled) return 'リモート: つないでいません'
    if (s.connection === 'connected') return s.watching > 0 ? `リモート: つながっています（見られているタブ ${s.watching}）` : 'リモート: つながっています'
    if (s.connection === 'connecting') return 'リモート: つないでいます…'
    return 'リモート: 切れています（つなぎ直します）'
  }

  // 大家（docs/oya.md）。Windows では、人がコマンドを打たずに、トレイのメニューと OS の窓で使う
  const oyaTray = new OyaTray({
    dataDir: app.getPath('userData'),
    call: (method, params) => core.controlApi.call(method, params),
    refresh: () => updateTray(),
    updateDesk: () => core.updateOyaDesk(),
    log: (m) => logger('oya').info(m),
  })

  function updateTray(): void {
    if (!tray) return
    const s = remote.status()
    const tabs = core.allTabs()
    const blocked = core.blockedCount()
    tray.setToolTip(`nagaya${blocked > 0 ? `（確認待ち ${blocked}）` : ''}\n${statusLine()}\n${localLine()}`)
    const latest = updates.latest
    const template: MenuItemConstructorOptions[] = [
      { label: `nagaya ${app.getVersion()}`, enabled: false },
      { label: statusLine(), enabled: false },
      { label: localLine(), enabled: false },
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
      {
        label: 'ローカル接続（LAN）を開く',
        type: 'checkbox',
        enabled: s.hasPassphrase,
        checked: s.local.enabled,
        click: (item) => {
          remote.setLocal({ enabled: item.checked }).catch((e: Error) => {
            log.warn('ローカル接続を開けません', e)
            void dialog.showMessageBox({ type: 'warning', message: 'ローカル接続を開けません', detail: e.message })
          })
        },
      },
      ...(s.local.running ? [{ label: 'ローカル接続をこの PC のブラウザで開く', click: () => void shell.openExternal(s.local.urls.at(-1)!) }] : []),
      { type: 'separator' },
      ...(latest
        ? [
            updateProgress !== null
              ? { label: `nagaya ${latest.version} をダウンロード中…（${Math.floor(updateProgress * 100)}%）`, enabled: false }
              : { label: `再起動して nagaya ${latest.version} に更新…`, click: () => void updateAndRestart(latest) },
          ]
        : []),
      ...oyaTray.menu(),
      { type: 'separator' },
      { label: '更新を確認…', click: () => void checkUpdateNow() },
      {
        label: 'ルールのフォルダーを開く',
        click: () => {
          rules.ensureUserDir()
          void shell.openPath(rules.userDir)
        },
      },
      { label: 'ログのフォルダーを開く', click: () => void shell.openPath(dirname(logFile()!)) },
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
      height: 720,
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
      log.warn('ログインできませんでした', err)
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
  ipcMain.handle('remote:local', async (e, opts: { enabled: boolean; port?: number }) => {
    if (!fromSettings(e)) return null
    try {
      return { status: await remote.setLocal({ enabled: opts?.enabled === true, ...(opts?.port !== undefined ? { port: Number(opts.port) } : {}) }) }
    } catch (err) {
      return { status: remote.status(), error: (err as Error).message }
    }
  })
  ipcMain.handle('oya:status', (e) => (fromSettings(e) ? oyaTray.status() : null))
  ipcMain.handle('oya:passphrase', (e, passphrase: string) => {
    if (!fromSettings(e)) return null
    try {
      oyaTray.setPassphrase(String(passphrase ?? ''))
      return {}
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('oya:desk', async (e, d: { profile: string; command: string; agent: string }) => {
    if (!fromSettings(e)) return null
    try {
      await oyaTray.setDesk({ profile: String(d?.profile ?? ''), command: String(d?.command ?? ''), agent: String(d?.agent ?? '') })
      return {}
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.on('oya:review', (e) => {
    if (fromSettings(e)) void oyaTray.review()
  })

  ipcMain.on('remote:open-local', (e, url: string) => {
    // 今開いているローカル接続の URL だけを開く
    if (fromSettings(e) && remote.status().local.urls.includes(String(url))) void shell.openExternal(String(url))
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
    core.start()
    createTray()
    oyaTray.start()
    updates.start()
    reportUpdateResult()
    cleanupAfterUpdate()
    // まだログインしておらず、ローカル接続も開かない設定なら、設定の窓を出す
    const st = remote.status()
    if (!st.loggedIn && !st.local.enabled) openSettings()
  })

  app.on('before-quit', () => {
    // トレイの「終了」以外（OS の終了など）で終わるときも、表示は残す
    log.info('終わりの処理をします（before-quit）')
    updates.stop()
    oyaTray.stop()
    core.shutdown()
  })
}

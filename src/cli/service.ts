#!/usr/bin/env node
/**
 * nagaya-service: 画面のない Linux（サーバー）で動かす中継機。Electron を使わない。
 * 中身はタスクトレイ版（nagaya-tray）と同じ（src/main/core.ts）。設定は ~/.config/nagaya-service/（NAGAYA_SERVICE_DIR で変えられる）。
 * 動いている中継機の操作（セッションの作成など）は nagaya-cli が受け持つ（src/cli/cli.ts）。
 *
 *   nagaya-service login            ログインし、通信の暗号化の合言葉を決める
 *   nagaya-service run              動かす（systemd などから。Ctrl+C か SIGTERM で終わる）
 *   nagaya-service passphrase       合言葉を変える
 *   nagaya-service local on|off     ローカル接続（LAN から AWS を通さずにつなぐ口）を開く・閉じる
 *   nagaya-service status           ログイン・接続の設定を出す
 *   nagaya-service logout           ログアウトする
 *   nagaya-service install-service  systemd（ユーザー）のユニットを置く
 *   nagaya-service update-apply     （root で、nagaya-service-update.service から）依頼を受けて新しい版の rpm・deb を入れる
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCore } from '../main/core'
import { configureLog, logger, logUncaught } from '../main/log'
import { CLI_NAME, serviceDataDir } from '../main/paths'
import { bundledRulesDir, bundledWebFiles, isSingleExecutable } from './native'
import { applyUpdate, EXIT_FOR_UPDATE, ServiceUpdater } from './serviceUpdate'
import type { FetchLike } from '@shared/remote/cognito'

const VERSION = typeof __NAGAYA_VERSION__ === 'string' ? __NAGAYA_VERSION__ : '0.0.0'
declare const __NAGAYA_VERSION__: string

const here = dirname(fileURLToPath(import.meta.url))

const dataDir = serviceDataDir

const fetchFn: FetchLike = (url, init) =>
  fetch(url, init.method === 'GET' ? { method: 'GET', headers: init.headers } : init).then((r) => ({
    ok: r.ok,
    status: r.status,
    json: () => r.json(),
  }))

const serviceLog = logger('service')
const log = (msg: string): void => serviceLog.info(msg)
const updateLog = logger('update')

/** ログのファイル（設定の場所の logs/nagaya-service.log） */
const logPath = (): string => join(dataDir(), 'logs', 'nagaya-service.log')
/** root で動かす更新のログ（中継機のユーザーからも読める場所） */
const UPDATE_LOG = '/var/lib/nagaya-service/update/update.log'

/** 新しい版が入ったときに呼ぶ（run で、中継機を終わらせるものに差し替える） */
let onUpdateInstalled = (_version: string): void => undefined

const updater = new ServiceUpdater({ version: VERSION, log: (m) => updateLog.info(m), onInstalled: (v) => onUpdateInstalled(v) })

function makeCore(onStatus?: () => void, control = false) {
  return createCore({
    onStatus,
    // 操作の窓口は、動かすとき（run）だけ開く
    control,
    log,
    dataDir: dataDir(),
    bundledRules: bundledRulesDir(existsSync(join(here, 'rules')) ? join(here, 'rules') : join(here, '..', 'rules')),
    version: VERSION,
    fetch: fetchFn,
    webFiles: () => bundledWebFiles(existsSync(join(here, 'dist-web')) ? join(here, 'dist-web') : join(here, '..', 'dist-web')),
    // nagaya-service には OS の鍵の仕組みがないので、ファイル（中の人だけが読める 600）にそのまま置く
    secrets: { available: () => false, encrypt: (v) => v, decrypt: (v) => v },
    // rpm・deb で入れたものは、root の更新ユニットに依頼して入れ直す（src/cli/serviceUpdate.ts）
    updateStatus: () => updater.status(),
    updateAndRestart: () => updater.request(),
  })
}

// ---- 端末で聞く ----

/** 1 行を聞く。hidden なら打った文字を出さない（パスワード・合言葉） */
function ask(question: string, opts: { hidden?: boolean; def?: string } = {}): Promise<string> {
  const { stdin, stdout } = process
  const prompt = `${question}${opts.def ? `（空なら ${opts.def}）` : ''}: `
  return new Promise((done, fail) => {
    stdout.write(prompt)
    if (!stdin.isTTY) {
      // 端末でなければ、1 行読む
      let buf = ''
      const onData = (d: Buffer): void => {
        buf += d.toString('utf8')
        const i = buf.indexOf('\n')
        if (i < 0) return
        stdin.off('data', onData)
        stdin.pause()
        done(buf.slice(0, i).replace(/\r$/, '') || opts.def || '')
      }
      stdin.on('data', onData)
      stdin.resume()
      return
    }
    let value = ''
    stdin.setRawMode(true)
    stdin.resume()
    stdin.setEncoding('utf8')
    const onKey = (s: string): void => {
      for (const ch of s) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false)
          stdin.pause()
          stdin.off('data', onKey)
          stdout.write('\n')
          return done(value || opts.def || '')
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false)
          stdout.write('\n')
          return fail(new Error('やめました'))
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value) {
            value = [...value].slice(0, -1).join('')
            if (!opts.hidden) stdout.write('\b \b')
          }
          continue
        }
        value += ch
        if (!opts.hidden) stdout.write(ch)
      }
    }
    stdin.on('data', onKey)
  })
}

/** --name 値 の形の引数 */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

// ---- コマンド ----

async function login(args: string[]): Promise<void> {
  const core = makeCore()
  const st = core.remote.status()
  const siteUrl = flag(args, 'site') ?? (await ask('サイトの URL', { def: st.siteUrl || undefined }))
  const username = flag(args, 'user') ?? (await ask('ユーザー名', { def: st.username || undefined }))
  const password = process.env.NAGAYA_PASSWORD ?? (await ask('パスワード', { hidden: true }))
  const pcName = flag(args, 'pc-name') ?? (await ask('この PC の名前', { def: st.pcName || hostname() }))
  let passphrase = process.env.NAGAYA_PASSPHRASE
  if (passphrase === undefined) {
    passphrase = await ask(
      st.hasPassphrase ? '通信の暗号化の合言葉（変えるときだけ。空なら今のまま）' : '通信の暗号化の合言葉（12 文字以上。ブラウザでも同じものを入れる）',
      { hidden: true },
    )
    if (passphrase && (await ask('合言葉（もう一度）', { hidden: true })) !== passphrase) throw new Error('2 つの合言葉が違います')
  }
  const s = await core.remote.login({ siteUrl, username, password, pcName, passphrase })
  core.remote.stop()
  console.log(`ログインしました（${s.username}・この PC の名前: ${s.pcName}）。`)
  console.log('nagaya-service run で動かします（systemd で常駐させるなら nagaya-service install-service）。動いているなら、起動し直してください。')
}

async function passphrase(): Promise<void> {
  const core = makeCore()
  let p = process.env.NAGAYA_PASSPHRASE
  if (p === undefined) {
    p = await ask('新しい合言葉（12 文字以上）', { hidden: true })
    if ((await ask('合言葉（もう一度）', { hidden: true })) !== p) throw new Error('2 つの合言葉が違います')
  }
  core.remote.setPassphrase(p)
  core.remote.stop()
  console.log('合言葉を変えました。ブラウザでは、新しい合言葉を入れ直してください。動いているなら、起動し直してください。')
}

async function local(args: string[]): Promise<void> {
  const core = makeCore()
  const [mode] = args
  const port = flag(args, 'port')
  if (mode !== 'on' && mode !== 'off') throw new Error('使い方: nagaya-service local on [--port 番号] | off')
  core.remote.configureLocal({ enabled: mode === 'on', ...(port !== undefined ? { port: Number(port) } : {}) })
  const l = core.remote.status().local
  console.log(mode === 'on' ? `ローカル接続を開く設定にしました（ポート ${l.port}）。` : 'ローカル接続を閉じる設定にしました。')
  console.log('動いているなら、起動し直してください。')
}

function status(): void {
  const s = makeCore().remote.status()
  console.log(`設定の場所:     ${dataDir()}`)
  console.log(`サイト:         ${s.siteUrl || '（なし）'}`)
  console.log(`ユーザー名:     ${s.username || '（なし）'}`)
  console.log(`この PC の名前: ${s.pcName}`)
  console.log(`ログイン:       ${s.loggedIn ? '済み' : 'まだ'}`)
  console.log(`暗号化の合言葉: ${s.hasPassphrase ? '決めてある' : 'まだ'}`)
  console.log(`つなぐ設定:     ${s.enabled ? 'オン' : 'オフ'}`)
  console.log(`ローカル接続:   ${s.local.enabled ? `開く（ポート ${s.local.port}）` : '閉じる'}`)
}

function logout(): void {
  makeCore().remote.logout()
  console.log('ログアウトしました。')
}

function run(): void {
  // 落ちる前のエラーを残してから、0・2 以外で終わる（systemd の Restart=on-failure で起動し直す）
  logUncaught(() => setTimeout(() => process.exit(1), 100))
  // 接続の状態が変わったときのログは、中継機の本体（src/main/core.ts の [remote]）が書く
  const core = makeCore(undefined, true)
  const st = core.remote.status()
  if (!st.hasPassphrase || (!st.loggedIn && !st.local.enabled)) {
    console.error('先に nagaya-service login で、ログインと合言葉の設定をしてください。')
    console.error('AWS を使わずローカル接続だけで使うなら、nagaya-service passphrase で合言葉を決め、nagaya-service local on で開く設定にしてください。')
    process.exit(2)
  }
  if (st.loggedIn && !st.enabled) core.remote.setEnabled(true)
  log(
    `nagaya-service ${VERSION} を起動しました（pid ${process.pid}、実行ファイル ${process.execPath}、設定 ${dataDir()}、ログ ${logPath()}` +
      `${process.env.INVOCATION_ID ? '、systemd から' : ''}）`,
  )
  core.start()
  if (st.local.enabled) {
    // 開けたら、ブラウザで開く URL を出す
    const waitLocal = setInterval(() => {
      const l = core.remote.status().local
      if (!l.running && !l.detail) return
      clearInterval(waitLocal)
      if (l.running) log(`ローカル接続を開きました: ${l.urls.join(' ')}（証明書の指紋 ${l.fingerprint}）`)
      else log(`ローカル接続を開けません: ${l.detail}`)
    }, 200)
  }
  let stopping = false
  const stop = (why: string, code = 0): void => {
    if (stopping) return
    stopping = true
    log(`${why}ので終わります（表示を残し、プロセスを終えます）`)
    core.shutdown()
    // 「いなくなった」を送る時間を待ってから終わる
    setTimeout(() => process.exit(code), 1000)
  }
  process.on('SIGINT', () => stop('SIGINT を受けた'))
  process.on('SIGTERM', () => stop('SIGTERM を受けた'))
  // 新しい版が入ったら、0・2 以外で終わり、systemd（Restart=on-failure）に新しい版で起動し直してもらう
  onUpdateInstalled = (v) => stop(`${v} に更新した`, EXIT_FOR_UPDATE)
}

function installService(): void {
  // rpm・deb で入れたときは、パッケージのユニットを使う
  if (existsSync('/usr/lib/systemd/system/nagaya-service@.service')) {
    console.log('パッケージで入れたユニットがあります。次のどちらかで常駐させます:')
    console.log(`  sudo systemctl enable --now nagaya-service@${process.env.USER ?? '<ユーザー名>'}   # OS の起動と同時に動かす`)
    console.log('  systemctl --user enable --now nagaya-service               # このユーザーのサービスとして動かす（ログアウト後も動かすには sudo loginctl enable-linger）')
    return
  }
  const dir = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd', 'user')
  const file = join(dir, 'nagaya-service.service')
  // 1 つの実行ファイルなら、それ自身を動かす（node で .cjs を動かしているなら node と .cjs）
  const exec = isSingleExecutable() ? process.execPath : `${process.execPath} ${fileURLToPath(import.meta.url)}`
  const unit = `[Unit]
Description=nagaya-service (ブラウザから Claude Code のセッションを見る・操作する中継機)
After=network-online.target

[Service]
ExecStart=${exec} run
Restart=on-failure
RestartSec=5
${process.env.NAGAYA_SERVICE_DIR ? `Environment=NAGAYA_SERVICE_DIR=${dataDir()}\n` : ''}
[Install]
WantedBy=default.target
`
  mkdirSync(dir, { recursive: true })
  writeFileSync(file, unit, 'utf8')
  console.log(`置きました: ${file}`)
  console.log('次のコマンドで常駐させます:')
  console.log('  systemctl --user daemon-reload')
  console.log('  systemctl --user enable --now nagaya-service')
  console.log('ログアウトしても動かし続けるには（一度だけ）:')
  console.log(`  sudo loginctl enable-linger ${process.env.USER ?? '<ユーザー名>'}`)
  console.log('ログを見る: journalctl --user -u nagaya-service -f')
}

function help(): void {
  console.log(`nagaya-service ${VERSION}（nagaya の画面のない中継機）

使い方: nagaya-service <コマンド>
  login            ログインし、通信の暗号化の合言葉を決める
                   （--site URL --user 名前 --pc-name 名前。パスワードと合言葉は
                    環境変数 NAGAYA_PASSWORD・NAGAYA_PASSPHRASE でも渡せる）
  run              動かす（Ctrl+C か SIGTERM で終わる）
  passphrase       合言葉を変える
  local on|off     ローカル接続（LAN から AWS を通さずにつなぐ口）を開く・閉じる
                   （--port 番号。既定は 47470。ログインしていなくても、合言葉があれば使える）
  status           設定を出す
  logout           ログアウトする
  install-service  systemd（ユーザー）のユニットを置く
  update-apply     （root で。nagaya-service-update.service が動かす）更新の依頼を受けて、
                   新しい版の rpm・deb を入れる

動いている中継機の操作（セッションの作成・削除、状態の待ち合わせ、入力など）は ${CLI_NAME} を使う。

設定の場所: ${dataDir()}（環境変数 NAGAYA_SERVICE_DIR で変えられる）`)
}

async function main(): Promise<void> {
  const [cmd = 'help', ...args] = process.argv.slice(2)
  // 設定を変えるコマンドと run は、設定の場所のログに書く（run は標準出力にも出し、systemd のジャーナルに入れる）
  if (['login', 'run', 'passphrase', 'local', 'logout'].includes(cmd)) configureLog({ file: logPath(), echo: cmd === 'run' })
  // root の更新は、中継機のユーザーからも読める場所に書く（標準出力は nagaya-service-update のジャーナルに入る）
  if (cmd === 'update-apply') configureLog({ file: process.getuid?.() === 0 ? UPDATE_LOG : null, echo: true })
  switch (cmd) {
    case 'login':
      await login(args)
      break
    case 'run':
      run()
      return
    case 'passphrase':
      await passphrase()
      break
    case 'local':
      await local(args)
      break
    case 'status':
      status()
      break
    case 'logout':
      logout()
      break
    case 'install-service':
      installService()
      break
    case 'update-apply':
      await applyUpdate(VERSION, (m) => updateLog.info(m))
      break
    case 'help':
    case '--help':
    case '-h':
      help()
      break
    case '--version':
    case 'version':
      console.log(VERSION)
      break
    default:
      console.error(`知らないコマンドです: ${cmd}`)
      help()
      process.exit(2)
  }
  // 接続などが残っていても終わる
  setTimeout(() => process.exit(0), 300)
}

main().catch((e: Error) => {
  serviceLog.error('失敗しました', e)
  console.error(e.message)
  process.exit(1)
})

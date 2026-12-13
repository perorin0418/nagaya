/**
 * 再起動して更新する（Windows の zip 版）。PowerShell などの外のプログラムは使わない。
 *
 * 1. リリースの zip を一時フォルダーにダウンロードし、大きさと SHA-256 を確かめる（downloadUpdate）
 * 2. zip を stage に展開し、更新役（src/main/updateHelper.cjs）を起動する（installUpdate）
 *    - 更新役は、展開した新しい版の nagaya-tray.exe を Node として（ELECTRON_RUN_AS_NODE=1）動かす。app.asar は開かない
 *    - 更新役が動き始めた印（started）を待つ。来なければ更新をやめ、今の版のまま動き続ける（起動の失敗・終了コードをログに残す）
 * 3. 印が来たら nagaya は終わる。更新役は nagaya が終わるのを待ってから置き換え、nagaya を起動する
 *    （動いている nagaya は app.asar などを、名前を変えさせない開き方で開いたままにするので、動いている間は置き換えられない）
 * 4. 結果は userData/update-result.txt に書き、次に起動した nagaya が読む
 *
 * ファイルの読み書きは、asar の扱いのない fs で行う（Electron の fs は app.asar をフォルダーとして扱うため。src/main/realFs.ts）。
 * 各段階をログ（[update]）に残す。
 * 前の版にしかないファイルは消さない（展開したフォルダーに利用者が置いたものを消さないように）。
 *
 * リリースの前に試すため、環境変数 NAGAYA_UPDATE_ZIP に zip（nagaya-tray-<版>-win-x64.zip）のパスを入れて起動すると、
 * GitHub ではなく、その zip を「最新の版」として扱う（localRelease。docs/release.md）。
 */
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, net } from 'electron'
import type { ReleaseAsset, ReleaseInfo } from '@shared/version'
import { logFile, logger } from './log'
import { realFs } from './realFs'
import { cleanupOldFiles } from './selfReplace'
import { unzip } from './unzip'
import helperScript from './updateHelper.cjs?raw'

const fs = realFs()
const log = logger('update')

/** 更新したあとの結果のファイル（更新の前に書き、次に起動したときに読んで消す） */
const resultFile = (): string => join(app.getPath('userData'), 'update-result.txt')
const workDir = (): string => join(app.getPath('temp'), 'nagaya-update')

/** 再起動して更新できるか。できなければ、その理由 */
export function selfUpdateUnsupported(): string | null {
  if (process.platform !== 'win32') return 'Windows の版だけが対応しています'
  if (!app.isPackaged) return '開発中の起動では使えません'
  if (basename(process.execPath).toLowerCase() !== 'nagaya-tray.exe') return '実行ファイルの名前が nagaya-tray.exe ではありません'
  try {
    fs.accessSync(dirname(process.execPath), fs.constants.W_OK)
  } catch {
    return `nagaya のフォルダーに書き込めません（${dirname(process.execPath)}）`
  }
  return null
}

/**
 * 試すための zip（環境変数 NAGAYA_UPDATE_ZIP）。あれば、それを最新のリリースとして扱う。
 * 名前は nagaya-tray-<版>-win-x64.zip（版はそこから読む）
 */
export function localRelease(): ReleaseInfo | null {
  const path = process.env.NAGAYA_UPDATE_ZIP
  if (!path) return null
  const m = /^nagaya-tray-(\d+\.\d+\.\d+)-win-x64\.zip$/.exec(basename(path))
  if (!m || !fs.existsSync(path)) {
    log.warn(`NAGAYA_UPDATE_ZIP が使えません（名前が nagaya-tray-<版>-win-x64.zip でないか、ファイルがありません）: ${path}`)
    return null
  }
  const size = fs.statSync(path).size
  return {
    version: m[1],
    url: path,
    winZip: { name: basename(path), url: path, size, sha256: null, localPath: path },
    serviceRpm: null,
    serviceDeb: null,
  }
}

/** zip をダウンロードして確かめ、置いた場所を返す */
export async function downloadUpdate(asset: ReleaseAsset, onProgress: (ratio: number) => void): Promise<string> {
  const dir = workDir()
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const file = join(dir, asset.name)
  if (asset.localPath) {
    log.info(`試すための zip を使います（NAGAYA_UPDATE_ZIP）: ${asset.localPath}`)
    fs.copyFileSync(asset.localPath, file)
    onProgress(1)
    return file
  }
  log.info(`ダウンロードを始めます: ${asset.url}（${asset.size} バイト、SHA-256 ${asset.sha256 ?? 'なし'}）→ ${file}`)
  const res = await net.fetch(asset.url, { headers: { 'User-Agent': 'nagaya' }, cache: 'no-store' })
  if (!res.ok || !res.body) throw new Error(`ダウンロードできませんでした（${res.status}）`)
  const hash = createHash('sha256')
  let received = 0
  const body = Readable.fromWeb(res.body as import('node:stream/web').ReadableStream<Uint8Array>)
  body.on('data', (chunk: Buffer) => {
    hash.update(chunk)
    received += chunk.length
    onProgress(Math.min(received / asset.size, 1))
  })
  await pipeline(body, fs.createWriteStream(file))
  if (received !== asset.size) throw new Error(`大きさが合いません（${received} / ${asset.size} バイト）`)
  const digest = hash.digest('hex')
  if (asset.sha256 && digest !== asset.sha256) throw new Error(`SHA-256 が合いません（ダウンロードが壊れています。期待 ${asset.sha256}、実際 ${digest}）`)
  log.info(`ダウンロードしました（${received} バイト、SHA-256 ${digest}）`)
  return file
}

/** 更新役が動き始めた印を待つ長さ */
const HELPER_START_TIMEOUT_MS = 20_000

/**
 * ダウンロードした zip を展開し、更新役を起動して、動き始めたのを確かめる。
 * 確かめられたら返す（このあと nagaya を終わらせること。置き換えと起動し直しは更新役が行う）。
 * 失敗したら例外を投げる（nagaya のフォルダーには何もしていないので、今の版のまま動き続けられる）
 */
export async function installUpdate(zip: string, version: string): Promise<void> {
  const dir = dirname(zip)
  const stage = join(dir, 'stage')
  fs.rmSync(stage, { recursive: true, force: true })
  log.info(`展開します: ${zip} → ${stage}`)
  let files = await unzip(zip, stage)
  log.info(`展開しました（${files.length} ファイル）`)
  // zip の中が 1 つのフォルダーにまとまっていれば、その中を使う
  let src = stage
  if (!fs.existsSync(join(src, 'nagaya-tray.exe'))) {
    const dirs = fs.readdirSync(stage, { withFileTypes: true }).filter((d) => d.isDirectory())
    if (dirs.length === 1 && fs.existsSync(join(stage, dirs[0].name, 'nagaya-tray.exe'))) {
      src = join(stage, dirs[0].name)
      const prefix = `${dirs[0].name}/`
      files = files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length))
    }
  }
  const helperExe = join(src, 'nagaya-tray.exe')
  if (!fs.existsSync(helperExe)) throw new Error('zip の中に nagaya-tray.exe がありません')

  const token = randomBytes(8).toString('hex')
  const script = join(dir, 'update-helper.cjs')
  const argsFile = join(dir, 'update-helper.json')
  const startedFile = join(dir, `update-helper-started-${token}`)
  fs.writeFileSync(script, helperScript, 'utf8')
  fs.rmSync(resultFile(), { force: true })
  fs.writeFileSync(
    argsFile,
    JSON.stringify({
      parentPid: process.pid,
      src,
      dest: dirname(process.execPath),
      exe: process.execPath,
      files,
      resultFile: resultFile(),
      logFile: logFile(),
      startedFile,
      version,
    }),
    'utf8',
  )
  await launchHelper(helperExe, script, argsFile, startedFile)
  log.info(`更新役が動き始めました。nagaya を終わらせ、更新役が ${version} に置き換えて起動し直します`)
}

/** 更新役を起動し、動き始めた印（startedFile）を待つ。来なければ止めて、例外を投げる */
function launchHelper(exe: string, script: string, argsFile: string, startedFile: string): Promise<void> {
  return new Promise((resolve, reject) => {
    log.info(`更新役を起動します: ${exe} ${script}（ELECTRON_RUN_AS_NODE=1）`)
    let settled = false
    const finish = (err: Error | null): void => {
      if (settled) return
      settled = true
      clearInterval(poll)
      clearTimeout(timer)
      if (err) {
        try {
          child.kill()
        } catch {
          // もう終わっている
        }
        reject(err)
      } else resolve()
    }
    const child = spawn(exe, [script, argsFile], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      cwd: dirname(script),
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    })
    child.once('spawn', () => log.info(`更新役のプロセスができました（pid ${child.pid}）`))
    child.once('error', (e) => {
      log.error('更新役を起動できませんでした', e)
      finish(new Error(`更新役を起動できませんでした（${(e as NodeJS.ErrnoException).code ?? e.message}）`))
    })
    child.once('exit', (code, signal) => {
      // 動き始めた印より先に終わったら、失敗
      if (!fs.existsSync(startedFile)) {
        log.error(`更新役が、動き始める前に終わりました（終了コード ${code}、シグナル ${signal}）`)
        finish(new Error(`更新役が、動き始める前に終わりました（終了コード ${code}）`))
      }
    })
    const poll = setInterval(() => {
      if (fs.existsSync(startedFile)) {
        child.unref()
        finish(null)
      }
    }, 100)
    const timer = setTimeout(() => {
      log.error(`更新役が ${HELPER_START_TIMEOUT_MS / 1000} 秒たっても動き始めませんでした`)
      finish(new Error(`更新役が ${HELPER_START_TIMEOUT_MS / 1000} 秒たっても動き始めませんでした`))
    }, HELPER_START_TIMEOUT_MS)
  })
}

/** 起動したとき: 前の更新で退けた古いファイルを消す */
export function cleanupAfterUpdate(): void {
  if (process.platform !== 'win32' || !app.isPackaged) return
  cleanupOldFiles(dirname(process.execPath))
}

export type UpdateResult = { type: 'ok'; version: string } | { type: 'error'; message: string }

/** 前回の更新の結果を読んで消す（なければ null） */
export function takeUpdateResult(): UpdateResult | null {
  let text: string
  try {
    text = fs.readFileSync(resultFile(), 'utf8').replace(/^﻿/, '').trim()
  } catch {
    return null
  }
  fs.rmSync(resultFile(), { force: true })
  if (text.startsWith('ok ')) {
    // うまくいったら、ダウンロードした zip などを片付ける（更新役がまだ終わりきっていなければ残る。次の更新の前に消す）
    try {
      fs.rmSync(workDir(), { recursive: true, force: true })
    } catch (e) {
      log.warn(`更新の作業用のフォルダーを消せませんでした（次の更新の前に消します）: ${workDir()}`, e)
    }
    return { type: 'ok', version: text.slice(3).trim() }
  }
  return { type: 'error', message: text.replace(/^error\s*/, '') }
}

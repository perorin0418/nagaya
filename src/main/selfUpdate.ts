/**
 * 再起動して更新する（Windows の zip 版）。外のプログラム（PowerShell など）は使わない。
 *
 * 1. リリースの zip を一時フォルダーにダウンロードし、大きさと SHA-256 を確かめる（downloadUpdate）
 * 2. 動いている nagaya の中で zip を展開し、nagaya のフォルダーのファイルを置き換える（installUpdate）
 *    - 動いているファイルは名前を変えて退け、新しいファイルを同じ名前で置く（src/main/selfReplace.ts）
 *    - 途中で失敗したら元に戻し、古い版のまま動き続ける
 * 3. 置き換えたら、app.relaunch で起動し直す（Electron が、古い nagaya が終わるのを待ってから新しい版を起動する）
 * 4. 結果は userData/update-result.txt に書き、次に起動した nagaya が読む。退けた古いファイルもそのときに消す
 *
 * 前の版にしかないファイルは消さない（展開したフォルダーに利用者が置いたものを消さないように）。
 */
import { createHash } from 'node:crypto'
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { app, net } from 'electron'
import type { ReleaseAsset } from '@shared/version'
import { cleanupOldFiles, replaceFiles } from './selfReplace'
import { unzip } from './unzip'

/** 更新したあとの結果のファイル（スクリプトが書き、次に起動したときに読んで消す） */
const resultFile = (): string => join(app.getPath('userData'), 'update-result.txt')
const workDir = (): string => join(app.getPath('temp'), 'nagaya-update')

/** 再起動して更新できるか。できなければ、その理由 */
export function selfUpdateUnsupported(): string | null {
  if (process.platform !== 'win32') return 'Windows の版だけが対応しています'
  if (!app.isPackaged) return '開発中の起動では使えません'
  if (basename(process.execPath).toLowerCase() !== 'nagaya-tray.exe') return '実行ファイルの名前が nagaya-tray.exe ではありません'
  try {
    accessSync(dirname(process.execPath), constants.W_OK)
  } catch {
    return `nagaya のフォルダーに書き込めません（${dirname(process.execPath)}）`
  }
  return null
}

/** zip をダウンロードして確かめ、置いた場所を返す */
export async function downloadUpdate(asset: ReleaseAsset, onProgress: (ratio: number) => void): Promise<string> {
  const dir = workDir()
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const file = join(dir, asset.name)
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
  await pipeline(body, createWriteStream(file))
  if (received !== asset.size) throw new Error(`大きさが合いません（${received} / ${asset.size} バイト）`)
  if (asset.sha256 && hash.digest('hex') !== asset.sha256) throw new Error('SHA-256 が合いません（ダウンロードが壊れています）')
  return file
}

/**
 * ダウンロードした zip を展開し、nagaya のフォルダーのファイルを置き換える。
 * 置き換えたら結果のファイルに書く（このあと app.relaunch と終了をすること）。失敗したら元に戻して例外を投げる
 */
export async function installUpdate(zip: string, version: string): Promise<void> {
  const stage = join(dirname(zip), 'stage')
  rmSync(stage, { recursive: true, force: true })
  let files = await unzip(zip, stage)
  // zip の中が 1 つのフォルダーにまとまっていれば、その中を使う
  let src = stage
  if (!existsSync(join(src, 'nagaya-tray.exe'))) {
    const dirs = readdirSync(stage, { withFileTypes: true }).filter((d) => d.isDirectory())
    if (dirs.length === 1 && existsSync(join(stage, dirs[0].name, 'nagaya-tray.exe'))) {
      src = join(stage, dirs[0].name)
      const prefix = `${dirs[0].name}/`
      files = files.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length))
    }
  }
  if (!existsSync(join(src, 'nagaya-tray.exe'))) throw new Error('zip の中に nagaya-tray.exe がありません')
  replaceFiles(src, dirname(process.execPath), files)
  rmSync(stage, { recursive: true, force: true })
  writeFileSync(resultFile(), `ok ${version}`, 'utf8')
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
    text = readFileSync(resultFile(), 'utf8').replace(/^﻿/, '').trim()
  } catch {
    return null
  }
  rmSync(resultFile(), { force: true })
  if (text.startsWith('ok ')) {
    // うまくいったら、ダウンロードした zip などを片付ける（失敗したときはログを見られるように残す）
    rmSync(workDir(), { recursive: true, force: true })
    return { type: 'ok', version: text.slice(3).trim() }
  }
  return { type: 'error', message: text.replace(/^error\s*/, '') }
}

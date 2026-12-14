/**
 * コマンド版を 1 つの実行ファイル（Node の SEA）にしたときの、埋め込んだファイルの取り出し。
 * node-pty のビルド済みの部品（pty.node）・判定ルール・ブラウザ用の画面（web.json。ローカル接続で配る）は、実行ファイルの中に入れてある。
 * 初めて使うときに ~/.cache/nagaya-service/<版と中身の指紋>/ に書き出して、そこから読む。
 * 実行ファイルにしていないとき（node で .cjs を動かすとき）は、node_modules の node-pty とリポジトリの rules を使う
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { dirWebFiles, mapWebFiles, type WebFiles } from '../main/local/server'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

interface SeaModule {
  isSea(): boolean
  getRawAsset(key: string): ArrayBuffer
}

function sea(): SeaModule | null {
  try {
    // 実行ファイルにしていない Node でも node:sea はある（isSea() が false）
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const m = require('node:sea') as SeaModule
    return m.isSea() ? m : null
  } catch {
    return null
  }
}

function cacheRoot(): string {
  return join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-service')
}

/** 埋め込んだファイルを書き出して、その場所を返す（中身が同じなら書き出し直さない） */
function extract(s: SeaModule, key: string): string {
  const data = Buffer.from(s.getRawAsset(key))
  const hash = createHash('sha256').update(data).digest('hex').slice(0, 16)
  const file = join(cacheRoot(), hash, key)
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, data, { mode: 0o755 })
    renameSync(tmp, file)
  }
  return file
}

/** node-pty の lib/utils.js の代わり（ビルド済みの部品の読み込みだけを差し替える） */
export function assign(target: Record<string, unknown>, ...sources: Record<string, unknown>[]): Record<string, unknown> {
  for (const s of sources) for (const k of Object.keys(s)) target[k] = s[k]
  return target
}

export function loadNativeModule(name: string): { dir: string; module: unknown } {
  const s = sea()
  let file: string
  if (s) {
    file = extract(s, `${name}.node`)
  } else {
    const req = createRequire(__filename)
    file = join(dirname(req.resolve('node-pty/package.json')), 'build', 'Release', `${name}.node`)
  }
  const m = { exports: {} as unknown }
  process.dlopen(m as { exports: object }, file)
  return { dir: `${dirname(file)}/`, module: m.exports }
}

/** 同梱の判定ルールのフォルダー（実行ファイルなら、埋め込んだ rules.json から書き出す） */
export function bundledRulesDir(fallback: string): string {
  const s = sea()
  if (!s) return fallback
  const file = extract(s, 'rules.json')
  const dir = join(dirname(file), 'rules')
  const list = JSON.parse(Buffer.from(s.getRawAsset('rules.json')).toString('utf8')) as { name: string; content: string }[]
  mkdirSync(dir, { recursive: true })
  for (const r of list) {
    const f = join(dir, r.name)
    if (!existsSync(f)) writeFileSync(f, r.content)
  }
  return dir
}

/**
 * ローカル接続で配るブラウザ用の画面。実行ファイルなら埋め込んだ web.json（[{ path, base64 }]）から、
 * そうでなければ fallback のフォルダー（dist-web）から。どちらもなければ null
 */
export function bundledWebFiles(fallback: string): WebFiles | null {
  const s = sea()
  if (!s) return existsSync(join(fallback, 'index.html')) ? dirWebFiles(fallback) : null
  try {
    const list = JSON.parse(Buffer.from(s.getRawAsset('web.json')).toString('utf8')) as { path: string; base64: string }[]
    return mapWebFiles(new Map(list.map((f) => [f.path, Buffer.from(f.base64, 'base64')])))
  } catch {
    return null
  }
}

/**
 * 埋め込んだ ffmpeg（選択範囲の読み上げで、音声を MP3 にする。scripts/build-ffmpeg.mjs で作る）を書き出して、その場所を返す。
 * ライセンスの文（FFMPEG-LICENSE.txt）も同じ置き場（~/.cache/nagaya-service/）に書き出す。実行ファイルでないとき・埋め込んでいないときは null
 */
export function bundledFfmpeg(): string | null {
  const s = sea()
  if (!s) return null
  try {
    const file = extract(s, 'ffmpeg')
    try {
      extract(s, 'FFMPEG-LICENSE.txt')
    } catch {
      // ライセンスの文が無くても、ffmpeg は使える
    }
    return file
  } catch {
    return null
  }
}

/** 1 つの実行ファイルとして動いているか */
export function isSingleExecutable(): boolean {
  return sea() !== null
}

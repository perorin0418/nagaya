/**
 * asar の扱いのない fs。
 *
 * Electron の中の fs（node:fs）は、名前が「.asar」のファイルをアーカイブ（フォルダー）として扱う。
 * そのため、更新で zip から resources\app.asar を書き出したり、名前を変えたりすると
 * 「Invalid package <パス>」で失敗する（2.3.1・2.4.0 の再起動して更新が失敗した原因）。
 * Electron の中では original-fs（asar の扱いのない元の fs）を使う。Electron の外（テスト・nagaya-service）では node:fs。
 */
import * as nodeFs from 'node:fs'
import { createRequire } from 'node:module'

export type Fs = typeof nodeFs

let cached: Fs | null = null

export function realFs(): Fs {
  if (cached) return cached
  // original-fs は Electron の組み込みのモジュール。どこからの require でも読める
  cached = process.versions.electron ? (createRequire(process.execPath)('original-fs') as Fs) : nodeFs
  return cached
}

/**
 * ログ（タスクトレイ版・nagaya-service・更新の root の側で共通）。
 *
 * - 1 行 1 件: `2026-12-13T06:10:11.123Z INFO  [update] メッセージ`。エラーは続く行にスタックを出す
 * - configureLog でファイルを決めると、そこに追記する（同期で書く。落ちる直前の 1 行も残すため）
 *   大きさが maxBytes を超えたら `<名前>.1` … `<名前>.<keep>` に送る
 * - echo なら標準出力にも出す（nagaya-service では systemd のジャーナルに入る）
 * - configureLog の前（テストなど）は、warn・error だけを console に出す
 *
 * ログに書かないもの: パスワード・合言葉・トークン・端末に流れる中身（入力・出力）。
 */
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname } from 'node:path'

export type LogLevel = 'INFO' | 'WARN' | 'ERROR'

export interface LogConfig {
  /** 書くファイル（null なら書かない） */
  file: string | null
  /** 標準出力にも出すか */
  echo?: boolean
  /** これを超えたら送る（既定 5 MB） */
  maxBytes?: number
  /** 残す古いファイルの数（既定 3） */
  keep?: number
}

let config: LogConfig | null = null
/** ファイルに書けなかったことを、1 回だけ知らせるため */
let fileFailed = false

export function configureLog(c: LogConfig): void {
  config = { maxBytes: 5 * 1024 * 1024, keep: 3, echo: false, ...c }
  fileFailed = false
  if (c.file) {
    try {
      mkdirSync(dirname(c.file), { recursive: true })
    } catch {
      // 書くときに失敗を知らせる
    }
  }
}

/** 今のログのファイル（なければ null） */
export function logFile(): string | null {
  return config?.file ?? null
}

/** エラーを 1 つの文字列にする（スタック・原因（cause）・code を含める） */
export function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const e = err as NodeJS.ErrnoException
  let s = e.stack ?? `${e.name}: ${e.message}`
  if (e.code && !s.includes(e.code)) s += ` (code ${e.code})`
  if (e.cause !== undefined) s += `\nCaused by: ${describeError(e.cause)}`
  return s
}

function rotate(file: string, maxBytes: number, keep: number): void {
  let size: number
  try {
    size = statSync(file).size
  } catch {
    return
  }
  if (size < maxBytes) return
  rmSync(`${file}.${keep}`, { force: true })
  for (let i = keep - 1; i >= 1; i--) {
    if (existsSync(`${file}.${i}`)) renameSync(`${file}.${i}`, `${file}.${i + 1}`)
  }
  renameSync(file, `${file}.1`)
}

function write(level: LogLevel, scope: string, msg: string, err?: unknown): void {
  const text = err === undefined ? msg : `${msg}\n${describeError(err)}`
  const line = `${new Date().toISOString()} ${level.padEnd(5)} [${scope}] ${text.replace(/\r?\n/g, '\n    ')}\n`
  if (!config) {
    if (level !== 'INFO') console.warn(line.trimEnd())
    return
  }
  if (config.echo) process.stdout.write(line)
  if (!config.file) return
  try {
    rotate(config.file, config.maxBytes!, config.keep!)
    appendFileSync(config.file, line, 'utf8')
  } catch (e) {
    if (!fileFailed) {
      fileFailed = true
      console.error(`ログを書けません（${config.file}）: ${(e as Error).message}`)
    }
  }
}

export interface Logger {
  info(msg: string): void
  warn(msg: string, err?: unknown): void
  error(msg: string, err?: unknown): void
}

/** 区分（[update]・[remote] など）を付けたロガー */
export function logger(scope: string): Logger {
  return {
    info: (msg) => write('INFO', scope, msg),
    warn: (msg, err) => write('WARN', scope, msg, err),
    error: (msg, err) => write('ERROR', scope, msg, err),
  }
}

/** 落ちる前のエラー・扱われなかった Promise の失敗を、ログに残す */
export function logUncaught(onFatal?: (err: unknown) => void): void {
  const log = logger('process')
  process.on('uncaughtException', (err) => {
    log.error('扱われなかった例外', err)
    onFatal?.(err)
  })
  process.on('unhandledRejection', (reason) => log.error('扱われなかった Promise の失敗', reason))
  process.on('warning', (w) => log.warn(`Node の警告: ${w.name}: ${w.message}`))
}

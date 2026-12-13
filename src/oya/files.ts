/**
 * 大家のファイルの置き場（設計は docs/oya.md の「ディレクトリ」）。
 *   <設定の場所>/oya/
 *     templates/<名前>.yaml  jobs/<名前>.yaml  proposals/<id>.yaml  done/  log/   … ホストだけで使う
 *     desk/                                                                 … 受付セッションの作業ディレクトリ
 *     mailbox/{requests,results,reports/<id>,status.json}                    … 受付セッションにマウントする
 */
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface OyaPaths {
  root: string
  templates: string
  jobs: string
  proposals: string
  done: string
  log: string
  desk: string
  mailbox: string
  requests: string
  results: string
  reports: string
  status: string
}

export function oyaPaths(dataDir: string): OyaPaths {
  const root = join(dataDir, 'oya')
  const mailbox = join(root, 'mailbox')
  return {
    root,
    templates: join(root, 'templates'),
    jobs: join(root, 'jobs'),
    proposals: join(root, 'proposals'),
    done: join(root, 'done'),
    log: join(root, 'log'),
    desk: join(root, 'desk'),
    mailbox,
    requests: join(mailbox, 'requests'),
    results: join(mailbox, 'results'),
    reports: join(mailbox, 'reports'),
    status: join(mailbox, 'status.json'),
  }
}

/** ディレクトリをそろえる */
export function ensureDirs(p: OyaPaths): void {
  for (const d of [p.templates, p.jobs, p.proposals, p.done, p.log, p.desk, p.requests, p.results, p.reports]) mkdirSync(d, { recursive: true })
}

/** 書きかけを読まれないように、一時ファイルに書いてから名前を変える */
export function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

export function writeJson(path: string, v: unknown): void {
  writeAtomic(path, `${JSON.stringify(v, null, 2)}\n`)
}

export function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T
  } catch {
    return null
  }
}

/** ディレクトリの中の、その拡張子のファイルの名前（拡張子を除く）。ディレクトリがなければ空 */
export function listNames(dir: string, ext: string): string[] {
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(ext) && !f.startsWith('.'))
      .map((f) => f.slice(0, -ext.length))
      .sort()
  } catch {
    return []
  }
}

/** ディレクトリが空でないか（なければ false） */
export function hasFiles(dir: string): boolean {
  try {
    return readdirSync(dir).some((f) => !f.startsWith('.'))
  } catch {
    return false
  }
}

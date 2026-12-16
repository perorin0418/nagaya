/**
 * 大家のファイルの置き場（設計は docs/oya.md の「ディレクトリ」）。
 *   <設定の場所>/oya/
 *     templates/<名前>.yaml  jobs/<名前>.yaml  proposals/<id>.yaml  done/  log/  host-scripts/  inputs/<id>  … ホストだけで使う（inputs/<id> は、その作業セッションにだけマウントする）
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
  /** ホストで動かすスクリプト（host_pre）の置き場。コンテナにはマウントしない */
  hostScripts: string
  desk: string
  mailbox: string
  requests: string
  results: string
  reports: string
  /** host_pre のスクリプトが書く、作業セッションへの入力（inputs/<id>。その作業セッションにだけマウントする。受付には見せない） */
  inputs: string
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
    hostScripts: join(root, 'host-scripts'),
    desk: join(root, 'desk'),
    mailbox,
    requests: join(mailbox, 'requests'),
    results: join(mailbox, 'results'),
    reports: join(mailbox, 'reports'),
    inputs: join(root, 'inputs'),
    status: join(mailbox, 'status.json'),
  }
}

/** ディレクトリをそろえる */
export function ensureDirs(p: OyaPaths): void {
  for (const d of [p.templates, p.jobs, p.proposals, p.done, p.log, p.hostScripts, p.desk, p.requests, p.results, p.reports, p.inputs]) mkdirSync(d, { recursive: true })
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

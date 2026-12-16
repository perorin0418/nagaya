/**
 * ひな形（templates/<名前>.yaml）と定期の作業（jobs/<名前>.yaml）の形を確かめ、作業セッションのコマンドを組み立てる。
 * ひな形には、起動するコマンドの文字列を書かせない。大家デーモンが koya_profile・skill から組み立てる（docs/oya.md）。
 */
import { parseDuration } from './time'

export class OyaError extends Error {}

/** ひな形・定期の作業・セッションの名前に使える形 */
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
/** koya のプロファイルとスキルの名前に使える形 */
const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
/** 引数の名前 */
const ARG_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
/** host_pre のコマンドの、要素の数と 1 つの長さの上限 */
const HOST_PRE_MAX_ARGS = 32
const HOST_PRE_MAX_LEN = 1000

export interface Template {
  name: string
  group: string
  koyaProfile: string
  cwd: string
  skill: string
  skillArgs: string
  /** 引数の名前と、値の形（正規表現） */
  args: Record<string, string>
  message: boolean
  schedulable: boolean
  /** 秒 */
  ttlSec: number
  maxRunning: number
  /** 作業を、依頼ごとのセッションではなく、ひな形ごとの 1 つのセッションのタブとして作る */
  asTab: boolean
  /**
   * 作業セッションを作る前に、ホストで動かすコマンド（[プログラム, 引数…]）。
   * シェルを通さずに、oya/host-scripts/ を作業ディレクトリにして起動する
   */
  hostPre?: string[]
  /** hostPre の時間切れ（秒） */
  hostPreTimeoutSec: number
}

export interface Job {
  name: string
  every: string
  template: string
  args: Record<string, string>
  /** 秒 */
  timeoutSec: number
}

const TEMPLATE_KEYS = new Set(['group', 'koya_profile', 'cwd', 'skill', 'skill_args', 'args', 'message', 'schedulable', 'ttl', 'max_running', 'as_tab', 'host_pre', 'host_pre_timeout'])
const JOB_KEYS = new Set(['every', 'template', 'args', 'timeout'])

function obj(v: unknown, what: string): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new OyaError(`${what} の形が違います（項目と値の組にしてください）`)
  return v as Record<string, unknown>
}

function unknownKeys(o: Record<string, unknown>, allowed: Set<string>, what: string): void {
  const extra = Object.keys(o).filter((k) => !allowed.has(k))
  if (extra.length) throw new OyaError(`${what} に知らない項目があります: ${extra.join(', ')}`)
}

function str(o: Record<string, unknown>, k: string, what: string, def?: string): string {
  const v = o[k]
  if (v === undefined || v === null) {
    if (def !== undefined) return def
    throw new OyaError(`${what} に ${k} がありません`)
  }
  if (typeof v !== 'string' && typeof v !== 'number') throw new OyaError(`${what} の ${k} が文字列ではありません`)
  return String(v)
}

function bool(o: Record<string, unknown>, k: string, what: string): boolean {
  const v = o[k]
  if (v === undefined || v === null) return false
  if (typeof v !== 'boolean') throw new OyaError(`${what} の ${k} は true か false にしてください`)
  return v
}

function duration(v: string, what: string): number {
  try {
    return parseDuration(v)
  } catch {
    throw new OyaError(`${what} の時間の書き方が違います: ${v}（例: 30m・2h・1d）`)
  }
}

/** {名前} の名前 */
function placeholders(s: string): string[] {
  return [...s.matchAll(/\{([^{}]*)\}/g)].map((m) => m[1])
}

export function parseTemplate(name: string, raw: unknown): Template {
  const what = `ひな形 ${name}`
  if (!NAME_RE.test(name)) throw new OyaError(`${what}: 名前は英小文字・数字・- で 40 文字までにしてください`)
  const o = obj(raw, what)
  unknownKeys(o, TEMPLATE_KEYS, what)
  const args: Record<string, string> = {}
  if (o.args !== undefined && o.args !== null) {
    for (const [k, v] of Object.entries(obj(o.args, `${what} の args`))) {
      if (!ARG_NAME_RE.test(k)) throw new OyaError(`${what}: 引数の名前は英小文字・数字・_ にしてください: ${k}`)
      if (typeof v !== 'string') throw new OyaError(`${what}: 引数 ${k} の形は正規表現の文字列で書いてください`)
      try {
        new RegExp(v)
      } catch {
        throw new OyaError(`${what}: 引数 ${k} の正規表現が読めません: ${v}`)
      }
      if (!v.startsWith('^') || !v.endsWith('$')) throw new OyaError(`${what}: 引数 ${k} の正規表現は ^ で始めて $ で終えてください（値の全体を確かめるため）`)
      args[k] = v
    }
  }
  const t: Template = {
    name,
    group: str(o, 'group', what, '大家'),
    koyaProfile: str(o, 'koya_profile', what),
    cwd: str(o, 'cwd', what, ''),
    skill: str(o, 'skill', what),
    skillArgs: str(o, 'skill_args', what, ''),
    args,
    message: bool(o, 'message', what),
    schedulable: bool(o, 'schedulable', what),
    ttlSec: duration(str(o, 'ttl', what, '1d'), what),
    maxRunning: Number(str(o, 'max_running', what, '1')),
    asTab: bool(o, 'as_tab', what),
    hostPreTimeoutSec: duration(str(o, 'host_pre_timeout', what, '5m'), what),
  }
  if (o.host_pre !== undefined && o.host_pre !== null) t.hostPre = hostPreCommand(o.host_pre, what)
  if (t.hostPreTimeoutSec < 1 || t.hostPreTimeoutSec > 30 * 60) throw new OyaError(`${what}: host_pre_timeout は 30m までにしてください`)
  if (!WORD_RE.test(t.koyaProfile)) throw new OyaError(`${what}: koya_profile は英数字・_・.・- にしてください`)
  if (!WORD_RE.test(t.skill)) throw new OyaError(`${what}: skill は英数字・_・.・- にしてください`)
  if (!Number.isInteger(t.maxRunning) || t.maxRunning < 1 || t.maxRunning > 20) throw new OyaError(`${what}: max_running は 1〜20 の整数にしてください`)
  for (const field of ['cwd', 'skillArgs'] as const) {
    for (const ph of placeholders(t[field])) {
      if (!(ph in args)) throw new OyaError(`${what}: ${field === 'cwd' ? 'cwd' : 'skill_args'} の {${ph}} が args にありません`)
    }
  }
  if (/['"`$\\;&|<>\r\n]/.test(t.skillArgs.replace(/\{[^{}]*\}/g, ''))) throw new OyaError(`${what}: skill_args に使えない記号があります`)
  return t
}

/**
 * host_pre のコマンドを確かめる。シェルを通さないので、プログラムと引数を分けた配列で書かせる
 * （例: [powershell.exe, -NoProfile, -File, outlook-fetch.ps1]）。1 つの文字列は、空白で分けると引用符の扱いが決まらないので断る
 */
function hostPreCommand(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) throw new OyaError(`${what}: host_pre は、プログラムと引数を分けた配列で書いてください（例: [powershell.exe, -NoProfile, -File, outlook-fetch.ps1]）`)
  if (v.length === 0 || v.length > HOST_PRE_MAX_ARGS) throw new OyaError(`${what}: host_pre の要素は 1〜${HOST_PRE_MAX_ARGS} 個にしてください`)
  return v.map((x, i) => {
    if (typeof x !== 'string' && typeof x !== 'number') throw new OyaError(`${what}: host_pre の ${i + 1} 番目が文字列ではありません`)
    const s = String(x)
    if (s.length === 0 || s.length > HOST_PRE_MAX_LEN) throw new OyaError(`${what}: host_pre の ${i + 1} 番目は 1〜${HOST_PRE_MAX_LEN} 文字にしてください`)
    if (/[\0\r\n]/.test(s)) throw new OyaError(`${what}: host_pre の ${i + 1} 番目に改行があります`)
    return s
  })
}

export function parseJob(name: string, raw: unknown): Job {
  const what = `定期の作業 ${name}`
  if (!NAME_RE.test(name)) throw new OyaError(`${what}: 名前は英小文字・数字・- で 40 文字までにしてください`)
  const o = obj(raw, what)
  unknownKeys(o, JOB_KEYS, what)
  const args: Record<string, string> = {}
  if (o.args !== undefined && o.args !== null) {
    for (const [k, v] of Object.entries(obj(o.args, `${what} の args`))) {
      if (typeof v !== 'string' && typeof v !== 'number') throw new OyaError(`${what}: 引数 ${k} が文字列ではありません`)
      args[k] = String(v)
    }
  }
  return {
    name,
    every: str(o, 'every', what),
    template: str(o, 'template', what),
    args,
    timeoutSec: duration(str(o, 'timeout', what, '1h'), what),
  }
}

/** 引数が、ひな形で決めた形に合うか（合わなければ理由を投げる） */
export function checkArgs(t: Template, args: Record<string, string>): void {
  for (const [k, v] of Object.entries(args)) {
    const re = t.args[k]
    if (re === undefined) throw new OyaError(`ひな形 ${t.name} に引数 ${k} はありません`)
    if (typeof v !== 'string') throw new OyaError(`引数 ${k} が文字列ではありません`)
    if (!new RegExp(re).test(v)) throw new OyaError(`引数 ${k} の値が、ひな形で決めた形に合いません`)
    // 引用符で囲んで埋め込むので、引用符と改行は形に合っていても通さない
    if (/['"\r\n]/.test(v)) throw new OyaError(`引数 ${k} に引用符か改行があります`)
  }
  for (const k of Object.keys(t.args)) {
    const used = placeholders(t.cwd).includes(k) || placeholders(t.skillArgs).includes(k)
    if (used && !(k in args)) throw new OyaError(`引数 ${k} がありません`)
  }
}

function fill(s: string, args: Record<string, string>): string {
  return s.replace(/\{([^{}]*)\}/g, (_, k: string) => args[k] ?? '')
}

/** sh でも PowerShell でも、そのままの文字として渡る形にする（中に ' は来ない前提。checkArgs で止める） */
function quote(s: string): string {
  if (s.includes("'")) throw new OyaError('引用符を含む値は埋め込めません')
  return `'${s}'`
}

export interface Launch {
  command: string
  cwd: string
}

/**
 * 作業セッションのコマンドを組み立てる。
 *   koya run <プロファイル> --rm -v <結果の置き場>:/oya-report -e OYA_REPORT_DIR=/oya-report -e OYA_REQUEST_ID=<id>
 *            -e "NAGAYA_SESSION_ID=$NAGAYA_SESSION_ID" -e "NAGAYA_TAB_ID=$NAGAYA_TAB_ID" -- claude '/<スキル> <引数>'
 * 結果の置き場（mailbox/reports/<id>）をコンテナにマウントし、スキルはそこに結果を書く。
 * ひな形に host_pre があれば、そのスクリプトが書いた入力の置き場（oya/inputs/<id>）も /oya-input にマウントする。
 * koya の -v・-e はコンテナを作るときだけ効き、コンテナは「ディレクトリ × プロファイル」ごとに使い回されるので、
 * --rm で依頼ごとに新しいコンテナを作る（終わったら消える）
 */
export function buildLaunch(
  t: Template,
  args: Record<string, string>,
  reportDir: string,
  requestId: string,
  platform: NodeJS.Platform = process.platform,
  /** ホストのスクリプト（host_pre）が書いた入力の置き場。あれば /oya-input にマウントする */
  inputDir?: string,
): Launch {
  checkArgs(t, args)
  const skillLine = `/${t.skill}${t.skillArgs ? ` ${fill(t.skillArgs, args)}` : ''}`
  const command = [
    'koya run',
    t.koyaProfile,
    '--rm',
    `-v ${quote(`${reportDir}:/oya-report`)}`,
    '-e OYA_REPORT_DIR=/oya-report',
    `-e ${quote(`OYA_REQUEST_ID=${requestId}`)}`,
    ...(inputDir ? [`-v ${quote(`${inputDir}:/oya-input`)}`, '-e OYA_INPUT_DIR=/oya-input'] : []),
    // nagaya が端末に渡す、自分のセッションとタブ（シェルが展開する。Windows の nagaya-tray は PowerShell）
    ...['NAGAYA_SESSION_ID', 'NAGAYA_TAB_ID'].map((k) => `-e "${k}=${platform === 'win32' ? `$env:${k}` : `$${k}`}"`),
    '-- claude',
    quote(skillLine),
  ].join(' ')
  return { command, cwd: fill(t.cwd, args) }
}

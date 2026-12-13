/**
 * リモート（ブラウザから PC の nagaya を見る・操作する）でやり取りするメッセージ。
 * PC の nagaya（中継機）とブラウザの両方で使う。
 *
 * チャンネル（AppSync Events。名前空間は nagaya）:
 * - /nagaya/lobby          …… PC の一覧（ブラウザが discover を送り、PC が pc で名乗る）
 * - /nagaya/<PC の ID>/up   …… ブラウザ → PC（見るタブ・キー入力・大きさ・機能の呼び出し）
 * - /nagaya/<PC の ID>/down …… PC → ブラウザ（セッション一覧・状態・画面・出力・呼び出しの結果・知らせ）
 *
 * 1 つの PC への送信を 1 つのチャンネルにまとめているのは、AppSync Events の発行（publish）が
 * 1 回につき 1 チャンネル・最大 5 件で、1 接続あたり毎秒 25 回までのため（タブごとに分けると回数が増える）。
 */
import type { AgentState, Layout } from '../types'
import { isEnvelope, type Envelope } from './e2e'

export const NAMESPACE = 'nagaya'
export const LOBBY_CHANNEL = `/${NAMESPACE}/lobby`

export function upChannel(pcId: string): string {
  return `/${NAMESPACE}/${pcId}/up`
}

export function downChannel(pcId: string): string {
  return `/${NAMESPACE}/${pcId}/down`
}

/** PC ごとのチャンネル（up・down）か。これらは暗号化して流す（ロビーはそのまま） */
export function isPcChannel(channel: string): boolean {
  return /^\/nagaya\/[A-Za-z0-9-]+\/(up|down)$/.test(channel)
}

/** チャンネルの1区切りに使える形（英数字とハイフン、1〜50 文字、ハイフンで始まり・終わらない） */
const SEGMENT = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?$/

export function isValidSegment(s: string): boolean {
  return SEGMENT.test(s)
}

/** 1 件のメッセージの大きさの上限（バイト）。発行 1 回は 1.2 MB・5 件までなので、5 件入れても収まる大きさにする */
export const MAX_EVENT_BYTES = 200 * 1024
/** 1 回の発行に入れられる件数 */
export const MAX_EVENTS_PER_PUBLISH = 5
/** ブラウザが見ていることを伝え直す間隔。PC はこの 3 倍のあいだ伝え直しがなければ、見るのをやめたとみなす */
export const WATCH_LEASE_MS = 30_000

/**
 * メッセージの形の版。PC とブラウザで違えば、ブラウザが知らせる（3: 暗号化した）。
 * 古い側が読み捨てても困らない追加（知らない種類のメッセージ）では上げない。上げると、配置済みのブラウザ版が
 * 完全一致で確かめているため、新しい PC につなげなくなる。
 * 例: 主導権（claim・ctl）。古い PC は ctl を送らないので、ブラウザはロックせず今までどおり動く
 */
export const PROTOCOL_VERSION = 3

// ---- ロビー ----

export interface DiscoverMessage {
  t: 'discover'
  /** ブラウザの ID */
  c: string
}

export interface PcMessage {
  t: 'pc'
  pcId: string
  name: string
  version: string
  /** メッセージの形の版 */
  proto: number
  /** 合言葉から鍵を作るときのソルト（base64url。PC ごとの乱数） */
  salt?: string
  /** 合言葉が合っているかを確かめる値（その PC の鍵で暗号化したもの） */
  check?: Envelope
}

export interface PcOffMessage {
  t: 'pc-off'
  pcId: string
}

export type LobbyMessage = DiscoverMessage | PcMessage | PcOffMessage

// ---- ブラウザ → PC ----

export interface HelloMessage {
  t: 'hello'
  c: string
}

/** 画面と出力を送ってほしいタブ（全部を毎回送る。PC は WATCH_LEASE_MS の 3 倍のあいだ知らせがなければやめる） */
export interface WatchMessage {
  t: 'watch'
  c: string
  tabs: string[]
  /** 画面を送り直してほしいタブ（欠けに気づいたとき） */
  resync?: string[]
}

export interface InputMessage {
  t: 'in'
  c: string
  tab: string
  d: string
  /** ブラウザごとの連番（PC はこの順に端末へ渡す） */
  s: number
}

/** 端末の桁数・行数をブラウザに合わせてほしい */
export interface SizeRequestMessage {
  t: 'size'
  c: string
  tab: string
  cols: number
  rows: number
}

/** PC の機能を呼ぶ（セッションの作成など） */
export interface RpcMessage {
  t: 'rpc'
  c: string
  id: string
  m: string
  a: unknown[]
}

/** このブラウザを、操作できるブラウザにしてほしい（主導権を取る） */
export interface ClaimMessage {
  t: 'claim'
  c: string
}

export type UpMessage = HelloMessage | WatchMessage | InputMessage | SizeRequestMessage | RpcMessage | ClaimMessage

// ---- PC → ブラウザ ----

/** タブの中のプロセスの状態 */
export interface TabStatus {
  tab: string
  state: AgentState
  conn: 'running' | 'exited' | 'reconnecting'
  attempt?: number
  delaySec?: number
}

/** セッション一覧の全体 */
export interface LayoutMessage {
  t: 'layout'
  layout: Layout
}

/** タブの状態が変わった */
export interface TabMessage extends TabStatus {
  t: 'tab'
}

/** すべてのタブの状態（hello への応え） */
export interface TabsMessage {
  t: 'tabs'
  list: TabStatus[]
}

/** 画面（分けて送る。part は 0 から） */
export interface SnapshotMessage {
  t: 'snap'
  tab: string
  /** 画面を送るたびに増える数。出力の s はこの画面からの連番 */
  gen: number
  part: number
  parts: number
  d: string
  cols: number
  rows: number
}

export interface OutputMessage {
  t: 'out'
  tab: string
  gen: number
  /** 画面からの連番（0 から。-1 は古い画面のもので、捨ててよい） */
  s: number
  d: string
}

/** 端末の桁数・行数が変わった（出力と同じ連番の中に入る） */
export interface SizeMessage {
  t: 'resize'
  tab: string
  gen: number
  s: number
  cols: number
  rows: number
}

/** 機能の呼び出しの結果（呼んだブラウザ c だけが受け取る） */
export interface RpcResultMessage {
  t: 'rpc-r'
  c: string
  id: string
  ok: boolean
  r?: unknown
  e?: string
}

/** キー入力をここまで受け取った（ブラウザは、返ってこない分を送り直す） */
export interface AckMessage {
  t: 'ack'
  c: string
  /** 受け取って端末に渡した、いちばん大きい連番 */
  s: number
}

/**
 * 出力をここまで送った、という印（出力のあと、しばらくして送る）。
 * AppSync Events はまれに配信を取りこぼすので、最後の出力が抜けても気づけるようにする
 */
export interface MarkMessage {
  t: 'mark'
  tab: string
  gen: number
  /** 次に振る連番（この手前までを送った） */
  s: number
}

/**
 * 操作できるブラウザ（主導権を持つブラウザ）が変わった。c は持っているブラウザの ID（いなければ null）。
 * それ以外のブラウザからのキー入力・大きさの求め・状態を変える機能の呼び出しは、PC が受け付けない
 */
export interface ControlMessage {
  t: 'ctl'
  c: string | null
}

/** PC からの知らせ（ルール・設定が変わった、端末の中のアプリがクリップボードに書いた、大家のチャットが変わった） */
export interface EventMessage {
  t: 'ev'
  name: 'rules' | 'settings' | 'clipboard' | 'notice' | 'oya'
  d: unknown
}

export type DownMessage =
  | LayoutMessage
  | TabMessage
  | TabsMessage
  | SnapshotMessage
  | OutputMessage
  | SizeMessage
  | RpcResultMessage
  | AckMessage
  | MarkMessage
  | EventMessage
  | ControlMessage

// ---- 受け取ったものの確かめ ----

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isStr = (v: unknown): v is string => typeof v === 'string'
const isInt = (v: unknown): v is number => Number.isInteger(v)
const isSize = (v: unknown): v is number => isInt(v) && (v as number) >= 2 && (v as number) <= 1000
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter(isStr) : [])

/** AppSync Events の1件（JSON の文字列）を読む。読めなければ null */
export function parseEvent(raw: unknown): unknown {
  if (!isStr(raw)) return isObj(raw) ? raw : null
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

export function asLobbyMessage(v: unknown): LobbyMessage | null {
  if (!isObj(v)) return null
  if (v.t === 'discover' && isStr(v.c)) return { t: 'discover', c: v.c }
  if (v.t === 'pc' && isStr(v.pcId) && isValidSegment(v.pcId) && isStr(v.name) && isStr(v.version)) {
    return {
      t: 'pc',
      pcId: v.pcId,
      name: v.name,
      version: v.version,
      proto: isInt(v.proto) ? v.proto : 1,
      ...(isStr(v.salt) ? { salt: v.salt } : {}),
      ...(isEnvelope(v.check) ? { check: v.check } : {}),
    }
  }
  if (v.t === 'pc-off' && isStr(v.pcId)) return { t: 'pc-off', pcId: v.pcId }
  return null
}

export function asUpMessage(v: unknown): UpMessage | null {
  if (!isObj(v) || !isStr(v.c)) return null
  const c = v.c
  switch (v.t) {
    case 'hello':
      return { t: 'hello', c }
    case 'watch':
      return Array.isArray(v.tabs) ? { t: 'watch', c, tabs: strs(v.tabs), resync: strs(v.resync) } : null
    case 'in':
      return isStr(v.tab) && isStr(v.d) && isInt(v.s) ? { t: 'in', c, tab: v.tab, d: v.d, s: v.s } : null
    case 'size':
      return isStr(v.tab) && isSize(v.cols) && isSize(v.rows) ? { t: 'size', c, tab: v.tab, cols: v.cols, rows: v.rows } : null
    case 'rpc':
      return isStr(v.id) && isStr(v.m) ? { t: 'rpc', c, id: v.id, m: v.m, a: Array.isArray(v.a) ? v.a : [] } : null
    case 'claim':
      return { t: 'claim', c }
    default:
      return null
  }
}

const STATES: AgentState[] = ['working', 'blocked', 'idle', 'unknown']
const asState = (v: unknown): AgentState => (STATES.includes(v as AgentState) ? (v as AgentState) : 'unknown')
const CONNS: TabStatus['conn'][] = ['running', 'exited', 'reconnecting']

function asTabStatus(v: unknown): TabStatus | null {
  if (!isObj(v) || !isStr(v.tab)) return null
  return {
    tab: v.tab,
    state: asState(v.state),
    conn: CONNS.includes(v.conn as TabStatus['conn']) ? (v.conn as TabStatus['conn']) : 'exited',
    ...(isInt(v.attempt) ? { attempt: v.attempt } : {}),
    ...(isInt(v.delaySec) ? { delaySec: v.delaySec } : {}),
  }
}

/** セッション一覧の形を確かめる（中身の細かい形は PC の保存処理が保証する） */
function asLayout(v: unknown): Layout | null {
  if (!isObj(v) || !Array.isArray(v.groups) || !Array.isArray(v.sessions)) return null
  const okSession = (s: unknown): boolean => isObj(s) && isStr(s.id) && isStr(s.name) && Array.isArray(s.tabs) && Array.isArray(s.splits)
  if (!v.groups.every((g) => isObj(g) && isStr(g.id) && isStr(g.name))) return null
  if (!v.sessions.every(okSession)) return null
  return v as unknown as Layout
}

export function asDownMessage(v: unknown): DownMessage | null {
  if (!isObj(v)) return null
  switch (v.t) {
    case 'layout': {
      const layout = asLayout(v.layout)
      return layout ? { t: 'layout', layout } : null
    }
    case 'tab': {
      const st = asTabStatus(v)
      return st ? { t: 'tab', ...st } : null
    }
    case 'tabs':
      return Array.isArray(v.list) ? { t: 'tabs', list: v.list.map(asTabStatus).filter((x): x is TabStatus => x !== null) } : null
    case 'snap':
      return isStr(v.tab) && isInt(v.gen) && isInt(v.part) && isInt(v.parts) && isStr(v.d) && isSize(v.cols) && isSize(v.rows)
        ? { t: 'snap', tab: v.tab, gen: v.gen, part: v.part, parts: v.parts, d: v.d, cols: v.cols, rows: v.rows }
        : null
    case 'out':
      return isStr(v.tab) && isInt(v.gen) && isInt(v.s) && isStr(v.d) ? { t: 'out', tab: v.tab, gen: v.gen, s: v.s, d: v.d } : null
    case 'resize':
      return isStr(v.tab) && isInt(v.gen) && isInt(v.s) && isSize(v.cols) && isSize(v.rows)
        ? { t: 'resize', tab: v.tab, gen: v.gen, s: v.s, cols: v.cols, rows: v.rows }
        : null
    case 'rpc-r':
      return isStr(v.c) && isStr(v.id) && typeof v.ok === 'boolean'
        ? { t: 'rpc-r', c: v.c, id: v.id, ok: v.ok, r: v.r, ...(isStr(v.e) ? { e: v.e } : {}) }
        : null
    case 'ack':
      return isStr(v.c) && isInt(v.s) ? { t: 'ack', c: v.c, s: v.s } : null
    case 'mark':
      return isStr(v.tab) && isInt(v.gen) && isInt(v.s) ? { t: 'mark', tab: v.tab, gen: v.gen, s: v.s } : null
    case 'ev':
      return v.name === 'rules' || v.name === 'settings' || v.name === 'clipboard' || v.name === 'notice' || v.name === 'oya'
        ? { t: 'ev', name: v.name, d: v.d }
        : null
    case 'ctl':
      return v.c === null || isStr(v.c) ? { t: 'ctl', c: v.c } : null
    default:
      return null
  }
}

// ---- 大きなものを分ける ----

const encoder = new TextEncoder()

/** UTF-8 でのバイト数 */
export function byteLength(s: string): number {
  return encoder.encode(s).length
}

/**
 * 文字列を、UTF-8 で maxBytes 以下の断片に分ける（サロゲートペアの途中では切らない）。
 * 空文字列は [''] にする
 */
export function splitByBytes(s: string, maxBytes: number): string[] {
  if (maxBytes < 4) throw new Error('maxBytes は 4 以上にする')
  const out: string[] = []
  let start = 0
  let bytes = 0
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!
    const units = cp > 0xffff ? 2 : 1
    const b = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4
    if (bytes + b > maxBytes) {
      out.push(s.slice(start, i))
      start = i
      bytes = 0
    }
    bytes += b
    i += units
  }
  out.push(s.slice(start))
  return out
}

/** JSON にしたときに増える分（引用符・エスケープ・ほかの項目）の見込み。データの部分はこれを引いた大きさで分ける */
const ENVELOPE_BYTES = 512

/** 画面を分けたメッセージにする */
export function snapshotMessages(tab: string, gen: number, data: string, cols: number, rows: number): SnapshotMessage[] {
  // エスケープで最大 6 倍（\u001b など）になるので、その分を見込む
  const parts = splitByBytes(data, Math.floor((MAX_EVENT_BYTES - ENVELOPE_BYTES) / 6))
  return parts.map((d, part) => ({ t: 'snap', tab, gen, part, parts: parts.length, d, cols, rows }))
}

/** 出力を分けたメッセージにする（連番は s から） */
export function outputMessages(tab: string, gen: number, s: number, data: string): OutputMessage[] {
  return splitByBytes(data, Math.floor((MAX_EVENT_BYTES - ENVELOPE_BYTES) / 6)).map((d, i) => ({ t: 'out', tab, gen, s: s + i, d }))
}

// ---- ブラウザ側: 画面と出力を順に組み立てる ----

/** 端末に書くもの */
export type StreamAction =
  | { type: 'reset'; data: string; cols: number; rows: number }
  | { type: 'write'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  /** 欠けがあったので画面を送り直してもらう */
  | { type: 'resync' }

/**
 * 1 枚のタブの画面と出力を、届いた順に関係なく正しい順で端末に渡す。
 * 画面（snap）がそろうまでは出力を溜め、連番が飛んだら送り直しを求める
 */
export class TabStream {
  private gen = -1
  private parts: (string | undefined)[] = []
  private snapSize: { cols: number; rows: number } | null = null
  private ready = false
  private next = 0
  /** 連番が先のもの（順が入れ替わって届いたとき用） */
  private ahead = new Map<number, OutputMessage | SizeMessage>()
  /** 送り直しを求めて、新しい画面を待っているか */
  private waitingResync = false

  /** 欠けたとみなすまでに溜める件数 */
  constructor(private readonly maxAhead = 64) {}

  get generation(): number {
    return this.gen
  }

  /** 送り直しを求めた（新しい画面が来るまで、今の画面への出力を捨てる） */
  markResync(): void {
    this.waitingResync = true
  }

  push(m: SnapshotMessage | OutputMessage | SizeMessage): StreamAction[] {
    if (m.t === 'snap') return this.pushSnap(m)
    if (m.gen !== this.gen) {
      // 新しい画面の出力が画面より先に届いた: 画面が来るまで溜める
      if (m.gen > this.gen) {
        this.startGen(m.gen)
        this.ahead.set(m.s, m)
      }
      return []
    }
    if (m.s < this.next) return [] // 重複
    this.ahead.set(m.s, m)
    return this.drain()
  }

  private startGen(gen: number): void {
    this.gen = gen
    this.parts = []
    this.snapSize = null
    this.ready = false
    this.next = 0
    this.ahead.clear()
  }

  private pushSnap(m: SnapshotMessage): StreamAction[] {
    if (m.gen < this.gen) return []
    if (m.gen > this.gen) this.startGen(m.gen)
    if (this.ready) return []
    if (m.part < 0 || m.part >= m.parts) return []
    this.parts.length = m.parts
    this.parts[m.part] = m.d
    this.snapSize = { cols: m.cols, rows: m.rows }
    // 空きのある配列は some が飛ばすので、番号で確かめる
    for (let i = 0; i < m.parts; i++) if (this.parts[i] === undefined) return []
    this.ready = true
    this.waitingResync = false
    const out: StreamAction[] = [{ type: 'reset', data: this.parts.join(''), ...this.snapSize }]
    this.parts = []
    return [...out, ...this.drain()]
  }

  private drain(): StreamAction[] {
    if (!this.ready) return []
    const out: StreamAction[] = []
    for (let m = this.ahead.get(this.next); m; m = this.ahead.get(this.next)) {
      this.ahead.delete(this.next)
      this.next++
      out.push(m.t === 'out' ? { type: 'write', data: m.d } : { type: 'resize', cols: m.cols, rows: m.rows })
    }
    if (this.ahead.size > this.maxAhead && !this.waitingResync) {
      this.waitingResync = true
      this.ahead.clear()
      out.push({ type: 'resync' })
    }
    return out
  }

  /**
   * PC が「ここまで送った」と知らせてきた。受け取れていない分があれば true（画面を送り直してもらう）
   */
  checkMark(gen: number, s: number): boolean {
    if (this.waitingResync) return false
    if (gen > this.gen) return true // 画面を受け取れていない
    if (gen < this.gen || !this.ready) return false
    if (s <= this.next) return false
    this.waitingResync = true
    return true
  }

  /** 画面がそろい、欠けもなく、送り直しも待っていない（そうでないまま一定時間続いたら送り直しを求める） */
  get healthy(): boolean {
    return this.ready && !this.waitingResync && this.ahead.size === 0
  }
}

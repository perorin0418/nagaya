/**
 * ブラウザと、選んだ PC の nagaya とのやり取り（AppSync Events の上）。
 * - 機能の呼び出し（rpc）と結果の待ち受け
 * - 見るタブの一覧を伝え続け、タブごとに画面と出力を順に組み立てる（欠けたら送り直しを求める）
 * - キー入力は待たずにすぐ送る（前の送信の完了を待たない。PC が連番の順に並べ直す）
 * 画面（DOM）には依存しない（テストできるように）。
 */
import {
  asDownMessage,
  asLobbyMessage,
  downChannel,
  LOBBY_CHANNEL,
  parseEvent,
  PROTOCOL_VERSION,
  TabStream,
  upChannel,
  WATCH_LEASE_MS,
  type DownMessage,
  type StreamAction,
  type TabStatus,
  type UpMessage,
} from '@shared/remote/protocol'
import type { Envelope } from '@shared/remote/e2e'
import type { Layout } from '@shared/types'

export interface PubSub {
  subscribe(channel: string, handler: (event: unknown) => void): () => void
  publish(channel: string, events: unknown[]): Promise<void>
}

/** 名乗った PC */
export interface PcInfo {
  pcId: string
  name: string
  version: string
  proto: number
  seenAt: number
  /** 合言葉から鍵を作るときのソルト */
  salt?: string
  /** 合言葉が合っているかを確かめる値 */
  check?: Envelope
}

/** 画面や出力がこれだけ届かなければ、送り直しを求める */
const STALL_MS = 4000
/** 機能の呼び出しの結果を待つ時間 */
const RPC_TIMEOUT_MS = 20_000
/** 機能の呼び出しの結果が来なければ、同じ ID で送り直す間隔（PC は同じ ID を二度実行しない） */
const RPC_RESEND_MS = 3000
/** 一覧と状態を送り直してもらう間隔 */
const HELLO_INTERVAL_MS = 60_000
/** PC が見つかるまで、探し直す間隔 */
const DISCOVER_RETRY_MS = 3000
/** つなぎ直してから、PC に求めるまで待つ時間（購読をし直すのが通るのを待つ） */
const RESUBSCRIBE_WAIT_MS = 500
/** 毎秒これ以上キー入力を送ったら、少しまとめる（AppSync の 1 接続あたり毎秒 25 回の上限の内側に収める） */
const INPUT_BURST = 12
const INPUT_BATCH_MS = 40
const PC_TIMEOUT_MS = 3 * 60_000
/** キー入力の受け取りの知らせ（ack）がこれだけ来なければ、送り直す（AppSync Events はまれに配信を取りこぼす） */
const INPUT_RESEND_MS = 800
/** 主導権を取ったと知らせが来なければ、送り直す間隔と、あきらめるまでの時間 */
const CLAIM_RESEND_MS = 2000
const CLAIM_GIVE_UP_MS = 10_000

/** PC の一覧（ロビー） */
export class Lobby {
  readonly pcs = new Map<string, PcInfo>()
  private unsub: (() => void) | null = null
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly client: PubSub,
    private readonly clientId: string,
    private readonly onChange: () => void,
    private readonly now: () => number = Date.now,
  ) {}

  private retry: ReturnType<typeof setInterval> | null = null

  start(): void {
    this.unsub = this.client.subscribe(LOBBY_CHANNEL, (e) => this.onLobby(e))
    this.timer = setInterval(() => this.discover(), 60_000)
    // 見つかるまでは短い間隔で探し直す（名乗りが取りこぼされることがあるので）
    this.retry = setInterval(() => {
      if (this.pcs.size === 0) this.discover()
    }, DISCOVER_RETRY_MS)
  }

  stop(): void {
    this.unsub?.()
    if (this.timer) clearInterval(this.timer)
    if (this.retry) clearInterval(this.retry)
  }

  /** PC に名乗ってもらう */
  discover(): void {
    this.client.publish(LOBBY_CHANNEL, [{ t: 'discover', c: this.clientId }]).catch(() => undefined)
    const limit = this.now() - PC_TIMEOUT_MS
    let changed = false
    for (const pc of [...this.pcs.values()]) {
      if (pc.seenAt < limit) {
        this.pcs.delete(pc.pcId)
        changed = true
      }
    }
    if (changed) this.onChange()
  }

  private onLobby(raw: unknown): void {
    const m = asLobbyMessage(parseEvent(raw))
    if (!m) return
    if (m.t === 'pc') {
      this.pcs.set(m.pcId, {
        pcId: m.pcId,
        name: m.name,
        version: m.version,
        proto: m.proto,
        seenAt: this.now(),
        salt: m.salt,
        check: m.check,
      })
      this.onChange()
    } else if (m.t === 'pc-off' && this.pcs.delete(m.pcId)) {
      this.onChange()
    }
  }
}

/** PC のメッセージの形の版が合うか */
export function protoMatches(pc: PcInfo): boolean {
  return pc.proto === PROTOCOL_VERSION
}

interface Pending {
  resolve: (v: unknown) => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
  resend: ReturnType<typeof setInterval>
}

export interface PcLinkEvents {
  layout?(layout: Layout): void
  status?(s: TabStatus): void
  stream?(tab: string, actions: StreamAction[]): void
  event?(name: 'rules' | 'settings' | 'clipboard' | 'notice' | 'oya', d: unknown): void
  /** 主導権を持つブラウザが分かった・変わった */
  control?(c: string | null): void
}

/** 選んだ PC とのやり取り */
export class PcLink {
  private unsubs: (() => void)[] = []
  private timers: ReturnType<typeof setInterval>[] = []
  private pending = new Map<string, Pending>()
  private rpcSeq = 0
  private watched: string[] = []
  private streams = new Map<string, TabStream>()
  private stalledSince = new Map<string, number>()
  private statuses = new Map<string, TabStatus>()
  private sizes = new Map<string, string>()
  private inputSeq = 0
  private inputBuf: { tab: string; d: string }[] = []
  private inputTimer: ReturnType<typeof setTimeout> | null = null
  private inputFlushQueued = false
  private inputSent: number[] = []
  /** 受け取りの知らせがまだ来ていないキー入力（連番 → 送ったもの・送った時刻） */
  private unacked = new Map<number, { ev: object; at: number }>()
  private listeners: PcLinkEvents[] = []
  /** 主導権を持つブラウザ（undefined はまだ知らない、null は誰も持っていない） */
  private ctl: string | null | undefined = undefined
  /** 主導権を求めて、まだ取れたと知らせが来ていない（求めた時刻・最後に送った時刻） */
  private claiming: { since: number; sent: number } | null = null

  constructor(
    private readonly client: PubSub,
    readonly pcId: string,
    private readonly clientId: string,
    private readonly now: () => number = Date.now,
  ) {}

  on(l: PcLinkEvents): () => void {
    this.listeners.push(l)
    return () => {
      this.listeners = this.listeners.filter((x) => x !== l)
    }
  }

  start(): void {
    this.unsubs.push(this.client.subscribe(downChannel(this.pcId), (e) => this.onDown(e)))
    this.timers.push(setInterval(() => this.sendWatch([]), WATCH_LEASE_MS))
    // 一覧と状態を、ときどき送り直してもらう（取りこぼしたときのため）
    this.timers.push(setInterval(() => this.send({ t: 'hello', c: this.clientId }), HELLO_INTERVAL_MS))
    this.timers.push(setInterval(() => this.checkStall(), 1000))
    this.timers.push(setInterval(() => this.resendInput(), 300))
    this.timers.push(setInterval(() => this.resendClaim(), 500))
  }

  stop(): void {
    this.sendWatchList([], [])
    for (const u of this.unsubs.splice(0)) u()
    for (const t of this.timers.splice(0)) clearInterval(t)
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      clearInterval(p.resend)
      p.reject(new Error('切断しました'))
    }
    this.pending.clear()
  }

  /** つながった（つなぎ直した）とき: 一覧と状態、見ているタブの画面を送り直してもらう */
  connected(): void {
    setTimeout(() => {
      this.send({ t: 'hello', c: this.clientId })
      for (const t of this.watched) this.markStalled(t)
      this.sendWatch(this.watched)
      // 大きさも伝え直す
      const sizes = [...this.sizes]
      this.sizes.clear()
      for (const [tab, key] of sizes) {
        const [cols, rows] = key.split('x').map(Number)
        this.requestSize(tab, cols, rows)
      }
    }, RESUBSCRIBE_WAIT_MS)
  }

  // ---- 機能の呼び出し ----

  rpc<T = unknown>(method: string, ...args: unknown[]): Promise<T> {
    const id = `r${++this.rpcSeq}-${Math.random().toString(36).slice(2, 8)}`
    const msg = { t: 'rpc', c: this.clientId, id, m: method, a: args }
    const publish = (): void => void this.client.publish(upChannel(this.pcId), [msg]).catch(() => undefined)
    return new Promise<T>((resolve, reject) => {
      const done = (): void => {
        const p = this.pending.get(id)
        if (!p) return
        this.pending.delete(id)
        clearTimeout(p.timer)
        clearInterval(p.resend)
      }
      const timer = setTimeout(() => {
        done()
        reject(new Error(`PC から応答がありません（${method}）`))
      }, RPC_TIMEOUT_MS)
      // 呼び出しか結果が取りこぼされることがあるので、結果が来るまで送り直す
      const resend = setInterval(publish, RPC_RESEND_MS)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer, resend })
      publish()
    })
  }

  // ---- 見るタブ ----

  /** 画面と出力を送ってほしいタブを決める（今までと違えば PC に伝える） */
  setWatched(tabs: string[]): void {
    const next = [...new Set(tabs)].sort()
    if (next.join(',') === this.watched.join(',')) return
    const added = next.filter((t) => !this.watched.includes(t))
    for (const t of this.watched) {
      if (next.includes(t)) continue
      this.streams.delete(t)
      this.stalledSince.delete(t)
    }
    this.watched = next
    for (const t of added) {
      this.streams.set(t, new TabStream())
      this.markStalled(t)
    }
    this.sendWatch([])
  }

  get watching(): string[] {
    return this.watched
  }

  private sendWatch(resync: string[]): void {
    this.sendWatchList(this.watched, resync)
  }

  private sendWatchList(tabs: string[], resync: string[]): void {
    this.send({ t: 'watch', c: this.clientId, tabs, ...(resync.length ? { resync } : {}) })
  }

  private markStalled(tab: string): void {
    if (!this.stalledSince.has(tab)) this.stalledSince.set(tab, this.now())
  }

  /** 画面がそろわない・連番が飛んだまま、しばらく経ったら送り直しを求める */
  checkStall(): void {
    const late = [...this.stalledSince].filter(([, at]) => this.now() - at >= STALL_MS).map(([t]) => t)
    if (late.length === 0) return
    for (const t of late) {
      this.streams.get(t)?.markResync()
      this.stalledSince.set(t, this.now())
    }
    this.sendWatch(late)
  }

  // ---- キー入力・大きさ ----

  /** 打った文字を送る（同じタイミングで来たものはまとめ、待たずに送る） */
  input(tab: string, d: string): void {
    const last = this.inputBuf[this.inputBuf.length - 1]
    if (last && last.tab === tab) last.d += d
    else this.inputBuf.push({ tab, d })
    if (this.inputTimer || this.inputFlushQueued) return
    // 直近 1 秒に送った回数が多ければ、少しまとめてから送る
    const t = this.now()
    this.inputSent = this.inputSent.filter((x) => t - x < 1000)
    if (this.inputSent.length >= INPUT_BURST) {
      this.inputTimer = setTimeout(() => {
        this.inputTimer = null
        this.flushInput()
      }, INPUT_BATCH_MS)
    } else {
      this.inputFlushQueued = true
      queueMicrotask(() => {
        this.inputFlushQueued = false
        this.flushInput()
      })
    }
  }

  private flushInput(): void {
    const batch = this.inputBuf.splice(0)
    if (batch.length === 0) return
    this.inputSent.push(this.now())
    const at = this.now()
    const events = batch.map((b) => ({ t: 'in', c: this.clientId, tab: b.tab, d: b.d, s: this.inputSeq++ }))
    for (const ev of events) this.unacked.set(ev.s, { ev, at })
    // 1 回の発行は 5 件まで
    for (let i = 0; i < events.length; i += 5) {
      this.client.publish(upChannel(this.pcId), events.slice(i, i + 5)).catch(() => undefined)
    }
  }

  /** 受け取りの知らせが来ないキー入力を、送り直す（PC は連番で重複を捨てる） */
  resendInput(): void {
    const t = this.now()
    const late = [...this.unacked.values()].filter((u) => t - u.at >= INPUT_RESEND_MS)
    if (late.length === 0) return
    for (const u of late) u.at = t
    const events = late.map((u) => u.ev)
    for (let i = 0; i < events.length; i += 5) {
      this.client.publish(upChannel(this.pcId), events.slice(i, i + 5)).catch(() => undefined)
    }
  }

  /** 端末の桁数・行数をこのブラウザに合わせてもらう（同じ大きさなら送らない） */
  requestSize(tab: string, cols: number, rows: number): void {
    const key = `${cols}x${rows}`
    if (this.sizes.get(tab) === key) return
    this.sizes.set(tab, key)
    this.send({ t: 'size', c: this.clientId, tab, cols, rows })
  }

  /** 大きさを送り直せるように、覚えている大きさを忘れる（ほかのブラウザに変えられたとき） */
  forgetSize(tab: string): void {
    this.sizes.delete(tab)
  }

  // ---- 主導権 ----

  /** 主導権を持つブラウザ（undefined はまだ知らない、null は誰も持っていない） */
  get controller(): string | null | undefined {
    return this.ctl
  }

  /** 主導権を求めて、まだ取れたと知らせが来ていない */
  get claimPending(): boolean {
    return this.claiming !== null
  }

  /** このブラウザに主導権を移してもらう（覚えている大きさは忘れ、あとで送り直せるようにする） */
  claim(): void {
    this.sizes.clear()
    const t = this.now()
    this.claiming = { since: t, sent: t }
    this.send({ t: 'claim', c: this.clientId })
  }

  /** 主導権を取れたと知らせが来なければ、送り直す（取りこぼされることがあるので） */
  resendClaim(): void {
    const c = this.claiming
    if (!c) return
    const t = this.now()
    if (this.ctl === this.clientId) {
      this.claiming = null
      return
    }
    if (t - c.since >= CLAIM_GIVE_UP_MS) {
      // 取れなかった: 今の状態を知らせ直す（ロックの画面を戻す）
      this.claiming = null
      const ctl = this.ctl
      if (ctl !== undefined) for (const l of this.listeners) l.control?.(ctl)
      return
    }
    if (t - c.sent < CLAIM_RESEND_MS) return
    c.sent = t
    this.send({ t: 'claim', c: this.clientId })
  }

  statusOf(tab: string): TabStatus | undefined {
    return this.statuses.get(tab)
  }

  // ---- 受け取る ----

  private onDown(raw: unknown): void {
    const m = asDownMessage(parseEvent(raw))
    if (m) this.handleDown(m)
  }

  /** PC からのメッセージ（テストからも呼ぶ） */
  handleDown(m: DownMessage): void {
    switch (m.t) {
      case 'layout':
        for (const l of this.listeners) l.layout?.(m.layout)
        break
      case 'tab':
      case 'tabs':
        for (const s of m.t === 'tab' ? [m] : m.list) {
          const st: TabStatus = { tab: s.tab, state: s.state, conn: s.conn, attempt: s.attempt, delaySec: s.delaySec }
          this.statuses.set(s.tab, st)
          for (const l of this.listeners) l.status?.(st)
        }
        break
      case 'snap':
      case 'out':
      case 'resize': {
        const stream = this.streams.get(m.tab)
        if (!stream) return
        const actions = stream.push(m)
        if (actions.some((a) => a.type === 'resync')) {
          this.stalledSince.set(m.tab, this.now())
          this.sendWatch([m.tab])
        }
        const writes = actions.filter((a) => a.type !== 'resync')
        if (writes.length) for (const l of this.listeners) l.stream?.(m.tab, writes)
        if (stream.healthy) this.stalledSince.delete(m.tab)
        else this.markStalled(m.tab)
        break
      }
      case 'rpc-r': {
        if (m.c !== this.clientId) return
        const p = this.pending.get(m.id)
        if (!p) return
        this.pending.delete(m.id)
        clearTimeout(p.timer)
        clearInterval(p.resend)
        if (m.ok) p.resolve(m.r)
        else p.reject(new Error(m.e ?? 'PC でエラーになりました'))
        break
      }
      case 'ack':
        if (m.c !== this.clientId) return
        for (const s of [...this.unacked.keys()]) if (s <= m.s) this.unacked.delete(s)
        break
      case 'mark': {
        // 「ここまで送った」より手前を受け取れていなければ、画面を送り直してもらう
        const stream = this.streams.get(m.tab)
        if (stream?.checkMark(m.gen, m.s)) {
          this.stalledSince.set(m.tab, this.now())
          this.sendWatch([m.tab])
        }
        break
      }
      case 'ev':
        for (const l of this.listeners) l.event?.(m.name, m.d)
        break
      case 'ctl':
        if (m.c === this.clientId) this.claiming = null
        if (this.ctl === m.c) return
        this.ctl = m.c
        for (const l of this.listeners) l.control?.(m.c)
        break
    }
  }

  private send(msg: UpMessage): void {
    this.client.publish(upChannel(this.pcId), [msg]).catch(() => undefined)
  }
}

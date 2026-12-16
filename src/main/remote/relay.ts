/**
 * 中継機の中身: AppSync Events と、この PC の nagaya（端末・セッションの保存）をつなぐ。
 * - ロビーで名乗り、セッション一覧とタブの状態を送る
 * - ブラウザが見ているタブだけ、画面と出力を送る（見られていないタブは状態だけ）
 * - ブラウザのキー入力を、送られた順（連番の順）に端末へ渡す
 * - ブラウザからの機能の呼び出し（セッションの作成など）を行い、結果を返す
 * - 操作できるブラウザ（主導権を持つブラウザ）を 1 つだけにする。ほかのブラウザは見るだけ
 *
 * Electron に依存しない（テストできるように）。
 */
import {
  asLobbyMessage,
  asUpMessage,
  downChannel,
  LOBBY_CHANNEL,
  outputMessages,
  parseEvent,
  PROTOCOL_VERSION,
  snapshotMessages,
  upChannel,
  WATCH_LEASE_MS,
  type EventMessage,
  type OutputMessage,
  type SizeMessage,
  type TabStatus,
  type UpMessage,
} from '@shared/remote/protocol'
import { Outbox } from '@shared/remote/outbox'
import type { Layout } from '@shared/types'

export interface RelayClient {
  subscribe(channel: string, handler: (event: unknown) => void): () => void
  publish(channel: string, events: unknown[]): Promise<void>
}

/** この PC の nagaya の端末とセッション */
export interface RelayHost {
  layout(): Layout
  tabStatus(tabId: string): TabStatus
  /** 画面を書き出して cb に渡す（書き出すまでの出力は、cb の後に output で届く） */
  snapshot(tabId: string, cb: (snap: { data: string; cols: number; rows: number }) => void): void
  /** 端末で打ったのと同じ扱いで入れる */
  input(tabId: string, data: string): void
  /** 端末の桁数・行数を変える */
  resize(tabId: string, cols: number, rows: number): void
  /** 機能を呼ぶ（結果は JSON にできるもの） */
  rpc(method: string, args: unknown[]): Promise<unknown>
}

export interface RelayDeps {
  pcId: string
  pcName: string
  version: string
  client: RelayClient
  host: RelayHost
  now?: () => number
  log?: (msg: string) => void
  /** 見られているタブが変わった */
  onWatching?: (tabs: string[]) => void
  /** ロビーの名乗りに足すもの（暗号化のソルトと、合言葉の確かめの値） */
  lobbyExtra?: Record<string, unknown>
  /** 送るのをまとめる時間など（テスト用） */
  outbox?: { batchMs?: number; maxPerSecond?: number }
}

/** 出力をまとめる上限（1 件の大きさに収まるように） */
const MERGE_LIMIT_CHARS = 8 * 1024
const LAYOUT_DEBOUNCE_MS = 100
const LEASE_CHECK_MS = 10_000
/**
 * キー入力の連番が飛んだとき、続きを待つ時間（過ぎたら飛ばして先へ進む）。
 * ブラウザは受け取りの知らせ（ack）が返ってこない分を送り直すので、それより長く待つ
 */
const INPUT_GAP_WAIT_MS = 5000
/** キー入力の受け取りの知らせをまとめる時間 */
const ACK_DELAY_MS = 20
/** 出力のあと、「ここまで送った」の印を送るまでの時間 */
const MARK_DELAY_MS = 1500
/** 機能の呼び出しの結果を覚えておく時間（ブラウザが同じ呼び出しを送り直したとき、二度実行しないように） */
const RPC_MEMORY_MS = 2 * 60_000
/**
 * 主導権を持たないブラウザからも受け付ける機能（読むだけのもの）。
 * ほかは状態を変えるので、主導権を持つブラウザからだけ受け付ける
 */
const READ_ONLY_RPCS = new Set([
  'info',
  'getLayout',
  'explain',
  'getRules',
  'reloadRules',
  'getSettings',
  'updateStatus',
  'oyaDeskStatus',
  'getOyaDesk',
  'oyaChatThreads',
  'oyaChatMessages',
  // 読み上げの進み具合と音声の受け取り（始める speakStart は主導権が要る）
  'getSpeechSettings',
  'speakStatus',
  'speakPart',
])
/** 主導権を持たないブラウザからの、状態を変える機能の呼び出しを断るときの理由 */
export const NOT_CONTROLLER_ERROR = 'ほかの場所で操作しています（主導権を取ると操作できます）'

type Queued = OutputMessage | SizeMessage | object

interface Watcher {
  tabs: Set<string>
  at: number
}

interface InputQueue {
  next: number
  held: Map<number, { tab: string; d: string }>
  timer: ReturnType<typeof setTimeout> | null
  ackTimer: ReturnType<typeof setTimeout> | null
}

export class RemoteRelay {
  private unsubs: (() => void)[] = []
  /** ブラウザごとの、見ているタブと最後に知らせがあった時刻 */
  private watchers = new Map<string, Watcher>()
  /** タブごとの、今の画面の番号と次の連番 */
  private gens = new Map<string, { gen: number; seq: number }>()
  /** ブラウザごとの、キー入力の順番待ち */
  private inputs = new Map<string, InputQueue>()
  private layoutTimer: ReturnType<typeof setTimeout> | null = null
  private leaseTimer: ReturnType<typeof setInterval> | null = null
  private readonly down: Outbox
  private readonly now: () => number
  private started = false
  private lastWatched = ''
  /** 出力のあと「ここまで送った」の印を送るのを待っているタブ */
  private markTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 受けた機能の呼び出し（キーはブラウザと呼び出しの ID。結果が出るまでは null） */
  private rpcs = new Map<string, { at: number; result: object | null }>()
  /** 主導権を持つブラウザ（いなければ null）と、そのブラウザから最後に知らせがあった時刻 */
  private controller: string | null = null
  private controllerAt = 0

  constructor(private readonly deps: RelayDeps) {
    this.now = deps.now ?? Date.now
    const channel = downChannel(deps.pcId)
    this.down = new Outbox((events) => deps.client.publish(channel, events), {
      batchMs: deps.outbox?.batchMs ?? 30,
      maxPerSecond: deps.outbox?.maxPerSecond ?? 20,
      merge: (prev, next) => this.merge(prev as Queued, next as Queued),
      prepare: (msg) => this.prepare(msg as Queued),
      onError: (e, n) => deps.log?.(`送れませんでした（${n} 件）: ${e.message}`),
    })
  }

  start(): void {
    if (this.started) return
    this.started = true
    const { client, pcId } = this.deps
    this.unsubs.push(client.subscribe(LOBBY_CHANNEL, (e) => this.onLobby(e)))
    this.unsubs.push(client.subscribe(upChannel(pcId), (e) => this.onUp(e)))
    this.leaseTimer = setInterval(() => this.expireLeases(), LEASE_CHECK_MS)
  }

  /** つながった（つなぎ直した）とき。名乗って、一覧と状態を送り直す */
  connected(): void {
    this.announce()
    this.sendAll()
  }

  stop(): Promise<void> {
    this.started = false
    for (const u of this.unsubs.splice(0)) u()
    if (this.leaseTimer) clearInterval(this.leaseTimer)
    this.leaseTimer = null
    if (this.layoutTimer) clearTimeout(this.layoutTimer)
    this.layoutTimer = null
    for (const q of this.inputs.values()) {
      if (q.timer) clearTimeout(q.timer)
      if (q.ackTimer) clearTimeout(q.ackTimer)
    }
    this.inputs.clear()
    for (const t of this.markTimers.values()) clearTimeout(t)
    this.markTimers.clear()
    this.down.clear()
    this.watchers.clear()
    this.controller = null
    this.gens.clear()
    this.notifyWatching()
    return this.deps.client.publish(LOBBY_CHANNEL, [{ t: 'pc-off', pcId: this.deps.pcId }]).catch(() => undefined)
  }

  /** 主導権を持つブラウザの ID（いなければ null） */
  get controllerId(): string | null {
    return this.controller
  }

  /** 見られているタブ */
  get watchedTabs(): string[] {
    const all = new Set<string>()
    for (const w of this.watchers.values()) for (const t of w.tabs) all.add(t)
    return [...all]
  }

  private isWatched(tab: string): boolean {
    for (const w of this.watchers.values()) if (w.tabs.has(tab)) return true
    return false
  }

  // ---- この PC の nagaya から ----

  /** セッション一覧が変わった（少しまとめて送る） */
  layoutChanged(): void {
    if (!this.started || this.layoutTimer) return
    this.layoutTimer = setTimeout(() => {
      this.layoutTimer = null
      this.down.push({ t: 'layout', layout: this.deps.host.layout() })
      // 消えたタブは見るのをやめる
      const tabs = this.tabIds()
      for (const w of this.watchers.values()) for (const t of [...w.tabs]) if (!tabs.has(t)) w.tabs.delete(t)
      for (const t of [...this.gens.keys()]) if (!tabs.has(t)) this.gens.delete(t)
      this.notifyWatching()
    }, LAYOUT_DEBOUNCE_MS)
  }

  /** タブの状態か、プロセスの状態が変わった */
  tabChanged(tabId: string): void {
    if (!this.started) return
    this.down.push({ t: 'tab', ...this.deps.host.tabStatus(tabId) })
  }

  /** ルール・設定が変わった、クリップボードに書かれた */
  event(name: EventMessage['name'], d: unknown): void {
    if (!this.started) return
    const m: EventMessage = { t: 'ev', name, d }
    this.down.push(m)
  }

  /** 端末に書いたもの（見られているタブだけ送る） */
  output(tabId: string, data: string): void {
    const g = this.gens.get(tabId)
    if (!g || !data || !this.isWatched(tabId)) return
    // 連番は送る直前に振る（まとめたときに番号が飛ばないように）
    for (const m of outputMessages(tabId, g.gen, -1, data)) this.down.push(m)
    this.scheduleMark(tabId)
  }

  /** 出力が落ち着いたら「ここまで送った」の印を送る（最後の出力の取りこぼしにも気づけるように） */
  private scheduleMark(tab: string): void {
    const t = this.markTimers.get(tab)
    if (t) clearTimeout(t)
    this.markTimers.set(
      tab,
      setTimeout(() => {
        this.markTimers.delete(tab)
        const g = this.gens.get(tab)
        if (g && this.isWatched(tab)) this.down.push({ t: 'mark', tab, gen: g.gen, s: -1 })
      }, MARK_DELAY_MS),
    )
  }

  /** 端末の大きさが変わった */
  resized(tabId: string, cols: number, rows: number): void {
    const g = this.gens.get(tabId)
    if (!g || !this.isWatched(tabId)) return
    const m: SizeMessage = { t: 'resize', tab: tabId, gen: g.gen, s: -1, cols, rows }
    this.down.push(m)
    this.scheduleMark(tabId)
  }

  // ---- AppSync から ----

  private onLobby(raw: unknown): void {
    const m = asLobbyMessage(parseEvent(raw))
    if (m?.t === 'discover') this.announce()
  }

  private onUp(raw: unknown): void {
    const m = asUpMessage(parseEvent(raw))
    if (m) this.handleUp(m)
  }

  /** ブラウザからのメッセージ（テストからも呼ぶ） */
  handleUp(m: UpMessage): void {
    if (m.c === this.controller) this.controllerAt = this.now()
    switch (m.t) {
      case 'hello':
        this.sendAll()
        break
      case 'watch':
        this.watch(m.c, m.tabs, m.resync ?? [])
        break
      case 'in':
        this.input(m.c, m.s, m.tab, m.d)
        break
      case 'size':
        if (this.mayOperate(m.c) && this.watchers.get(m.c)?.tabs.has(m.tab)) this.deps.host.resize(m.tab, m.cols, m.rows)
        break
      case 'rpc':
        void this.rpc(m.c, m.id, m.m, m.a)
        break
      case 'claim':
        this.setController(m.c)
        break
    }
  }

  /** このブラウザが操作してよいか（主導権を持つブラウザがいないあいだは、どのブラウザも操作できる） */
  private mayOperate(c: string): boolean {
    return this.controller === null || this.controller === c
  }

  /** 主導権を持つブラウザを替えて、すべてのブラウザに知らせる */
  private setController(c: string | null): void {
    this.controllerAt = this.now()
    if (this.controller === c) {
      // 変わらなくても知らせ直す（取りこぼしたブラウザのため）
      this.down.push({ t: 'ctl', c })
      return
    }
    this.controller = c
    this.deps.log?.(c ? `主導権: ${c}` : '主導権: なし')
    this.down.push({ t: 'ctl', c })
  }

  private watch(c: string, tabs: string[], resync: string[]): void {
    const known = this.tabIds()
    const wanted = new Set(tabs.filter((t) => known.has(t)))
    const prev = this.watchers.get(c)?.tabs ?? new Set<string>()
    this.watchers.set(c, { tabs: wanted, at: this.now() })
    // このブラウザが見始めたタブと、送り直してほしいタブは、画面を送る
    const send = new Set([...wanted].filter((t) => !prev.has(t) || resync.includes(t)))
    for (const t of send) this.sendSnapshot(t)
    this.forgetUnwatched()
    this.notifyWatching()
  }

  private sendSnapshot(tab: string): void {
    this.deps.host.snapshot(tab, ({ data, cols, rows }) => {
      if (!this.isWatched(tab)) return
      const gen = (this.gens.get(tab)?.gen ?? 0) + 1
      this.gens.set(tab, { gen, seq: 0 })
      for (const m of snapshotMessages(tab, gen, data, cols, rows)) this.down.push(m)
    })
  }

  /** 誰も見ていないタブの連番を忘れる（次に見られたときは画面から送り直す） */
  private forgetUnwatched(): void {
    for (const t of [...this.gens.keys()]) if (!this.isWatched(t)) this.gens.delete(t)
  }

  private notifyWatching(): void {
    const tabs = this.watchedTabs.sort()
    const key = tabs.join(',')
    if (key === this.lastWatched) return
    this.lastWatched = key
    this.deps.onWatching?.(tabs)
  }

  /** キー入力を連番の順に渡す（飛んだら少し待ち、来なければ飛ばす） */
  private input(c: string, s: number, tab: string, d: string): void {
    let q = this.inputs.get(c)
    // ブラウザの連番は 0 から（PC が起動し直したときなどは、飛んだ分を待ってから先へ進む）
    if (!q) this.inputs.set(c, (q = { next: 0, held: new Map(), timer: null, ackTimer: null }))
    if (s < q.next) {
      // 重複（送り直し）: 受け取りを知らせ直す
      this.ack(c, q)
      return
    }
    q.held.set(s, { tab, d })
    this.drainInput(c, q)
    if (q.held.size > 0 && !q.timer) {
      q.timer = setTimeout(() => {
        q.timer = null
        // 来なかった分を飛ばす
        q.next = Math.min(...q.held.keys())
        this.drainInput(c, q)
      }, INPUT_GAP_WAIT_MS)
    }
  }

  private drainInput(c: string, q: InputQueue): void {
    const tabs = this.tabIds()
    for (let m = q.held.get(q.next); m; m = q.held.get(q.next)) {
      q.held.delete(q.next)
      q.next++
      // 主導権を持たないブラウザの入力は、受け取ったことにして捨てる（送り直しが続かないように）
      if (tabs.has(m.tab) && this.mayOperate(c)) this.deps.host.input(m.tab, m.d)
    }
    if (q.held.size === 0 && q.timer) {
      clearTimeout(q.timer)
      q.timer = null
    }
    this.ack(c, q)
  }

  /** キー入力の受け取りを知らせる（少しまとめる） */
  private ack(c: string, q: InputQueue): void {
    if (q.ackTimer || q.next === 0) return
    q.ackTimer = setTimeout(() => {
      q.ackTimer = null
      this.down.push({ t: 'ack', c, s: q.next - 1 })
    }, ACK_DELAY_MS)
  }

  private async rpc(c: string, id: string, method: string, args: unknown[]): Promise<void> {
    // 送り直された呼び出しは実行し直さない（結果が出ていれば送り直す）
    const key = `${c} ${id}`
    const seen = this.rpcs.get(key)
    if (seen) {
      if (seen.result) this.down.push(seen.result)
      return
    }
    const memo: { at: number; result: object | null } = { at: this.now(), result: null }
    this.rpcs.set(key, memo)
    for (const [k, v] of this.rpcs) if (this.now() - v.at > RPC_MEMORY_MS) this.rpcs.delete(k)
    let msg: object
    if (!READ_ONLY_RPCS.has(method) && !this.mayOperate(c)) {
      msg = { t: 'rpc-r', c, id, ok: false, e: NOT_CONTROLLER_ERROR }
      memo.result = msg
      this.down.push(msg)
      return
    }
    try {
      const r = await this.deps.host.rpc(method, args)
      msg = { t: 'rpc-r', c, id, ok: true, r: r ?? null }
    } catch (e) {
      msg = { t: 'rpc-r', c, id, ok: false, e: (e as Error).message }
    }
    memo.result = msg
    this.down.push(msg)
  }

  // ---- 内部 ----

  /** しばらく知らせのないブラウザは、見るのをやめたとみなす */
  expireLeases(): void {
    const limit = this.now() - WATCH_LEASE_MS * 3
    for (const [c, w] of [...this.watchers]) {
      if (w.at < limit) {
        this.watchers.delete(c)
        this.inputs.delete(c)
      }
    }
    // 主導権を持つブラウザから知らせが途絶えたら、主導権を手放させる（ほかのブラウザが取れるように）
    if (this.controller !== null && this.controllerAt < limit) this.setController(null)
    this.forgetUnwatched()
    this.notifyWatching()
  }

  private tabIds(): Set<string> {
    return new Set(this.deps.host.layout().sessions.flatMap((s) => s.tabs.map((t) => t.id)))
  }

  private announce(): void {
    const { pcId, pcName, version, client } = this.deps
    const msg = { t: 'pc', pcId, name: pcName, version, proto: PROTOCOL_VERSION, ...this.deps.lobbyExtra }
    client.publish(LOBBY_CHANNEL, [msg]).catch((e: Error) => {
      this.deps.log?.(`名乗れませんでした: ${e.message}`)
    })
  }

  private sendAll(): void {
    if (!this.started) return
    const layout = this.deps.host.layout()
    this.down.push({ t: 'layout', layout })
    const list = layout.sessions.flatMap((s) => s.tabs.map((t) => this.deps.host.tabStatus(t.id)))
    this.down.push({ t: 'tabs', list })
    this.down.push({ t: 'ctl', c: this.controller })
  }

  private merge(prev: Queued, next: Queued): Queued | null {
    const p = prev as Partial<OutputMessage>
    const n = next as Partial<OutputMessage>
    if (p.t !== 'out' || n.t !== 'out' || p.tab !== n.tab || p.gen !== n.gen) return null
    if ((p.d?.length ?? 0) + (n.d?.length ?? 0) > MERGE_LIMIT_CHARS) return null
    return { ...p, d: (p.d ?? '') + (n.d ?? '') } as OutputMessage
  }

  /**
   * 送る直前に、出力と大きさの変化に連番を振る（古い画面のものは -1 にして、ブラウザに捨てさせる）。
   * 「ここまで送った」の印には、次に振る連番を入れる
   */
  private prepare(msg: Queued): Queued {
    const m = msg as Partial<OutputMessage | SizeMessage> | { t: 'mark'; tab: string; gen: number; s: number }
    if (m.t === 'mark') {
      const g = this.gens.get(m.tab as string)
      return { ...m, s: g && g.gen === m.gen ? g.seq : -1 }
    }
    if ((m.t !== 'out' && m.t !== 'resize') || typeof m.tab !== 'string') return msg
    const g = this.gens.get(m.tab)
    if (!g || g.gen !== m.gen) return { ...m, s: -1 } as Queued
    return { ...m, s: g.seq++ } as Queued
  }
}

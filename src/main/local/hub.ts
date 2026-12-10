/**
 * ローカル接続の、チャンネルの受け渡し（AppSync Events の代わり）。
 * - 中継機（RemoteRelay）には、AppSync Events と同じ口（subscribe・publish）を見せる
 * - ブラウザ（WebSocket）からの発行は中継機だけに渡し、ほかのブラウザには流さない（PC になりすました名乗りなどを防ぐ）
 * - 中継機からの発行は、そのチャンネルを購読しているブラウザに送る
 * - 扱うチャンネルは、ロビーとこの PC の up・down だけ。中身は暗号化されたまま通す（開くのは中継機とブラウザ）
 */
import { downChannel, LOBBY_CHANNEL, upChannel } from '@shared/remote/protocol'
import { LOCAL_DEAD_MS, LOCAL_HEARTBEAT_MS, parseLocalUp, type LocalDown } from '@shared/remote/local'

/** WebSocket の接続の必要な部分（テストで差し替えられるように） */
export interface HubConn {
  send(text: string): void
  close(code?: number, reason?: string): void
  onmessage: ((text: string) => void) | null
  onclose: (() => void) | null
}

export interface LocalHubOptions {
  pcId: string
  /** 同時につなげるブラウザの数 */
  maxClients?: number
  /** 1 つの接続から 1 秒に受けるメッセージの数の上限（超えたら切る） */
  maxPerSecond?: number
  now?: () => number
  /** つながっているブラウザの数が変わった */
  onClients?: (n: number) => void
}

interface Client {
  conn: HubConn
  subs: Set<string>
  seenAt: number
  windowAt: number
  count: number
}

type Handler = (event: unknown) => void

export class LocalHub {
  private readonly clients = new Set<Client>()
  private readonly handlers = new Map<string, Set<Handler>>()
  private readonly now: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly subscribable: Set<string>
  private readonly publishable: Set<string>

  constructor(private readonly o: LocalHubOptions) {
    this.now = o.now ?? Date.now
    this.subscribable = new Set([LOBBY_CHANNEL, downChannel(o.pcId)])
    this.publishable = new Set([LOBBY_CHANNEL, upChannel(o.pcId)])
  }

  get clientCount(): number {
    return this.clients.size
  }

  start(): void {
    if (this.timer) return
    this.timer = setInterval(() => this.beat(), LOCAL_HEARTBEAT_MS)
    this.timer.unref?.()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const c of [...this.clients]) c.conn.close(1001, 'going away')
    this.clients.clear()
    this.o.onClients?.(0)
  }

  /** 生きている知らせを送り、しばらく何も届かない接続を切る（テストからも呼ぶ） */
  beat(): void {
    const limit = this.now() - LOCAL_DEAD_MS
    for (const c of [...this.clients]) {
      if (c.seenAt < limit) c.conn.close(1001, 'timeout')
      else this.send(c, { op: 'hb' })
    }
  }

  // ---- 中継機の側（RelayClient） ----

  subscribe(channel: string, handler: Handler): () => void {
    let set = this.handlers.get(channel)
    if (!set) this.handlers.set(channel, (set = new Set()))
    set.add(handler)
    return () => void set.delete(handler)
  }

  async publish(channel: string, events: unknown[]): Promise<void> {
    for (const c of this.clients) {
      if (!c.subs.has(channel)) continue
      for (const e of events) this.send(c, { op: 'ev', ch: channel, e })
    }
  }

  // ---- ブラウザの側 ----

  /** WebSocket の接続を受け持つ */
  attach(conn: HubConn): boolean {
    if (this.clients.size >= (this.o.maxClients ?? 32)) {
      conn.close(1013, 'too many clients')
      return false
    }
    const c: Client = { conn, subs: new Set(), seenAt: this.now(), windowAt: this.now(), count: 0 }
    this.clients.add(c)
    conn.onmessage = (text) => this.receive(c, text)
    conn.onclose = () => {
      if (this.clients.delete(c)) this.o.onClients?.(this.clients.size)
    }
    this.o.onClients?.(this.clients.size)
    return true
  }

  private receive(c: Client, text: string): void {
    const t = this.now()
    c.seenAt = t
    if (t - c.windowAt >= 1000) {
      c.windowAt = t
      c.count = 0
    }
    if (++c.count > (this.o.maxPerSecond ?? 400)) {
      c.conn.close(1008, 'rate limit')
      return
    }
    const m = parseLocalUp(text)
    if (!m) return this.send(c, { op: 'err', m: 'メッセージの形が違います' })
    switch (m.op) {
      case 'hb':
        return
      case 'sub':
        if (!this.subscribable.has(m.ch)) return this.send(c, { op: 'err', m: `購読できないチャンネルです: ${m.ch}` })
        c.subs.add(m.ch)
        return
      case 'unsub':
        c.subs.delete(m.ch)
        return
      case 'pub': {
        if (!this.publishable.has(m.ch)) return this.send(c, { op: 'err', m: `発行できないチャンネルです: ${m.ch}` })
        const hs = this.handlers.get(m.ch)
        if (!hs) return
        for (const e of m.ev) {
          for (const h of [...hs]) {
            try {
              h(e)
            } catch {
              // 1 つの失敗で、ほかを止めない
            }
          }
        }
      }
    }
  }

  private send(c: Client, m: LocalDown): void {
    try {
      c.conn.send(JSON.stringify(m))
    } catch {
      c.conn.close(1011, 'send failed')
    }
  }
}

/**
 * ブラウザ版: ローカル接続（PC の nagaya が配った画面から、同じ場所の /ws に WebSocket でつなぐ）。
 * AppSync Events の接続（EventsClient）と同じ口（subscribe・publish・start・onState）を見せるので、MultiPc はそのまま使える。
 * 切れたら間を空けてつなぎ直し、購読もし直す。決めごとは @shared/remote/local。
 */
import type { ConnectionState, WebSocketCtor, WebSocketLike } from '@shared/remote/appsync'
import { LOCAL_DEAD_MS, LOCAL_HEARTBEAT_MS, LOCAL_MAX_EVENTS, LOCAL_WS_PATH, parseLocalDown, type LocalUp } from '@shared/remote/local'

export interface LocalClientOptions {
  /** wss://<この画面の場所>/ws */
  url: string
  WebSocket: WebSocketCtor
  onState?: (state: ConnectionState, detail?: string) => void
  reconnectDelaysMs?: number[]
}

type Handler = (event: unknown) => void

const OPEN = 1
const DEFAULT_DELAYS = [500, 1000, 2000, 5000, 10_000]

export class LocalClient {
  private ws: WebSocketLike | null = null
  private readonly handlers = new Map<string, Set<Handler>>()
  private attempt = 0
  private closed = false
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private beatTimer: ReturnType<typeof setInterval> | null = null
  private seenAt = 0

  constructor(private readonly o: LocalClientOptions) {}

  start(): void {
    this.closed = false
    this.open()
  }

  close(): void {
    this.closed = true
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
    this.stopBeat()
    this.ws?.close(1000)
    this.ws = null
    this.o.onState?.('closed')
  }

  subscribe(channel: string, handler: Handler): () => void {
    let set = this.handlers.get(channel)
    if (!set) {
      this.handlers.set(channel, (set = new Set()))
      this.send({ op: 'sub', ch: channel })
    }
    set.add(handler)
    return () => {
      set.delete(handler)
      if (set.size === 0 && this.handlers.get(channel) === set) {
        this.handlers.delete(channel)
        this.send({ op: 'unsub', ch: channel })
      }
    }
  }

  /** 送る（つながっていなければ失敗する。送り直しは呼ぶ側が受け持つ） */
  async publish(channel: string, events: unknown[]): Promise<void> {
    if (!this.ws || this.ws.readyState !== OPEN) throw new Error('つながっていません')
    for (let i = 0; i < events.length; i += LOCAL_MAX_EVENTS) {
      this.send({ op: 'pub', ch: channel, ev: events.slice(i, i + LOCAL_MAX_EVENTS) })
    }
  }

  private send(m: LocalUp): void {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(m))
  }

  private open(): void {
    if (this.closed) return
    this.o.onState?.('connecting')
    let ws: WebSocketLike
    try {
      ws = new this.o.WebSocket(this.o.url, [])
    } catch (e) {
      this.retry((e as Error).message)
      return
    }
    this.ws = ws
    ws.onopen = () => {
      if (this.ws !== ws) return
      this.attempt = 0
      this.seenAt = Date.now()
      for (const ch of this.handlers.keys()) this.send({ op: 'sub', ch })
      this.startBeat(ws)
      this.o.onState?.('connected')
    }
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return
      this.seenAt = Date.now()
      const m = typeof ev.data === 'string' ? parseLocalDown(ev.data) : null
      if (m?.op === 'ev') {
        for (const h of [...(this.handlers.get(m.ch) ?? [])]) {
          try {
            h(m.e)
          } catch {
            // 1 つの失敗で、ほかを止めない
          }
        }
      } else if (m?.op === 'err') {
        console.warn(`[nagaya] ローカル接続: ${m.m}`)
      }
    }
    ws.onclose = (ev) => {
      if (this.ws !== ws) return
      this.ws = null
      this.stopBeat()
      this.retry(ev.reason || (ev.code ? `コード ${ev.code}` : ''))
    }
    ws.onerror = () => undefined
  }

  private startBeat(ws: WebSocketLike): void {
    this.stopBeat()
    this.beatTimer = setInterval(() => {
      if (this.ws !== ws) return
      // しばらく何も届かなければ、切れたとみなしてつなぎ直す（スリープから戻ったときなど）
      if (Date.now() - this.seenAt > LOCAL_DEAD_MS) {
        ws.onclose = null
        ws.close()
        this.ws = null
        this.stopBeat()
        this.retry('応答がありません')
        return
      }
      this.send({ op: 'hb' })
    }, LOCAL_HEARTBEAT_MS)
  }

  private stopBeat(): void {
    if (this.beatTimer) clearInterval(this.beatTimer)
    this.beatTimer = null
  }

  private retry(detail: string): void {
    if (this.closed) return
    this.o.onState?.('disconnected', detail)
    const delays = this.o.reconnectDelaysMs ?? DEFAULT_DELAYS
    const wait = delays[Math.min(this.attempt, delays.length - 1)]
    this.attempt++
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null
      this.open()
    }, wait)
  }
}

/** この画面の場所から、/ws の URL を作る */
export function localWsUrl(loc: { protocol: string; host: string }): string {
  return `${loc.protocol === 'https:' ? 'wss' : 'ws'}://${loc.host}${LOCAL_WS_PATH}`
}

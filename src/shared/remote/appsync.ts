/**
 * AppSync Events の WebSocket の接続（PC の nagaya とブラウザの両方で使う）。
 * 認証は Cognito のユーザープール（ID トークン）。切れたら間を空けてつなぎ直し、購読もし直す。
 *
 * 手順（AppSync Events の WebSocket のプロトコル）:
 * 1. wss://<リアルタイムのドメイン>/event/realtime に、サブプロトコル aws-appsync-event-ws と
 *    header-<認証の JSON を base64url にしたもの> を付けてつなぐ
 * 2. connection_init を送り、connection_ack を待つ（connectionTimeoutMs のあいだ何も来なければ切れたとみなす）
 * 3. subscribe・publish にも、それぞれ認証（authorization）を付ける
 */

/** WebSocket の必要な部分（ブラウザと Node の WebSocket のどちらでも使えるように） */
export interface WebSocketLike {
  readonly readyState: number
  send(data: string): void
  close(code?: number, reason?: string): void
  onopen: ((ev: unknown) => void) | null
  onmessage: ((ev: { data: unknown }) => void) | null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null
  onerror: ((ev: unknown) => void) | null
}

export type WebSocketCtor = new (url: string, protocols: string[]) => WebSocketLike

export type ConnectionState = 'connecting' | 'connected' | 'disconnected' | 'closed'

export interface EventsClientOptions {
  /** HTTP のドメイン（xxx.appsync-api.<リージョン>.amazonaws.com） */
  httpHost: string
  /** リアルタイムのドメイン（xxx.appsync-realtime-api.<リージョン>.amazonaws.com） */
  realtimeHost: string
  /** ID トークンを返す（期限が近ければ更新したものを返す） */
  getToken: () => Promise<string>
  WebSocket: WebSocketCtor
  onState?: (state: ConnectionState, detail?: string) => void
  /** つなぎ直すまでの待ち時間（ミリ秒）。回数が増えるほど長くし、最後の値で繰り返す */
  reconnectDelaysMs?: number[]
  /** 応答を待つ時間（ミリ秒） */
  timeoutMs?: number
}

type Handler = (event: unknown) => void

interface Subscription {
  id: string
  channel: string
  handler: Handler
}

interface Pending {
  resolve: () => void
  reject: (e: Error) => void
  timer: ReturnType<typeof setTimeout>
}

const OPEN = 1
const DEFAULT_DELAYS = [1000, 2000, 5000, 10_000, 30_000]

/** JSON を base64url にする（UTF-8） */
export function base64Url(obj: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(obj))
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

let counter = 0
/** メッセージの ID（英数字とハイフン。1 接続の中で重ならない） */
function newId(): string {
  counter = (counter + 1) % 1_000_000_000
  return `${Date.now().toString(36)}-${counter.toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** AppSync Events のエラーの中身を1行にする */
function errorText(errors: unknown): string {
  if (!Array.isArray(errors) || errors.length === 0) return '不明なエラー'
  return errors
    .map((e) => {
      const o = (e ?? {}) as { errorType?: unknown; message?: unknown }
      return [o.errorType, o.message].filter((v) => typeof v === 'string' && v).join(': ')
    })
    .join(' / ')
}

export class EventsClient {
  private ws: WebSocketLike | null = null
  private state: ConnectionState = 'disconnected'
  private subs = new Map<string, Subscription>()
  private pending = new Map<string, Pending>()
  private attempt = 0
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private kaTimer: ReturnType<typeof setTimeout> | null = null
  private kaTimeoutMs = 300_000
  private closed = false
  private readonly delays: number[]
  private readonly timeoutMs: number

  constructor(private readonly opts: EventsClientOptions) {
    this.delays = opts.reconnectDelaysMs?.length ? opts.reconnectDelaysMs : DEFAULT_DELAYS
    this.timeoutMs = opts.timeoutMs ?? 10_000
  }

  get connectionState(): ConnectionState {
    return this.state
  }

  /** つなぐ（つながらなければ、つながるまで間を空けて繰り返す） */
  start(): void {
    this.closed = false
    if (this.ws || this.reconnectTimer) return
    void this.connect()
  }

  /** 切る（もうつなぎ直さない） */
  close(): void {
    this.closed = true
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
    this.dropSocket()
    this.setState('closed')
  }

  /** 購読する。つながっていなければ、つながったときに購読する。戻り値で購読をやめる */
  subscribe(channel: string, handler: Handler): () => void {
    const sub: Subscription = { id: newId(), channel, handler }
    this.subs.set(sub.id, sub)
    if (this.state === 'connected') void this.sendSubscribe(sub)
    return () => {
      if (!this.subs.delete(sub.id)) return
      if (this.state === 'connected' && this.ws?.readyState === OPEN) {
        this.ws.send(JSON.stringify({ type: 'unsubscribe', id: sub.id }))
      }
    }
  }

  /** 発行する（events はそれぞれ JSON にして送る。最大 5 件） */
  async publish(channel: string, events: unknown[]): Promise<void> {
    if (this.state !== 'connected' || !this.ws) throw new Error('つながっていません')
    const token = await this.opts.getToken()
    // トークンを待つあいだに切れていることがある
    const ws = this.ws
    if (!ws || ws.readyState !== OPEN || this.state !== 'connected') throw new Error('つながっていません')
    const id = newId()
    const done = this.waitFor(id)
    ws.send(
      JSON.stringify({
        type: 'publish',
        id,
        channel,
        events: events.map((e) => JSON.stringify(e)),
        authorization: this.auth(token),
      }),
    )
    return done
  }

  private auth(token: string): Record<string, string> {
    return { host: this.opts.httpHost, Authorization: token }
  }

  private waitFor(id: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('応答がありません'))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, reject, timer })
    })
  }

  private settle(id: unknown, error?: string): void {
    if (typeof id !== 'string') return
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    clearTimeout(p.timer)
    if (error === undefined) p.resolve()
    else p.reject(new Error(error))
  }

  private setState(state: ConnectionState, detail?: string): void {
    if (this.state === state && detail === undefined) return
    this.state = state
    this.opts.onState?.(state, detail)
  }

  private async connect(): Promise<void> {
    this.setState('connecting')
    let token: string
    try {
      token = await this.opts.getToken()
    } catch (e) {
      this.scheduleReconnect(`ログインできません: ${(e as Error).message}`)
      return
    }
    if (this.closed) return
    let ws: WebSocketLike
    try {
      ws = new this.opts.WebSocket(`wss://${this.opts.realtimeHost}/event/realtime`, [
        'aws-appsync-event-ws',
        `header-${base64Url(this.auth(token))}`,
      ])
    } catch (e) {
      this.scheduleReconnect((e as Error).message)
      return
    }
    this.ws = ws
    const ackTimer = setTimeout(() => {
      if (this.ws === ws && this.state === 'connecting') this.fail(ws, '接続の応答がありません')
    }, this.timeoutMs)
    ws.onopen = () => ws.send(JSON.stringify({ type: 'connection_init' }))
    ws.onerror = () => {
      // 続けて onclose が来るので、そちらでつなぎ直す
    }
    ws.onclose = (ev) => {
      clearTimeout(ackTimer)
      if (this.ws !== ws) return
      this.fail(ws, `切れました${ev?.code ? `（${ev.code}${ev.reason ? ` ${ev.reason}` : ''}）` : ''}`)
    }
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return
      let msg: Record<string, unknown>
      try {
        msg = JSON.parse(String(ev.data)) as Record<string, unknown>
      } catch {
        return
      }
      this.touch(ws)
      switch (msg.type) {
        case 'connection_ack':
          clearTimeout(ackTimer)
          if (typeof msg.connectionTimeoutMs === 'number' && msg.connectionTimeoutMs > 0) this.kaTimeoutMs = msg.connectionTimeoutMs
          this.attempt = 0
          this.setState('connected')
          this.touch(ws)
          for (const sub of this.subs.values()) void this.sendSubscribe(sub)
          break
        case 'connection_error':
          this.fail(ws, `接続できません: ${errorText(msg.errors)}`)
          break
        case 'data': {
          const sub = typeof msg.id === 'string' ? this.subs.get(msg.id) : undefined
          if (!sub) break
          const events = Array.isArray(msg.event) ? msg.event : [msg.event]
          for (const e of events) {
            try {
              sub.handler(e)
            } catch {
              // 1 件の処理の失敗で、ほかを止めない
            }
          }
          break
        }
        case 'publish_success': {
          const failed = Array.isArray(msg.failed) ? msg.failed : []
          this.settle(msg.id, failed.length ? `一部を送れませんでした（${failed.length} 件）` : undefined)
          break
        }
        case 'publish_error':
        case 'subscribe_error':
        case 'broadcast_error':
        case 'error':
          this.settle(msg.id, errorText(msg.errors))
          if (msg.type === 'subscribe_error') this.opts.onState?.(this.state, `購読できません: ${errorText(msg.errors)}`)
          break
        case 'subscribe_success':
          this.settle(msg.id)
          break
        default:
          // ka（生きている知らせ）など
          break
      }
    }
  }

  private async sendSubscribe(sub: Subscription): Promise<void> {
    let token: string
    try {
      token = await this.opts.getToken()
    } catch {
      return
    }
    if (this.state !== 'connected' || this.ws?.readyState !== OPEN || !this.subs.has(sub.id)) return
    this.ws.send(JSON.stringify({ type: 'subscribe', id: sub.id, channel: sub.channel, authorization: this.auth(token) }))
  }

  /** 何か届いたら、切れたとみなすまでの時計を戻す */
  private touch(ws: WebSocketLike): void {
    if (this.kaTimer) clearTimeout(this.kaTimer)
    this.kaTimer = setTimeout(() => {
      if (this.ws === ws) this.fail(ws, '応答が途絶えました')
    }, this.kaTimeoutMs)
  }

  private fail(ws: WebSocketLike, reason: string): void {
    if (this.ws !== ws) return
    this.dropSocket()
    if (this.closed) return
    this.scheduleReconnect(reason)
  }

  private dropSocket(): void {
    if (this.kaTimer) clearTimeout(this.kaTimer)
    this.kaTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null
      try {
        ws.close()
      } catch {
        // 無視
      }
    }
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('切れました'))
      this.pending.delete(id)
    }
  }

  private scheduleReconnect(reason: string): void {
    if (this.closed || this.reconnectTimer) return
    const delay = this.delays[Math.min(this.attempt, this.delays.length - 1)]
    this.attempt++
    this.setState('disconnected', `${reason}。${Math.round(delay / 1000)} 秒後につなぎ直します`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
  }
}

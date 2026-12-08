import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64Url, EventsClient, type WebSocketLike } from '../src/shared/remote/appsync'

/** テスト用の WebSocket（送ったものを記録し、届くものをテストから流す） */
class FakeWs implements WebSocketLike {
  static all: FakeWs[] = []
  readyState = 0
  sent: Record<string, unknown>[] = []
  onopen: ((ev: unknown) => void) | null = null
  onmessage: ((ev: { data: unknown }) => void) | null = null
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null
  onerror: ((ev: unknown) => void) | null = null
  closed = false

  constructor(
    readonly url: string,
    readonly protocols: string[],
  ) {
    FakeWs.all.push(this)
  }

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close(): void {
    this.closed = true
    this.readyState = 3
  }

  open(): void {
    this.readyState = 1
    this.onopen?.({})
  }

  receive(msg: unknown): void {
    this.onmessage?.({ data: JSON.stringify(msg) })
  }

  drop(code = 1006): void {
    this.readyState = 3
    this.onclose?.({ code })
  }

  last(type: string): Record<string, unknown> | undefined {
    return [...this.sent].reverse().find((m) => m.type === type)
  }
}

function makeClient(onState = vi.fn()) {
  const client = new EventsClient({
    httpHost: 'h.appsync-api.ap-northeast-1.amazonaws.com',
    realtimeHost: 'h.appsync-realtime-api.ap-northeast-1.amazonaws.com',
    getToken: async () => 'TOKEN',
    WebSocket: FakeWs,
    onState,
    reconnectDelaysMs: [1000, 5000],
  })
  return { client, onState }
}

/** つないで connection_ack まで進める */
async function connect(client: EventsClient): Promise<FakeWs> {
  client.start()
  await vi.advanceTimersByTimeAsync(0)
  const ws = FakeWs.all[FakeWs.all.length - 1]
  ws.open()
  ws.receive({ type: 'connection_ack', connectionTimeoutMs: 300000 })
  await vi.advanceTimersByTimeAsync(0)
  return ws
}

describe('EventsClient（AppSync Events の接続）', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    FakeWs.all = []
  })
  afterEach(() => vi.useRealTimers())

  it('サブプロトコルに認証を付けてつなぎ、connection_init を送る', async () => {
    const { client, onState } = makeClient()
    const ws = await connect(client)
    expect(ws.url).toBe('wss://h.appsync-realtime-api.ap-northeast-1.amazonaws.com/event/realtime')
    expect(ws.protocols[0]).toBe('aws-appsync-event-ws')
    expect(ws.protocols[1]).toBe(`header-${base64Url({ host: 'h.appsync-api.ap-northeast-1.amazonaws.com', Authorization: 'TOKEN' })}`)
    expect(ws.sent[0]).toEqual({ type: 'connection_init' })
    expect(onState).toHaveBeenLastCalledWith('connected', undefined)
  })

  it('base64url は + / = を使わない', () => {
    const s = base64Url({ x: '>>>???' })
    expect(s).not.toMatch(/[+/=]/)
  })

  it('購読し、届いたイベントを渡す', async () => {
    const { client } = makeClient()
    const ws = await connect(client)
    const got: unknown[] = []
    client.subscribe('/nagaya/lobby', (e) => got.push(e))
    await vi.advanceTimersByTimeAsync(0)
    const sub = ws.last('subscribe')!
    expect(sub.channel).toBe('/nagaya/lobby')
    expect(sub.authorization).toEqual({ host: 'h.appsync-api.ap-northeast-1.amazonaws.com', Authorization: 'TOKEN' })
    ws.receive({ type: 'data', id: sub.id, event: ['{"t":"discover","c":"b1"}', '{"t":"x"}'] })
    expect(got).toEqual(['{"t":"discover","c":"b1"}', '{"t":"x"}'])
  })

  it('発行は JSON にした文字列の配列で送り、publish_success で終わる', async () => {
    const { client } = makeClient()
    const ws = await connect(client)
    const p = client.publish('/nagaya/pc-1/down', [{ t: 'state' }])
    await vi.advanceTimersByTimeAsync(0)
    const pub = ws.last('publish')!
    expect(pub.events).toEqual(['{"t":"state"}'])
    ws.receive({ type: 'publish_success', id: pub.id, successful: [{ identifier: 'x', index: 0 }], failed: [] })
    await expect(p).resolves.toBeUndefined()
  })

  it('publish_error なら理由付きで失敗する', async () => {
    const { client } = makeClient()
    const ws = await connect(client)
    const p = client.publish('/nagaya/x', [{}])
    await vi.advanceTimersByTimeAsync(0)
    ws.receive({ type: 'publish_error', id: ws.last('publish')!.id, errors: [{ errorType: 'UnauthorizedException', message: 'no' }] })
    await expect(p).rejects.toThrow('UnauthorizedException: no')
  })

  it('切れたら間を空けてつなぎ直し、購読し直す', async () => {
    const { client, onState } = makeClient()
    const ws = await connect(client)
    client.subscribe('/nagaya/lobby', () => undefined)
    await vi.advanceTimersByTimeAsync(0)
    ws.drop()
    expect(onState).toHaveBeenLastCalledWith('disconnected', expect.stringContaining('1 秒後'))
    await vi.advanceTimersByTimeAsync(1000)
    const ws2 = FakeWs.all[FakeWs.all.length - 1]
    expect(ws2).not.toBe(ws)
    ws2.open()
    ws2.receive({ type: 'connection_ack', connectionTimeoutMs: 300000 })
    await vi.advanceTimersByTimeAsync(0)
    expect(ws2.last('subscribe')?.channel).toBe('/nagaya/lobby')
  })

  it('connectionTimeoutMs のあいだ何も届かなければ、切れたとみなす', async () => {
    const { client, onState } = makeClient()
    const ws = await connect(client)
    await vi.advanceTimersByTimeAsync(299_000)
    ws.receive({ type: 'ka' })
    await vi.advanceTimersByTimeAsync(299_000)
    expect(client.connectionState).toBe('connected')
    await vi.advanceTimersByTimeAsync(2000)
    expect(ws.closed).toBe(true)
    expect(onState).toHaveBeenCalledWith('disconnected', expect.stringContaining('応答が途絶えました'))
  })

  it('close したら、もうつなぎ直さない', async () => {
    const { client } = makeClient()
    await connect(client)
    client.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(FakeWs.all.length).toBe(1)
    expect(client.connectionState).toBe('closed')
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NOT_CONTROLLER_ERROR, RemoteRelay, type RelayClient, type RelayHost } from '../src/main/remote/relay'
import { asDownMessage, parseEvent, type DownMessage } from '../src/shared/remote/protocol'
import { Outbox } from '../src/shared/remote/outbox'
import type { Layout } from '../src/shared/types'

const tab = (id: string) => ({ id, name: '', host: 'linux-a', command: '', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' })
const layout: Layout = {
  groups: [{ id: 'g1', name: 'G', collapsed: false }],
  sessions: [{ id: 's1', name: 'auth', groupId: 'g1', tabs: [tab('t1'), tab('t2')], splits: [] }],
}

/** テスト用の接続（発行を記録し、購読にテストから流す） */
function fakeClient() {
  const handlers = new Map<string, (e: unknown) => void>()
  const published: { channel: string; events: unknown[] }[] = []
  const client: RelayClient = {
    subscribe: (channel, h) => {
      handlers.set(channel, h)
      return () => handlers.delete(channel)
    },
    publish: async (channel, events) => {
      published.push({ channel, events })
    },
  }
  const down = (): DownMessage[] =>
    published
      .filter((p) => p.channel === '/nagaya/pc-1/down')
      .flatMap((p) => p.events)
      .map((e) => asDownMessage(parseEvent(JSON.parse(JSON.stringify(e)))))
      .filter((m): m is DownMessage => m !== null)
  const up = (m: unknown) => handlers.get('/nagaya/pc-1/up')?.(JSON.stringify(m))
  return { client, published, handlers, down, up }
}

function setup() {
  const fc = fakeClient()
  const snapshots: { tab: string; cb: (s: { data: string; cols: number; rows: number }) => void }[] = []
  const host = {
    layout: () => layout,
    tabStatus: (id: string) => ({ tab: id, state: id === 't1' ? 'blocked' : 'idle', conn: id === 't1' ? 'running' : 'exited' }),
    snapshot: vi.fn((tab: string, cb: (s: { data: string; cols: number; rows: number }) => void) => snapshots.push({ tab, cb })),
    input: vi.fn(),
    resize: vi.fn(),
    rpc: vi.fn(async (m: string, a: unknown[]) => {
      if (m === 'boom') throw new Error('だめでした')
      return { m, a }
    }),
  } satisfies RelayHost
  let now = 0
  const relay = new RemoteRelay({
    pcId: 'pc-1',
    pcName: 'PC A',
    version: '0.8.0',
    client: fc.client,
    host,
    now: () => now,
    outbox: { batchMs: 10, maxPerSecond: 100 },
  })
  relay.start()
  /** 頼まれた画面を返す */
  const answer = (data: string, cols = 80, rows = 24) => {
    for (const s of snapshots.splice(0)) s.cb({ data, cols, rows })
  }
  return { ...fc, relay, host, answer, setNow: (t: number) => (now = t) }
}

describe('RemoteRelay（中継機）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('つながったら版付きで名乗り、セッション一覧とタブの状態を送る', async () => {
    const t = setup()
    t.relay.connected()
    await vi.advanceTimersByTimeAsync(50)
    expect(t.published[0]).toEqual({ channel: '/nagaya/lobby', events: [{ t: 'pc', pcId: 'pc-1', name: 'PC A', version: '0.8.0', proto: 3 }] })
    const ms = t.down()
    expect(ms[0]).toEqual({ t: 'layout', layout })
    expect(ms[1]).toEqual({
      t: 'tabs',
      list: [
        { tab: 't1', state: 'blocked', conn: 'running' },
        { tab: 't2', state: 'idle', conn: 'exited' },
      ],
    })
  })

  it('見始めたタブだけ画面を求め、画面のあとの出力に 0 からの連番を振る（まとめても飛ばない）', async () => {
    const t = setup()
    t.up({ t: 'watch', c: 'b1', tabs: ['t1', 'nope'] })
    expect(t.host.snapshot).toHaveBeenCalledTimes(1)
    t.answer('SCREEN')
    t.relay.output('t1', 'a')
    t.relay.output('t1', 'b')
    t.relay.resized('t1', 100, 30)
    t.relay.output('t1', 'c')
    t.relay.output('t2', 'secret') // 見られていない
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down()).toEqual([
      { t: 'snap', tab: 't1', gen: 1, part: 0, parts: 1, d: 'SCREEN', cols: 80, rows: 24 },
      { t: 'out', tab: 't1', gen: 1, s: 0, d: 'ab' },
      { t: 'resize', tab: 't1', gen: 1, s: 1, cols: 100, rows: 30 },
      { t: 'out', tab: 't1', gen: 1, s: 2, d: 'c' },
    ])
  })

  it('同じ一覧を伝え直しても画面は送り直さない。送り直しを求められたら送り、古い画面の出力は捨てさせる', async () => {
    const t = setup()
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    t.answer('S1')
    await vi.advanceTimersByTimeAsync(50)
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    expect(t.host.snapshot).toHaveBeenCalledTimes(1)
    t.relay.output('t1', 'old')
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'], resync: ['t1'] })
    t.answer('S2')
    t.relay.output('t1', 'new')
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down().slice(-3)).toEqual([
      { t: 'out', tab: 't1', gen: 1, s: -1, d: 'old' },
      { t: 'snap', tab: 't1', gen: 2, part: 0, parts: 1, d: 'S2', cols: 80, rows: 24 },
      { t: 'out', tab: 't1', gen: 2, s: 0, d: 'new' },
    ])
  })

  it('キー入力は連番の順に渡し、重複は捨てて、受け取りを知らせる。飛んだ番号はしばらく待ってから飛ばす', async () => {
    const t = setup()
    t.up({ t: 'in', c: 'b1', tab: 't1', d: 'b', s: 1 })
    expect(t.host.input).not.toHaveBeenCalled()
    t.up({ t: 'in', c: 'b1', tab: 't1', d: 'a', s: 0 })
    t.up({ t: 'in', c: 'b1', tab: 't1', d: 'a', s: 0 })
    expect(t.host.input.mock.calls).toEqual([
      ['t1', 'a'],
      ['t1', 'b'],
    ])
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down().filter((m) => m.t === 'ack')).toContainEqual({ t: 'ack', c: 'b1', s: 1 })
    t.up({ t: 'in', c: 'b1', tab: 't1', d: 'd', s: 3 })
    await vi.advanceTimersByTimeAsync(4900)
    expect(t.host.input).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(200)
    expect(t.host.input).toHaveBeenLastCalledWith('t1', 'd')
  })

  it('出力が落ち着いたら「ここまで送った」の印を送る', async () => {
    const t = setup()
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    t.answer('S')
    t.relay.output('t1', 'a')
    t.relay.output('t1', 'b')
    await vi.advanceTimersByTimeAsync(2000)
    expect(t.down().at(-1)).toEqual({ t: 'mark', tab: 't1', gen: 1, s: 1 })
  })

  it('大きさの求めは、そのタブを見ているブラウザからのものだけ受ける', () => {
    const t = setup()
    t.up({ t: 'size', c: 'b1', tab: 't1', cols: 40, rows: 20 })
    expect(t.host.resize).not.toHaveBeenCalled()
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    t.up({ t: 'size', c: 'b1', tab: 't1', cols: 40, rows: 20 })
    expect(t.host.resize).toHaveBeenCalledWith('t1', 40, 20)
  })

  it('機能の呼び出しの結果を、呼んだブラウザの ID 付きで返す（失敗は理由付き）', async () => {
    const t = setup()
    t.up({ t: 'rpc', c: 'b1', id: 'r1', m: 'getLayout', a: [1] })
    t.up({ t: 'rpc', c: 'b1', id: 'r2', m: 'boom', a: [] })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down()).toEqual([
      { t: 'rpc-r', c: 'b1', id: 'r1', ok: true, r: { m: 'getLayout', a: [1] } },
      { t: 'rpc-r', c: 'b1', id: 'r2', ok: false, r: undefined, e: 'だめでした' },
    ])
  })

  it('知らせが途絶えたブラウザは、見るのをやめたとみなす', () => {
    const t = setup()
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    expect(t.relay.watchedTabs).toEqual(['t1'])
    t.setNow(91_000)
    t.relay.expireLeases()
    expect(t.relay.watchedTabs).toEqual([])
  })

  it('主導権を持つブラウザを知らせ、ほかのブラウザの入力・大きさ・状態を変える呼び出しは受け付けない', async () => {
    const t = setup()
    t.up({ t: 'hello', c: 'b1' })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down().filter((m) => m.t === 'ctl')).toEqual([{ t: 'ctl', c: null }])
    t.up({ t: 'claim', c: 'b1' })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down().filter((m) => m.t === 'ctl').at(-1)).toEqual({ t: 'ctl', c: 'b1' })
    expect(t.relay.controllerId).toBe('b1')
    t.up({ t: 'watch', c: 'b1', tabs: ['t1'] })
    t.up({ t: 'watch', c: 'b2', tabs: ['t1'] })
    // 主導権のないブラウザ: 入力は受け取ったことにして捨てる。大きさは変えない
    t.up({ t: 'in', c: 'b2', tab: 't1', d: 'x', s: 0 })
    t.up({ t: 'size', c: 'b2', tab: 't1', cols: 40, rows: 20 })
    expect(t.host.input).not.toHaveBeenCalled()
    expect(t.host.resize).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down()).toContainEqual({ t: 'ack', c: 'b2', s: 0 })
    // 読むだけの呼び出しは受け、状態を変える呼び出しは断る
    t.up({ t: 'rpc', c: 'b2', id: 'r1', m: 'getLayout', a: [] })
    t.up({ t: 'rpc', c: 'b2', id: 'r2', m: 'removeSession', a: ['s1'] })
    await vi.advanceTimersByTimeAsync(50)
    expect(t.host.rpc.mock.calls.map(([m]) => m)).toEqual(['getLayout'])
    expect(t.down()).toContainEqual({ t: 'rpc-r', c: 'b2', id: 'r2', ok: false, r: undefined, e: NOT_CONTROLLER_ERROR })
    // 主導権を持つブラウザは操作できる
    t.up({ t: 'in', c: 'b1', tab: 't1', d: 'a', s: 0 })
    t.up({ t: 'size', c: 'b1', tab: 't1', cols: 50, rows: 20 })
    t.up({ t: 'rpc', c: 'b1', id: 'r3', m: 'removeSession', a: ['s1'] })
    expect(t.host.input).toHaveBeenCalledWith('t1', 'a')
    expect(t.host.resize).toHaveBeenCalledWith('t1', 50, 20)
    expect(t.host.rpc).toHaveBeenLastCalledWith('removeSession', ['s1'])
    // 取り替える
    t.up({ t: 'claim', c: 'b2' })
    t.up({ t: 'size', c: 'b2', tab: 't1', cols: 40, rows: 20 })
    expect(t.relay.controllerId).toBe('b2')
    expect(t.host.resize).toHaveBeenLastCalledWith('t1', 40, 20)
  })

  it('主導権を持つブラウザから知らせが途絶えたら、主導権を「なし」に戻す', async () => {
    const t = setup()
    t.up({ t: 'claim', c: 'b1' })
    t.setNow(60_000)
    t.up({ t: 'watch', c: 'b1', tabs: [] })
    t.setNow(100_000)
    t.relay.expireLeases()
    expect(t.relay.controllerId).toBe('b1')
    t.setNow(160_000)
    t.relay.expireLeases()
    expect(t.relay.controllerId).toBeNull()
    await vi.advanceTimersByTimeAsync(50)
    expect(t.down().filter((m) => m.t === 'ctl').at(-1)).toEqual({ t: 'ctl', c: null })
  })

  it('止めるときは「いなくなった」を送る', async () => {
    const t = setup()
    await t.relay.stop()
    expect(t.published.at(-1)).toEqual({ channel: '/nagaya/lobby', events: [{ t: 'pc-off', pcId: 'pc-1' }] })
  })
})

describe('Outbox（まとめて発行する）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('混んでいなければ待たずに送る', async () => {
    const sent: unknown[][] = []
    const box = new Outbox(async (events) => void sent.push(events), { batchMs: 30, maxPerSecond: 20 }, () => Date.now())
    box.push({ a: 1 })
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([[{ a: 1 }]])
  })

  it('1 回に 5 件までにし、毎秒の上限を守る', async () => {
    const sent: number[] = []
    const box = new Outbox(
      async (events) => {
        sent.push(events.length)
      },
      { batchMs: 10, maxPerSecond: 2 },
      () => Date.now(),
    )
    for (let i = 0; i < 12; i++) box.push({ i })
    // 毎秒 2 回なので、500 ミリ秒ずつ間を空ける
    await vi.advanceTimersByTimeAsync(100)
    expect(sent).toEqual([5])
    await vi.advanceTimersByTimeAsync(500)
    expect(sent).toEqual([5, 5])
    await vi.advanceTimersByTimeAsync(500)
    expect(sent).toEqual([5, 5, 2])
  })

  it('送れなかったら onError で知らせて、次へ進む', async () => {
    const onError = vi.fn()
    let fail = true
    const box = new Outbox(
      async () => {
        if (fail) {
          fail = false
          throw new Error('x')
        }
      },
      { batchMs: 1, onError },
    )
    box.push({ a: 1 })
    await vi.advanceTimersByTimeAsync(10)
    box.push({ a: 2 })
    await vi.advanceTimersByTimeAsync(100)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(box.size).toBe(0)
  })
})

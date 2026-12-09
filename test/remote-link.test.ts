import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteRelay } from '../src/main/remote/relay'
import type { StreamAction, TabStatus } from '../src/shared/remote/protocol'
import type { Layout } from '../src/shared/types'
import { Lobby, PcLink, type PubSub } from '../src/web/link'

/**
 * AppSync Events の代わり: 発行したものを、そのチャンネルの購読者に（JSON の文字列にして）届ける。
 * 中継機（RemoteRelay）とブラウザ（Lobby・PcLink）を、これでつないで確かめる
 */
class FakeBroker {
  private subs = new Map<string, Set<(e: unknown) => void>>()
  log: { channel: string; event: Record<string, unknown> }[] = []
  /** 配信を取りこぼさせるもの（true を返したら届けない。AppSync Events の取りこぼしのまね） */
  drop: (channel: string, e: Record<string, unknown>) => boolean = () => false

  client(): PubSub {
    return {
      subscribe: (channel, h) => {
        if (!this.subs.has(channel)) this.subs.set(channel, new Set())
        this.subs.get(channel)!.add(h)
        return () => this.subs.get(channel)?.delete(h)
      },
      publish: async (channel, events) => {
        for (const e of events) {
          this.log.push({ channel, event: e as Record<string, unknown> })
          if (this.drop(channel, e as Record<string, unknown>)) continue
          for (const h of this.subs.get(channel) ?? []) h(JSON.stringify(e))
        }
      },
    }
  }
}

const tab = (id: string) => ({ id, name: id, host: '', command: '', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' })
const layout: Layout = { groups: [], sessions: [{ id: 's1', name: 'auth', groupId: null, tabs: [tab('t1')], splits: [] }] }

function setup() {
  const broker = new FakeBroker()
  const inputs: string[] = []
  let rpcCalls = 0
  let pendingSnap: ((s: { data: string; cols: number; rows: number }) => void) | null = null
  const relay = new RemoteRelay({
    pcId: 'pc-1',
    pcName: 'PC A',
    version: '0.8.0',
    client: broker.client(),
    host: {
      layout: () => layout,
      tabStatus: (id) => ({ tab: id, state: 'idle', conn: 'running' }),
      snapshot: (_id, cb) => (pendingSnap = cb),
      input: (_id, d) => inputs.push(d),
      resize: () => undefined,
      rpc: async (m, a) => {
        rpcCalls++
        return { called: m, a }
      },
    },
    outbox: { batchMs: 5, maxPerSecond: 100 },
  })
  relay.start()
  const lobbyChanged = vi.fn()
  const lobby = new Lobby(broker.client(), 'b-1', lobbyChanged)
  lobby.start()
  const link = new PcLink(broker.client(), 'pc-1', 'b-1')
  const streams: [string, StreamAction[]][] = []
  const statuses: TabStatus[] = []
  const layouts: Layout[] = []
  link.on({ stream: (t, a) => streams.push([t, a]), status: (s) => statuses.push(s), layout: (l) => layouts.push(l) })
  link.start()
  return { broker, relay, lobby, link, inputs, streams, statuses, layouts, get rpcCalls() { return rpcCalls }, snap: (data: string) => pendingSnap?.({ data, cols: 80, rows: 24 }) }
}

describe('PcLink（ブラウザ側）と中継機をつないで', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('ロビーで PC を見つけ、つながったら一覧と状態を受け取る', async () => {
    const t = setup()
    t.lobby.discover()
    await vi.advanceTimersByTimeAsync(10)
    expect([...t.lobby.pcs.values()].map((p) => [p.name, p.proto])).toEqual([['PC A', 3]])
    t.link.connected()
    await vi.advanceTimersByTimeAsync(600)
    expect(t.layouts.at(-1)).toEqual(layout)
    expect(t.statuses).toContainEqual({ tab: 't1', state: 'idle', conn: 'running', attempt: undefined, delaySec: undefined })
  })

  it('機能を呼ぶと、結果が返る', async () => {
    const t = setup()
    const p = t.link.rpc('createGroup', 'G')
    await vi.advanceTimersByTimeAsync(10)
    await expect(p).resolves.toEqual({ called: 'createGroup', a: ['G'] })
  })

  it('タブを見ると画面と出力が届き、打った文字はその順に PC の端末に入る', async () => {
    const t = setup()
    t.link.setWatched(['t1'])
    await vi.advanceTimersByTimeAsync(10)
    t.snap('hello')
    t.relay.output('t1', ' world')
    await vi.advanceTimersByTimeAsync(50)
    expect(t.streams.flatMap(([, a]) => a)).toEqual([
      { type: 'reset', data: 'hello', cols: 80, rows: 24 },
      { type: 'write', data: ' world' },
    ])
    t.link.input('t1', 'l')
    t.link.input('t1', 's')
    await vi.advanceTimersByTimeAsync(0)
    t.link.input('t1', '\r')
    await vi.advanceTimersByTimeAsync(10)
    expect(t.inputs.join('')).toBe('ls\r')
    // 同じタイミングで打ったものは 1 件にまとめて送る
    expect(t.broker.log.filter((l) => l.event.t === 'in').map((l) => l.event.d)).toEqual(['ls', '\r'])
  })

  it('機能の呼び出しの結果が取りこぼされても、送り直して結果を受け取る（PC では一度だけ実行する）', async () => {
    const t = setup()
    let dropped = false
    t.broker.drop = (_ch, e) => {
      if (e.t === 'rpc-r' && !dropped) return (dropped = true)
      return false
    }
    const p = t.link.rpc('createGroup', 'G')
    await vi.advanceTimersByTimeAsync(3500)
    await expect(p).resolves.toEqual({ called: 'createGroup', a: ['G'] })
    expect(t.rpcCalls).toBe(1)
  })

  it('キー入力が取りこぼされても、送り直して順に入る', async () => {
    const t = setup()
    let dropped = false
    t.broker.drop = (_ch, e) => {
      if (e.t === 'in' && e.d === 'b' && !dropped) return (dropped = true)
      return false
    }
    t.link.input('t1', 'a')
    await vi.advanceTimersByTimeAsync(0)
    t.link.input('t1', 'b')
    await vi.advanceTimersByTimeAsync(0)
    t.link.input('t1', 'c')
    await vi.advanceTimersByTimeAsync(100)
    expect(t.inputs.join('')).toBe('a')
    await vi.advanceTimersByTimeAsync(1500)
    expect(t.inputs.join('')).toBe('abc')
  })

  it('最後の出力が取りこぼされても、印で気づいて画面を送り直してもらう', async () => {
    const t = setup()
    t.link.setWatched(['t1'])
    await vi.advanceTimersByTimeAsync(10)
    t.snap('hello')
    await vi.advanceTimersByTimeAsync(50)
    t.broker.drop = (_ch, e) => e.t === 'out'
    t.relay.output('t1', ' lost')
    await vi.advanceTimersByTimeAsync(50)
    t.broker.drop = () => false
    await vi.advanceTimersByTimeAsync(2000)
    const resync = t.broker.log.filter((l) => Array.isArray(l.event.resync) && (l.event.resync as string[]).includes('t1'))
    expect(resync.length).toBe(1)
  })

  it('画面が届かないままなら、送り直しを求める', async () => {
    const t = setup()
    t.link.setWatched(['t1'])
    await vi.advanceTimersByTimeAsync(5000)
    const resync = t.broker.log.filter((l) => Array.isArray(l.event.resync) && (l.event.resync as string[]).includes('t1'))
    expect(resync.length).toBeGreaterThan(0)
  })

  it('PC が「いなくなった」と言ったら一覧から外す', async () => {
    const t = setup()
    t.lobby.discover()
    await vi.advanceTimersByTimeAsync(10)
    await t.relay.stop()
    expect(t.lobby.pcs.size).toBe(0)
  })
})

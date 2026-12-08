import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RemoteRelay } from '../src/main/remote/relay'
import type { Layout } from '../src/shared/types'
import type { PubSub } from '../src/web/link'
import { MultiPc } from '../src/web/multi'

/** AppSync Events の代わり（発行したものを、そのチャンネルの購読者に届ける） */
class FakeBroker {
  private subs = new Map<string, Set<(e: unknown) => void>>()
  client(): PubSub {
    return {
      subscribe: (channel, h) => {
        if (!this.subs.has(channel)) this.subs.set(channel, new Set())
        this.subs.get(channel)!.add(h)
        return () => this.subs.get(channel)?.delete(h)
      },
      publish: async (channel, events) => {
        for (const e of events) for (const h of this.subs.get(channel) ?? []) h(JSON.stringify(e))
      },
    }
  }
}

const tab = (id: string) => ({ id, name: '', host: '', command: '', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' })

/** PC 役（中継機）。セッション一覧を持ち、呼ばれた機能を記録する */
function pc(broker: FakeBroker, pcId: string, name: string, layout: Layout) {
  const calls: [string, unknown[]][] = []
  const inputs: [string, string][] = []
  const relay = new RemoteRelay({
    pcId,
    pcName: name,
    version: '0.8.0',
    client: broker.client(),
    host: {
      layout: () => layout,
      tabStatus: (id) => ({ tab: id, state: 'idle', conn: 'running' }),
      snapshot: (_id, cb) => cb({ data: '', cols: 80, rows: 24 }),
      input: (id, d) => inputs.push([id, d]),
      resize: () => undefined,
      rpc: async (m, a) => {
        calls.push([m, a])
        if (m === 'getLayout') return { ...layout, selectedId: null }
        if (m === 'createGroup') return { group: { id: 'new-g', name: a[0], collapsed: false }, layout }
        if (m === 'getRules' || m === 'reloadRules') return { dir: '', errors: [], ruleSets: [] }
        if (m === 'info') return { platform: 'win32', defaultShell: 'powershell.exe', version: '0.8.0' }
        return layout
      },
    },
    outbox: { batchMs: 1, maxPerSecond: 1000 },
  })
  relay.start()
  return { relay, calls, inputs }
}

function setup() {
  const broker = new FakeBroker()
  const a = pc(broker, 'pc-aaaa', 'PC A', {
    groups: [{ id: 'ga', name: 'G', collapsed: false }],
    sessions: [{ id: 'sa', name: 'auth', groupId: 'ga', tabs: [tab('ta')], splits: [] }],
  })
  const b = pc(broker, 'pc-bbbb', 'PC B', { groups: [], sessions: [{ id: 'sb', name: 'docs', groupId: null, tabs: [tab('tb')], splits: [] }] })
  const multi = new MultiPc(broker.client(), 'b-1')
  const changed = vi.fn()
  multi.on({ changed })
  multi.start()
  multi.onConnected()
  return { multi, a, b, changed }
}

describe('MultiPc（すべての PC を束ねる）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('見つけた PC の一覧を、pcId を付けて 1 つにまとめる', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    expect(t.multi.list().map((p) => [p.name, p.online])).toEqual([
      ['PC A', true],
      ['PC B', true],
    ])
    const l = t.multi.layout()
    expect(l.sessions.map((s) => [s.id, s.pcId])).toEqual([
      ['sa', 'pc-aaaa'],
      ['sb', 'pc-bbbb'],
    ])
    expect(l.groups.map((g) => [g.id, g.pcId])).toEqual([['ga', 'pc-aaaa']])
  })

  it('ID の持ち主の PC に振り分ける（機能の呼び出し・キー入力）', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    const p = t.multi.rpcLayout(t.multi.pcOf('sb'), 'removeSession', 'sb')
    await vi.advanceTimersByTimeAsync(50)
    await p
    expect(t.b.calls.some(([m]) => m === 'removeSession')).toBe(true)
    expect(t.a.calls.some(([m]) => m === 'removeSession')).toBe(false)
    t.multi.input('ta', 'x')
    await vi.advanceTimersByTimeAsync(10)
    expect(t.a.inputs).toEqual([['ta', 'x']])
    expect(t.b.inputs).toEqual([])
  })

  it('新しく作るときは、指定した PC に作る', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    const p = t.multi.rpcWithLayout<{ group: { id: string }; layout: Layout }>(t.multi.targetPc('pc-bbbb'), 'createGroup', 'X')
    await vi.advanceTimersByTimeAsync(50)
    const r = await p
    expect(t.b.calls.some(([m, a]) => m === 'createGroup' && a[0] === 'X')).toBe(true)
    expect(r.layout.sessions.length).toBe(2)
  })

  it('見ているタブは、それぞれの PC に分けて伝える', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    t.multi.setWatched(['ta', 'tb'])
    await vi.advanceTimersByTimeAsync(10)
    expect(t.a.relay.watchedTabs).toEqual(['ta'])
    expect(t.b.relay.watchedTabs).toEqual(['tb'])
  })

  it('ブラウザのタブが隠れているあいだは見るのをやめ、戻ったら画面を送り直してもらう', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    t.multi.setWatched(['ta'])
    await vi.advanceTimersByTimeAsync(10)
    expect(t.a.relay.watchedTabs).toEqual(['ta'])
    t.multi.setPaused(true)
    await vi.advanceTimersByTimeAsync(10)
    expect(t.a.relay.watchedTabs).toEqual([])
    // 隠れているあいだに見るタブが変わっても、送ってもらわない
    t.multi.setWatched(['ta', 'tb'])
    await vi.advanceTimersByTimeAsync(10)
    expect(t.b.relay.watchedTabs).toEqual([])
    t.multi.setPaused(false)
    await vi.advanceTimersByTimeAsync(10)
    expect(t.a.relay.watchedTabs).toEqual(['ta'])
    expect(t.b.relay.watchedTabs).toEqual(['tb'])
  })

  it('PC がいなくなったら、オフラインにしてセッションを外す', async () => {
    const t = setup()
    await vi.advanceTimersByTimeAsync(1000)
    await t.b.relay.stop()
    await vi.advanceTimersByTimeAsync(10)
    expect(t.multi.list().map((p) => [p.name, p.online])).toEqual([
      ['PC A', true],
      ['PC B', false],
    ])
    expect(t.multi.layout().sessions.map((s) => s.id)).toEqual(['sa'])
  })
})

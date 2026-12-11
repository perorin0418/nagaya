import { describe, expect, it, vi } from 'vitest'
import { RemoteRelay } from '../src/main/remote/relay'
import { deriveKey, makeCheck, newSalt, securePubSub } from '../src/shared/remote/e2e'
import { isPcChannel } from '../src/shared/remote/protocol'
import { memoryKeyStore } from '../src/web/keystore'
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

/** テストでは鍵を作る繰り返しを減らす */
const IT = 1000
const PASS = 'correct horse battery staple'

/** 中継機の時計を進める分（知らせが途絶えたことにするため） */
let clockSkew = 0

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function until(f: () => boolean, ms = 3000): Promise<void> {
  const t = Date.now()
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await wait(10)
  }
}

/** PC 役（中継機）。合言葉で暗号化してつなぐ。セッション一覧を持ち、呼ばれた機能を記録する */
/**
 * 主導権を知らない古い PC のふりをする（claim を受け取らず、ctl を送らない）
 */
function asOldPc(client: PubSub): PubSub {
  const kind = (e: unknown): unknown => {
    const v = typeof e === 'string' ? (JSON.parse(e) as unknown) : e
    return typeof v === 'object' && v !== null ? (v as { t?: unknown }).t : undefined
  }
  return {
    subscribe: (channel, h) => client.subscribe(channel, (e) => kind(e) !== 'claim' && h(e)),
    publish: (channel, events) => client.publish(channel, events.filter((e) => kind(e) !== 'ctl')),
  }
}

async function pc(broker: FakeBroker, pcId: string, name: string, layout: Layout, pass = PASS, old = false) {
  const salt = newSalt()
  const key = await deriveKey(pass, salt, IT)
  const check = await makeCheck(key, pcId)
  const calls: [string, unknown[]][] = []
  const inputs: [string, string][] = []
  const relay = new RemoteRelay({
    pcId,
    pcName: name,
    version: '0.8.0',
    client: (old ? asOldPc : (c: PubSub) => c)(securePubSub(broker.client(), key, { secure: isPcChannel })),
    lobbyExtra: { salt, check },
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
    now: () => Date.now() + clockSkew,
  })
  relay.start()
  return { relay, calls, inputs, salt }
}

async function setup(passB = PASS, oldA = false) {
  const broker = new FakeBroker()
  const a = await pc(broker, 'pc-aaaa', 'PC A', {
    groups: [{ id: 'ga', name: 'G', collapsed: false }],
    sessions: [{ id: 'sa', name: 'auth', groupId: 'ga', tabs: [tab('ta')], splits: [] }],
  }, PASS, oldA)
  const b = await pc(broker, 'pc-bbbb', 'PC B', { groups: [], sessions: [{ id: 'sb', name: 'docs', groupId: null, tabs: [tab('tb')], splits: [] }] }, passB)
  const multi = new MultiPc(broker.client(), 'b-1', memoryKeyStore(), IT)
  const changed = vi.fn()
  const locked = vi.fn()
  multi.on({ changed, locked })
  multi.start()
  multi.onConnected()
  a.relay.connected()
  b.relay.connected()
  return { broker, multi, a, b, changed, locked }
}

/** 合言葉で開けて、両方の一覧が届くまで待つ */
async function ready(t: Awaited<ReturnType<typeof setup>>) {
  await until(() => t.multi.lockedPcs().length === 2)
  await t.multi.unlock(PASS)
  await until(() => t.multi.layout().sessions.length === 2)
}

describe('MultiPc（すべての PC を束ねる）', () => {
  it('鍵がないあいだは「合言葉が必要」にし、合言葉が違えば開かない', async () => {
    const t = await setup()
    await until(() => t.multi.lockedPcs().length === 2)
    expect(t.locked).toHaveBeenCalled()
    expect(t.multi.list().map((p) => [p.name, p.locked, p.online])).toEqual([
      ['PC A', true, false],
      ['PC B', true, false],
    ])
    expect(await t.multi.unlock('wrong passphrase!!')).toEqual([])
    expect(await t.multi.unlock(PASS)).toEqual(['PC A', 'PC B'])
    expect(t.multi.list().every((p) => p.online && !p.locked)).toBe(true)
  })

  it('合言葉が違う PC は、その PC だけ残る', async () => {
    const t = await setup('another long passphrase')
    await until(() => t.multi.lockedPcs().length === 2)
    expect(await t.multi.unlock(PASS)).toEqual(['PC A'])
    expect(t.multi.lockedPcs()).toEqual(['PC B'])
  })

  it('見つけた PC の一覧を、pcId を付けて 1 つにまとめる', async () => {
    const t = await setup()
    await ready(t)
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
    const t = await setup()
    await ready(t)
    await t.multi.rpcLayout(t.multi.pcOf('sb'), 'removeSession', 'sb')
    expect(t.b.calls.some(([m]) => m === 'removeSession')).toBe(true)
    expect(t.a.calls.some(([m]) => m === 'removeSession')).toBe(false)
    t.multi.input('ta', 'x')
    await until(() => t.a.inputs.length > 0)
    expect(t.a.inputs).toEqual([['ta', 'x']])
    expect(t.b.inputs).toEqual([])
  })

  it('新しく作るときは、指定した PC に作る', async () => {
    const t = await setup()
    await ready(t)
    const r = await t.multi.rpcWithLayout<{ group: { id: string }; layout: Layout }>(t.multi.targetPc('pc-bbbb'), 'createGroup', 'X')
    expect(t.b.calls.some(([m, a]) => m === 'createGroup' && a[0] === 'X')).toBe(true)
    expect(r.layout.sessions.length).toBe(2)
  })

  it('見ているタブは、それぞれの PC に分けて伝える', async () => {
    const t = await setup()
    await ready(t)
    t.multi.setWatched(['ta', 'tb'])
    await until(() => t.a.relay.watchedTabs.length === 1 && t.b.relay.watchedTabs.length === 1)
    expect(t.a.relay.watchedTabs).toEqual(['ta'])
    expect(t.b.relay.watchedTabs).toEqual(['tb'])
  })

  it('ブラウザのタブが隠れているあいだは見るのをやめ、戻ったら画面を送り直してもらう', async () => {
    const t = await setup()
    await ready(t)
    t.multi.setWatched(['ta'])
    await until(() => t.a.relay.watchedTabs.length === 1)
    t.multi.setPaused(true)
    await until(() => t.a.relay.watchedTabs.length === 0)
    // 隠れているあいだに見るタブが変わっても、送ってもらわない
    t.multi.setWatched(['ta', 'tb'])
    await wait(50)
    expect(t.b.relay.watchedTabs).toEqual([])
    t.multi.setPaused(false)
    await until(() => t.a.relay.watchedTabs.length === 1 && t.b.relay.watchedTabs.length === 1)
  })

  it('PC がいなくなったら、オフラインにしてセッションを外す', async () => {
    const t = await setup()
    await ready(t)
    await t.b.relay.stop()
    await until(() => !t.multi.list().find((p) => p.name === 'PC B')?.online)
    expect(t.multi.list().map((p) => [p.name, p.online])).toEqual([
      ['PC A', true],
      ['PC B', false],
    ])
    expect(t.multi.layout().sessions.map((s) => s.id)).toEqual(['sa'])
  })

  it('最初のブラウザが主導権を取り、後から来たブラウザはロックされる。ボタンで取り替えられる', async () => {
    const t = await setup()
    await ready(t)
    await until(() => t.a.relay.controllerId === 'b-1' && t.b.relay.controllerId === 'b-1')
    expect(t.multi.controlState()).toBe('free')

    // 2 つ目のブラウザ（同じ 2 台の PC につなぐ）
    const other = new MultiPc(t.broker.client(), 'b-2', memoryKeyStore(), IT)
    const control = vi.fn()
    other.on({ control })
    other.start()
    other.onConnected()
    await until(() => other.lockedPcs().length === 2)
    await other.unlock(PASS)
    await until(() => other.controlState() === 'other')
    // ロックされているあいだは、入力を送らない
    other.input('ta', 'x')
    await wait(50)
    expect(t.a.inputs).toEqual([])

    other.claimAll()
    await until(() => other.controlState() === 'free' && t.multi.controlState() === 'other')
    expect([t.a.relay.controllerId, t.b.relay.controllerId]).toEqual(['b-2', 'b-2'])
    other.input('ta', 'y')
    t.multi.input('ta', 'z')
    await until(() => t.a.inputs.length > 0)
    await wait(50)
    expect(t.a.inputs).toEqual([['ta', 'y']])
  })

  it('つないでいる PC のうち 1 台でも、ほかのブラウザが主導権を持っていればロックする', async () => {
    const t = await setup()
    await ready(t)
    await until(() => t.b.relay.controllerId === 'b-1')
    // PC B だけで、ほかのブラウザが主導権を取る
    t.b.relay.handleUp({ t: 'claim', c: 'b-9' })
    await until(() => t.multi.controlState() === 'other')
    expect(t.a.relay.controllerId).toBe('b-1')
    // 主導権を持っていたブラウザがいなくなって「なし」になっても、自分からは取らない（ボタンを待つ）
    clockSkew = 200_000
    t.b.relay.expireLeases()
    clockSkew = 0
    expect(t.b.relay.controllerId).toBeNull()
    await until(() => t.multi.controlState() === 'none')
    await wait(50)
    expect(t.b.relay.controllerId).toBeNull()
    t.multi.claimAll()
    await until(() => t.multi.controlState() === 'free')
    await until(() => t.b.relay.controllerId === 'b-1')
  })

  it('主導権を知らない古い PC は、ロックの理由にしない（今までどおり操作できる）', async () => {
    const t = await setup(PASS, true)
    await ready(t)
    await until(() => t.b.relay.controllerId === 'b-1')
    expect(t.a.relay.controllerId).toBeNull()
    expect(t.multi.controlState()).toBe('free')
    t.multi.input('ta', 'x')
    await until(() => t.a.inputs.length > 0)
    expect(t.a.inputs).toEqual([['ta', 'x']])
  })
})

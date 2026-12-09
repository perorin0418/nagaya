import { describe, expect, it } from 'vitest'
import { deriveKey, isEnvelope, makeCheck, newSalt, open, seal, securePubSub, verifyCheck, type PubSubLike } from '../src/shared/remote/e2e'
import { isPcChannel } from '../src/shared/remote/protocol'

/** テストでは繰り返しを減らす（本番は 60 万回） */
const IT = 1000

/** 発行したものを記録し、購読者に JSON の文字列で届ける */
function broker() {
  const subs = new Map<string, Set<(e: unknown) => void>>()
  const wire: { channel: string; event: unknown }[] = []
  const client: PubSubLike = {
    subscribe: (ch, h) => {
      if (!subs.has(ch)) subs.set(ch, new Set())
      subs.get(ch)!.add(h)
      return () => subs.get(ch)?.delete(h)
    },
    publish: async (ch, events) => {
      for (const e of events) {
        wire.push({ channel: ch, event: e })
        for (const h of subs.get(ch) ?? []) h(JSON.stringify(e))
      }
    },
  }
  return { client, wire, inject: (ch: string, e: unknown) => subs.get(ch)?.forEach((h) => h(JSON.stringify(e))) }
}

const until = async (f: () => boolean, ms = 2000): Promise<void> => {
  const t = Date.now()
  while (!f()) {
    if (Date.now() - t > ms) throw new Error('timeout')
    await new Promise((r) => setTimeout(r, 5))
  }
}

describe('暗号化（e2e）', () => {
  it('同じ合言葉とソルトなら開け、合言葉・ソルト・チャンネルが違えば開けない', async () => {
    const salt = newSalt()
    const key = await deriveKey('correct horse battery staple', salt, IT)
    const env = await seal(key, '/nagaya/pc-1/down', { t: 'out', d: '秘密' })
    expect(JSON.stringify(env)).not.toContain('秘密')
    expect(await open(await deriveKey('correct horse battery staple', salt, IT), '/nagaya/pc-1/down', env)).toEqual({ t: 'out', d: '秘密' })
    expect(await open(await deriveKey('wrong horse battery staple', salt, IT), '/nagaya/pc-1/down', env)).toBeNull()
    expect(await open(await deriveKey('correct horse battery staple', newSalt(), IT), '/nagaya/pc-1/down', env)).toBeNull()
    // 別のチャンネルへの付け替え
    expect(await open(key, '/nagaya/pc-1/up', env)).toBeNull()
  })

  it('1 文字でも書き換えられたら開けない', async () => {
    const key = await deriveKey('pass phrase long', newSalt(), IT)
    const env = await seal(key, 'c', { a: 1 })
    const d = env.d.slice(0, -2) + (env.d.endsWith('AA') ? 'AB' : 'AA')
    expect(await open(key, 'c', { ...env, d })).toBeNull()
  })

  it('確かめの値で、合言葉が合っているか分かる', async () => {
    const salt = newSalt()
    const key = await deriveKey('pass phrase long', salt, IT)
    const check = await makeCheck(key, 'pc-1')
    expect(await verifyCheck(key, 'pc-1', check)).toBe(true)
    expect(await verifyCheck(await deriveKey('other phrase long', salt, IT), 'pc-1', check)).toBe(false)
    // 別の PC の確かめの値には使えない
    expect(await verifyCheck(key, 'pc-2', check)).toBe(false)
  })

  it('PC ごとのチャンネルは暗号文だけが流れ、ロビーはそのまま流れる', async () => {
    const b = broker()
    const key = await deriveKey('pass phrase long', newSalt(), IT)
    const a = securePubSub(b.client, key, { secure: isPcChannel })
    const got: unknown[] = []
    a.subscribe('/nagaya/pc-1/down', (e) => got.push(e))
    // ロビーはそのまま（届いた JSON の文字列のまま）渡す
    a.subscribe('/nagaya/lobby', (e) => got.push(JSON.parse(String(e))))
    await a.publish('/nagaya/pc-1/down', [{ t: 'out', d: 'secret-output' }])
    await a.publish('/nagaya/lobby', [{ t: 'discover', c: 'b' }])
    await until(() => got.length === 2)
    expect(isEnvelope(b.wire[0].event)).toBe(true)
    expect(JSON.stringify(b.wire[0].event)).not.toContain('secret-output')
    expect(b.wire[1].event).toEqual({ t: 'discover', c: 'b' })
    // チャンネルをまたいだ順番は決まっていない（同じチャンネルの中の順番だけ守る）
    expect(got).toContainEqual({ t: 'out', d: 'secret-output' })
    expect(got).toContainEqual({ t: 'discover', c: 'b' })
  })

  it('鍵を持たない人が流したもの・古すぎるもの・暗号化していないものは捨てる', async () => {
    const b = broker()
    const key = await deriveKey('pass phrase long', newSalt(), IT)
    let now = 1_000_000
    const rejects: string[] = []
    const a = securePubSub(b.client, key, { secure: isPcChannel, now: () => now, onReject: (_c, r) => rejects.push(r) })
    const got: unknown[] = []
    a.subscribe('/nagaya/pc-1/up', (e) => got.push(e))
    // 鍵を持たない人（別の鍵）
    const evil = securePubSub(b.client, await deriveKey('attacker guess!!', newSalt(), IT), { secure: isPcChannel, now: () => now })
    await evil.publish('/nagaya/pc-1/up', [{ t: 'in', c: 'x', tab: 't', d: 'rm -rf /\r', s: 0 }])
    // 暗号化していない
    b.inject('/nagaya/pc-1/up', { t: 'in', c: 'x', tab: 't', d: 'ls\r', s: 0 })
    // 古すぎる（同じものの送り直し）
    const old = await seal(key, '/nagaya/pc-1/up', { m: { t: 'hello', c: 'x' }, ts: now - 10 * 60_000 })
    b.inject('/nagaya/pc-1/up', old)
    await until(() => rejects.length === 3)
    expect(got).toEqual([])
    now += 1
  })

  it('届いた順に開いて渡す（開くのが非同期でも順番を崩さない）', async () => {
    const b = broker()
    const key = await deriveKey('pass phrase long', newSalt(), IT)
    const a = securePubSub(b.client, key, { secure: isPcChannel })
    const got: number[] = []
    a.subscribe('/nagaya/pc-1/down', (e) => got.push((e as { n: number }).n))
    const big = 'x'.repeat(100_000)
    for (let n = 0; n < 20; n++) await a.publish('/nagaya/pc-1/down', [{ n, pad: n % 2 ? big : '' }])
    await until(() => got.length === 20)
    expect(got).toEqual([...Array(20).keys()])
  })
})

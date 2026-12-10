import { describe, expect, test, vi } from 'vitest'
import { LocalHub, type HubConn } from '../src/main/local/hub'
import { cleanPath, sameOrigin } from '../src/main/local/server'
import { localUrls } from '../src/main/local/access'
import { parseLocalUp } from '../src/shared/remote/local'

function conn() {
  const sent: unknown[] = []
  const c: HubConn & { sent: unknown[]; closedWith: number | null } = {
    sent,
    closedWith: null,
    send: (t) => sent.push(JSON.parse(t)),
    close(code = 1000) {
      this.closedWith = code
      this.onclose?.()
    },
    onmessage: null,
    onclose: null,
  }
  return c
}

const LOBBY = '/nagaya/lobby'
const UP = '/nagaya/pc-1/up'
const DOWN = '/nagaya/pc-1/down'

describe('LocalHub（チャンネルの受け渡し）', () => {
  test('ブラウザの発行は中継機だけに届き、中継機の発行は購読しているブラウザだけに届く', async () => {
    const hub = new LocalHub({ pcId: 'pc-1' })
    const fromBrowser = vi.fn()
    hub.subscribe(UP, fromBrowser)
    const a = conn()
    const b = conn()
    hub.attach(a)
    hub.attach(b)
    a.onmessage!(JSON.stringify({ op: 'sub', ch: DOWN }))
    a.onmessage!(JSON.stringify({ op: 'pub', ch: UP, ev: [{ x: 1 }, 'y'] }))
    expect(fromBrowser.mock.calls).toEqual([[{ x: 1 }], ['y']])
    // ほかのブラウザには流さない
    expect(b.sent).toEqual([])
    await hub.publish(DOWN, ['z'])
    expect(a.sent).toEqual([{ op: 'ev', ch: DOWN, e: 'z' }])
    expect(b.sent).toEqual([])
  })

  test('ほかの PC のチャンネルは購読も発行もできない', () => {
    const hub = new LocalHub({ pcId: 'pc-1' })
    const h = vi.fn()
    hub.subscribe('/nagaya/pc-2/up', h)
    const a = conn()
    hub.attach(a)
    a.onmessage!(JSON.stringify({ op: 'sub', ch: '/nagaya/pc-2/down' }))
    a.onmessage!(JSON.stringify({ op: 'pub', ch: '/nagaya/pc-2/up', ev: [1] }))
    a.onmessage!(JSON.stringify({ op: 'pub', ch: DOWN, ev: [1] }))
    expect(h).not.toHaveBeenCalled()
    expect(a.sent.every((m) => (m as { op: string }).op === 'err')).toBe(true)
    expect(a.sent.length).toBe(3)
  })

  test('ロビーは購読も発行もできる（PC を探す）', async () => {
    const hub = new LocalHub({ pcId: 'pc-1' })
    const h = vi.fn()
    hub.subscribe(LOBBY, h)
    const a = conn()
    hub.attach(a)
    a.onmessage!(JSON.stringify({ op: 'sub', ch: LOBBY }))
    a.onmessage!(JSON.stringify({ op: 'pub', ch: LOBBY, ev: [{ t: 'discover', c: 'b-1' }] }))
    expect(h).toHaveBeenCalledWith({ t: 'discover', c: 'b-1' })
    await hub.publish(LOBBY, [{ t: 'pc' }])
    expect(a.sent).toEqual([{ op: 'ev', ch: LOBBY, e: { t: 'pc' } }])
  })

  test('つなげる数・1 秒あたりのメッセージの数を超えたら切る', () => {
    const hub = new LocalHub({ pcId: 'pc-1', maxClients: 1, maxPerSecond: 3, now: () => 0 })
    const a = conn()
    const b = conn()
    expect(hub.attach(a)).toBe(true)
    expect(hub.attach(b)).toBe(false)
    expect(b.closedWith).toBe(1013)
    for (let i = 0; i < 4; i++) a.onmessage?.(JSON.stringify({ op: 'hb' }))
    expect(a.closedWith).toBe(1008)
    expect(hub.clientCount).toBe(0)
  })

  test('しばらく何も届かない接続を切り、生きている接続には hb を送る', () => {
    let now = 0
    const counts: number[] = []
    const hub = new LocalHub({ pcId: 'pc-1', now: () => now, onClients: (n) => counts.push(n) })
    const a = conn()
    const b = conn()
    hub.attach(a)
    hub.attach(b)
    now = 40_000
    b.onmessage!(JSON.stringify({ op: 'hb' }))
    now = 50_000
    hub.beat()
    expect(a.closedWith).toBe(1001)
    expect(b.sent).toEqual([{ op: 'hb' }])
    expect(counts).toEqual([1, 2, 1])
  })
})

describe('ローカル接続の小物', () => {
  test('parseLocalUp は形の違うもの・多すぎる発行を捨てる', () => {
    expect(parseLocalUp('{"op":"sub","ch":"/a"}')).toEqual({ op: 'sub', ch: '/a' })
    expect(parseLocalUp('{"op":"pub","ch":"/a","ev":[]}')).toBeNull()
    expect(parseLocalUp(JSON.stringify({ op: 'pub', ch: '/a', ev: Array(11).fill(1) }))).toBeNull()
    expect(parseLocalUp('[1]')).toBeNull()
    expect(parseLocalUp('not json')).toBeNull()
  })

  test('cleanPath は外に出るパスを拒み、/ を index.html にする', () => {
    expect(cleanPath('/')).toBe('/index.html')
    expect(cleanPath('/assets/a.js?v=1')).toBe('/assets/a.js')
    expect(cleanPath('/a/./b//c')).toBe('/a/b/c')
    expect(cleanPath('/../etc/passwd')).toBeNull()
    expect(cleanPath('/%2e%2e/x')).toBeNull()
    expect(cleanPath('/a%5cb')).toBeNull()
    expect(cleanPath('/%zz')).toBeNull()
  })

  test('sameOrigin は同じ場所の https だけを通す（Origin のないものは通す）', () => {
    expect(sameOrigin('https://192.168.1.2:47470', '192.168.1.2:47470')).toBe(true)
    expect(sameOrigin('https://evil.example', '192.168.1.2:47470')).toBe(false)
    expect(sameOrigin('http://192.168.1.2:47470', '192.168.1.2:47470')).toBe(false)
    expect(sameOrigin(undefined, '192.168.1.2:47470')).toBe(true)
  })

  test('localUrls は LAN の IPv4 と localhost', () => {
    expect(localUrls(47470, ['127.0.0.1', '::1', '192.168.1.2', 'fd00::1', '10.0.0.3'])).toEqual([
      'https://192.168.1.2:47470/',
      'https://10.0.0.3:47470/',
      'https://localhost:47470/',
    ])
  })
})

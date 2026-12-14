/**
 * ローカル接続を通しで確かめる: 中継機（LocalAccess。https・WebSocket・LocalHub・RemoteRelay）に、
 * ブラウザ側の LocalClient（Node の WebSocket）で TLS の上からつなぎ、暗号化したまま PC を見つけて一覧を受け取り、キーを打つ。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { get } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest'
import { LocalAccess } from '../src/main/local/access'
import { mapWebFiles } from '../src/main/local/server'
import type { RelayHost } from '../src/main/remote/relay'
import type { WebSocketCtor } from '../src/shared/remote/appsync'
import { deriveKey, makeCheck, newSalt, securePubSub, verifyCheck, type Envelope } from '../src/shared/remote/e2e'
import { asDownMessage, asLobbyMessage, downChannel, isPcChannel, LOBBY_CHANNEL, parseEvent, upChannel } from '../src/shared/remote/protocol'
import type { Layout } from '../src/shared/types'
import { LocalClient } from '../src/web/local'

const PC = 'pc-local1'
const tab = { id: 't1', name: '', host: '', command: '', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' }
const layout: Layout = { groups: [{ id: 'g1', name: 'G', collapsed: false }], sessions: [{ id: 's1', name: 'S', groupId: 'g1', tabs: [tab], splits: [] }] }

function until<T>(f: () => T | undefined, ms = 5000): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const t = setInterval(() => {
      const v = f()
      if (v !== undefined) {
        clearInterval(t)
        resolve(v)
      } else if (Date.now() - start > ms) {
        clearInterval(t)
        reject(new Error('待ちきれませんでした'))
      }
    }, 20)
  })
}

function fetchText(
  port: number,
  path: string,
  ca: string,
): Promise<{ status: number; body: string; type: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    get({ host: '127.0.0.1', port, path, ca, servername: 'localhost' }, (res) => {
      let body = ''
      res.on('data', (d: Buffer) => (body += d.toString('utf8')))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, type: String(res.headers['content-type'] ?? ''), headers: res.headers }))
    }).on('error', reject)
  })
}

describe('ローカル接続（通し）', () => {
  let dir = ''
  let access: LocalAccess
  let key: CryptoKey
  let cert = ''
  const host = {
    layout: () => layout,
    tabStatus: (id: string) => ({ tab: id, state: 'idle', conn: 'running' }),
    snapshot: (_id: string, cb: (s: { data: string; cols: number; rows: number }) => void) => cb({ data: 'hello', cols: 80, rows: 24 }),
    input: vi.fn(),
    resize: vi.fn(),
    rpc: async (m: string) => ({ m }),
  } satisfies RelayHost
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nagaya-local-'))
    const salt = newSalt()
    key = await deriveKey('correct horse battery staple', salt, 1000)
    const check: Envelope = await makeCheck(key, PC)
    access = new LocalAccess({
      dataDir: dir,
      port: 0,
      files: mapWebFiles(new Map([['/index.html', Buffer.from('<!doctype html><title>nagaya</title>')]])),
      pcId: PC,
      pcName: 'テスト PC',
      version: '9.9.9',
      host,
      key,
      salt,
      check,
    })
    await access.start()
    const { readFileSync } = await import('node:fs')
    cert = readFileSync(join(dir, 'local-tls', 'cert.pem'), 'utf8')
    // Node の WebSocket に自己署名の証明書を受け入れさせる（ブラウザで警告を承認するのに当たる）
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0'
  })

  afterAll(() => {
    access?.stop()
    if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls
    rmSync(dir, { recursive: true, force: true })
  })

  test('画面と config.json を配り、外のパスは配らない', async () => {
    const port = access.port
    const index = await fetchText(port, '/', cert)
    expect(index.status).toBe(200)
    expect(index.type).toContain('text/html')
    expect(index.body).toContain('nagaya')
    // 音声入力の認識の部品（マルチスレッドの WebAssembly）のため、クロスオリジン分離する
    expect(index.headers['cross-origin-opener-policy']).toBe('same-origin')
    expect(index.headers['cross-origin-embedder-policy']).toBe('require-corp')
    const cfg = await fetchText(port, '/config.json', cert)
    expect(JSON.parse(cfg.body)).toEqual({ local: true })
    expect((await fetchText(port, '/nothing.js', cert)).status).toBe(404)
    expect((await fetchText(port, '/../local-tls/key.pem', cert)).status).toBe(400)
  })

  test('PC を見つけ、合言葉で開き、一覧と画面を受け取り、キーを打てる', async () => {
    const states: string[] = []
    const client = new LocalClient({
      url: `wss://127.0.0.1:${access.port}/ws`,
      WebSocket: globalThis.WebSocket as unknown as WebSocketCtor,
      onState: (s) => states.push(s),
    })
    const lobby: unknown[] = []
    client.subscribe(LOBBY_CHANNEL, (e) => lobby.push(asLobbyMessage(parseEvent(e))))
    client.start()
    try {
      await until(() => (states.includes('connected') ? true : undefined))
      await client.publish(LOBBY_CHANNEL, [{ t: 'discover', c: 'b-1' }])
      const pc = await until(() => lobby.find((m) => (m as { t?: string })?.t === 'pc') as { pcId: string; name: string; check: Envelope } | undefined)
      expect(pc.pcId).toBe(PC)
      expect(pc.name).toBe('テスト PC')
      expect(await verifyCheck(key, PC, pc.check)).toBe(true)

      const secure = securePubSub(client, key, { secure: isPcChannel })
      const down: unknown[] = []
      secure.subscribe(downChannel(PC), (e) => down.push(asDownMessage(parseEvent(e))))
      // 購読が届いてから送る
      await new Promise((r) => setTimeout(r, 50))
      await secure.publish(upChannel(PC), [{ t: 'hello', c: 'b-1' }])
      const got = await until(() => down.find((m) => (m as { t?: string })?.t === 'layout') as { layout: Layout } | undefined)
      expect(got.layout.sessions[0].name).toBe('S')

      await secure.publish(upChannel(PC), [{ t: 'watch', c: 'b-1', tabs: ['t1'] }])
      const snap = await until(() => down.find((m) => (m as { t?: string })?.t === 'snap') as { d: string } | undefined)
      expect(snap.d).toBe('hello')
      expect(access.watchedTabs).toEqual(['t1'])

      await secure.publish(upChannel(PC), [{ t: 'in', c: 'b-1', s: 0, tab: 't1', d: 'ls\r' }])
      await until(() => (host.input.mock.calls.length > 0 ? true : undefined))
      expect(host.input).toHaveBeenCalledWith('t1', 'ls\r')
      expect(access.clients).toBe(1)
    } finally {
      client.close()
    }
  })

  test('鍵の違う人が送ったキー入力は捨てる', async () => {
    host.input.mockClear()
    const client = new LocalClient({ url: `wss://127.0.0.1:${access.port}/ws`, WebSocket: globalThis.WebSocket as unknown as WebSocketCtor })
    let connected = false
    const c2 = new LocalClient({
      url: `wss://127.0.0.1:${access.port}/ws`,
      WebSocket: globalThis.WebSocket as unknown as WebSocketCtor,
      onState: (s) => (connected = connected || s === 'connected'),
    })
    c2.start()
    try {
      await until(() => (connected ? true : undefined))
      const wrong = await deriveKey('wrong passphrase!!', newSalt(), 1000)
      const secure = securePubSub(c2, wrong, { secure: isPcChannel })
      await secure.publish(upChannel(PC), [{ t: 'in', c: 'b-2', s: 0, tab: 't1', d: 'rm -rf /\r' }])
      await new Promise((r) => setTimeout(r, 200))
      expect(host.input).not.toHaveBeenCalled()
    } finally {
      c2.close()
      client.close()
    }
  })
})

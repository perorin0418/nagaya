import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test, vi } from 'vitest'
import { mapWebFiles } from '../src/main/local/server'
import { RemoteService } from '../src/main/remote/service'

/** 空いているポート */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer()
    s.listen(0, () => {
      const p = (s.address() as { port: number }).port
      s.close(() => resolve(p))
    })
  })
}

function until(f: () => boolean, ms = 5000): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const t = setInterval(() => {
      if (f()) {
        clearInterval(t)
        resolve()
      } else if (Date.now() - start > ms) {
        clearInterval(t)
        reject(new Error('待ちきれませんでした'))
      }
    }, 20)
  })
}

describe('RemoteService のローカル接続', () => {
  let dir = ''
  let svc: RemoteService | null = null
  afterEach(() => {
    svc?.shutdown()
    svc = null
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  function make(webFiles = true) {
    dir = mkdtempSync(join(tmpdir(), 'nagaya-svc-'))
    svc = new RemoteService({
      file: join(dir, 'remote.json'),
      version: '9.9.9',
      fetch: vi.fn(),
      secrets: { available: () => false, encrypt: (v) => v, decrypt: (v) => v },
      onStatus: () => undefined,
      host: { layout: () => ({ groups: [], sessions: [] }), tabStatus: (tab) => ({ tab, state: 'idle', conn: 'running' }), snapshot: () => undefined, input: () => undefined, resize: () => undefined, rpc: async () => null },
      webFiles: () => (webFiles ? mapWebFiles(new Map([['/index.html', Buffer.from('x')]])) : null),
      log: () => undefined,
    })
    return svc
  }

  test('合言葉がなければ開けない。ログインしていなくても、合言葉があれば開ける', async () => {
    const s = make()
    s.init()
    await expect(s.setLocal({ enabled: true })).rejects.toThrow('合言葉')
    s.setPassphrase('correct horse battery staple')
    const port = await freePort()
    const st = await s.setLocal({ enabled: true, port })
    expect(st.loggedIn).toBe(false)
    expect(st.local).toMatchObject({ enabled: true, port, running: true, clients: 0, detail: '' })
    expect(st.local.urls.at(-1)).toBe(`https://localhost:${port}/`)
    expect(st.local.fingerprint).toMatch(/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/)
    // 設定は覚えている
    expect(JSON.parse(readFileSync(join(dir, 'remote.json'), 'utf8'))).toMatchObject({ localEnabled: true, localPort: port })
  })

  test('合言葉を変えると、同じポートで開き直せる（前の待ち受けがポートを放すのを待つ）', async () => {
    const s = make()
    s.init()
    s.setPassphrase('correct horse battery staple')
    const port = await freePort()
    await s.setLocal({ enabled: true, port })
    const before = s.status().local.fingerprint
    s.setPassphrase('another long passphrase')
    await until(() => s.status().local.running || s.status().local.detail !== '')
    expect(s.status().local).toMatchObject({ running: true, port, detail: '' })
    // 証明書は同じものを使い続ける
    expect(s.status().local.fingerprint).toBe(before)
  })

  test('ポートが使われていれば、理由を返す（設定は残す）。閉じれば止まる', async () => {
    const s = make()
    s.init()
    s.setPassphrase('correct horse battery staple')
    const blocker = createServer()
    await new Promise<void>((r) => blocker.listen(0, r))
    const port = (blocker.address() as { port: number }).port
    try {
      await expect(s.setLocal({ enabled: true, port })).rejects.toThrow(`ポート ${port} はほかのプログラムが使っています`)
      expect(s.status().local).toMatchObject({ enabled: true, running: false })
    } finally {
      blocker.close()
    }
    const off = await s.setLocal({ enabled: false })
    expect(off.local).toMatchObject({ enabled: false, running: false, urls: [], detail: '' })
    await expect(s.setLocal({ enabled: true, port: 80 })).rejects.toThrow('1024〜65535')
  })

  test('画面（dist-web）がなければ開けない', async () => {
    const s = make(false)
    s.init()
    s.setPassphrase('correct horse battery staple')
    await expect(s.setLocal({ enabled: true, port: await freePort() })).rejects.toThrow('dist-web')
  })

  test('動かし始める前（設定を変えるだけのコマンド）は、開かずに設定だけ残す', async () => {
    const s = make()
    s.setPassphrase('correct horse battery staple')
    s.configureLocal({ enabled: true, port: 50000 })
    expect(s.status().local).toMatchObject({ enabled: true, port: 50000, running: false })
  })
})

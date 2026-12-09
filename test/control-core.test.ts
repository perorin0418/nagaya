import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCore, type Core } from '../src/main/core'
import { SessionStore } from '../src/main/store'
import { CtlClient } from '../src/cli/ctl-client'
import type { ControlEvent } from '../src/main/control/protocol'

// 本物の PTY を使うので、Windows では動かさない（シェルが違う）
const describeUnix = process.platform === 'win32' ? describe.skip : describe

describeUnix('中継機の本体と操作の窓口（本物の PTY）', () => {
  const cores: Core[] = []
  afterEach(() => {
    for (const c of cores.splice(0)) c.shutdown()
  })

  async function start(prepare?: (dir: string) => void) {
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-core-'))
    prepare?.(dir)
    const core = createCore({
      dataDir: dir,
      bundledRules: join(__dirname, '..', 'rules'),
      version: '9.9.9',
      fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
      secrets: { available: () => false, encrypt: (v) => v, decrypt: (v) => v },
      updateStatus: async () => ({ current: '9.9.9', latest: null, blocker: null, progress: null }),
      updateAndRestart: async () => ({ version: '9.9.9' }),
    })
    cores.push(core)
    core.start()
    // 窓口が開くのを待つ
    const client = await vi.waitFor(() => CtlClient.connect(dir), { timeout: 3000, interval: 50 })
    return { dir, core, client }
  }

  it('作ったセッションの端末に文字を送り、画面を読める', async () => {
    const { client } = await start()
    const r = await client.call<{ session: { tabs: { id: string }[] } }>('createSession', { name: 'echo', tab: { command: 'cat' } })
    const tab = r.session.tabs[0].id
    await vi.waitFor(async () => expect((await client.call<{ conn: string }>('state', { tab })).conn).toBe('running'))
    await client.call('send', { tab: 'echo', text: 'hello-nagaya', enter: true })
    await vi.waitFor(
      async () => {
        const s = await client.call<{ lines: string[] }>('screen', { tab: 'echo' })
        expect(s.lines.filter((l) => l.includes('hello-nagaya')).length).toBeGreaterThanOrEqual(2) // 打った文字と、cat が返した文字
      },
      { timeout: 3000 },
    )
    client.close()
  })

  it('--rm: プロセスが終わったらセッションごと消え、watch に理由が届く', async () => {
    const { client, core } = await start()
    const events: ControlEvent[] = []
    await client.watch((e) => events.push(e))
    await client.call('createSession', { name: 'once', tab: { command: 'sleep 0.3; exit 3' }, removeOnExit: true })
    await vi.waitFor(() => expect(core.store.layout().sessions).toHaveLength(0), { timeout: 5000 })
    await vi.waitFor(() =>
      expect(events).toContainEqual(expect.objectContaining({ type: 'session-removed', name: 'once', reason: 'exit' })),
    )
    expect(events).toContainEqual(expect.objectContaining({ type: 'conn', conn: 'exited', exitCode: 3 }))
    client.close()
  })

  it('wait で、プロセスが終わるのを待てる', async () => {
    const { client } = await start()
    await client.call('createSession', { name: 'job', tab: { command: 'sleep 0.3; exit 0' } })
    await expect(client.call('wait', { tab: 'job', states: ['exited'], timeoutSec: 5 })).resolves.toMatchObject({ reached: 'exited', exitCode: 0 })
    client.close()
  })

  it('期限を過ぎたセッションは、起動したときに消す', async () => {
    const { core, client } = await start((dir) => {
      const store = new SessionStore(join(dir, 'sessions.json'))
      const tab = { name: '', host: '', command: 'cat', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' }
      store.create({ name: 'old', groupId: null, tab, expiresAt: Date.now() - 1000 })
      store.create({ name: 'keep', groupId: null, tab, expiresAt: Date.now() + 3_600_000 })
    })
    expect(core.store.layout().sessions.map((s) => s.name)).toEqual(['keep'])
    client.close()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostApi, type HostApiDeps } from '../src/main/host/api'
import { SessionStore } from '../src/main/store'

function setup() {
  const updateAndRestart = vi.fn(async () => ({ version: '0.9.0' }))
  const deps = {
    store: {},
    rules: {},
    terminals: {},
    forgetTab: vi.fn(),
    info: () => ({ platform: 'win32', defaultShell: 'powershell.exe', version: '0.8.0' }),
    setKeepScreen: vi.fn(),
    updateStatus: async () => ({ current: '0.8.0', latest: null, blocker: '最新の版です', progress: null }),
    updateAndRestart,
  } as unknown as HostApiDeps
  return { api: new HostApi(deps), updateAndRestart }
}

describe('HostApi（ブラウザから呼べる機能）', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('更新の状態と、更新して再起動を呼べる', async () => {
    const t = setup()
    await expect(t.api.call('updateStatus', [])).resolves.toMatchObject({ blocker: '最新の版です' })
    await expect(t.api.call('updateAndRestart', [])).resolves.toEqual({ version: '0.9.0' })
    expect(t.updateAndRestart).toHaveBeenCalledTimes(1)
  })

  it('大家の受付セッションの状態を聞き、作るように頼める', async () => {
    const createOyaDesk = vi.fn(async () => ({ created: true, session: 's1', tab: 't1' }))
    const api = new HostApi({ oyaDeskStatus: () => ({ available: true, exists: false }), createOyaDesk } as unknown as HostApiDeps)
    await expect(api.call('oyaDeskStatus', [])).resolves.toEqual({ available: true, exists: false })
    await expect(api.call('createOyaDesk', [])).resolves.toEqual({ created: true, session: 's1', tab: 't1' })
    expect(createOyaDesk).toHaveBeenCalledTimes(1)
  })

  it('大家の受付の設定を読み、変えられる（文字列でない値は渡さない）', async () => {
    const desk = { profile: 'claude', command: 'claude', agent: 'claude' }
    const set = vi.fn(async (d: typeof desk) => ({ desk: d, restarted: true }))
    const api = new HostApi({ oyaDesk: { get: () => ({ desk, error: null }), set } } as unknown as HostApiDeps)
    await expect(api.call('getOyaDesk', [])).resolves.toEqual({ desk, error: null })
    const next = { profile: 'codex', command: 'codex', agent: 'codex' }
    await expect(api.call('setOyaDesk', [{ ...next, extra: 'x' }])).resolves.toEqual({ desk: next, restarted: true })
    expect(set).toHaveBeenCalledWith(next)
    await expect(api.call('setOyaDesk', [{ profile: 'a', command: 1, agent: 'b' }])).rejects.toThrow('起動するもの が文字列ではありません')
    await expect(api.call('setOyaDesk', [null])).rejects.toThrow('受付の設定 の形が違います')
    expect(set).toHaveBeenCalledTimes(1)
  })

  it('知らない機能はエラーにする（Object の持ち物も呼ばせない）', async () => {
    const t = setup()
    await expect(t.api.call('nope', [])).rejects.toThrow('知らない機能です: nope')
    await expect(t.api.call('toString', [])).rejects.toThrow('知らない機能です')
  })
})


describe('HostApi と本物のセッションの保存', () => {
  const isLayout = (v: unknown) => !!v && Array.isArray((v as { groups?: unknown }).groups) && Array.isArray((v as { sessions?: unknown }).sessions)

  it('セッション一覧を返す機能は、どれも一覧を返す（ブラウザはそれで画面を描き直す）', async () => {
    const store = new SessionStore(join(mkdtempSync(join(tmpdir(), 'nagaya-api-')), 'sessions.json'))
    const forgetTab = vi.fn()
    const api = new HostApi({
      store,
      rules: { get: () => ({ dir: '', errors: [], ruleSets: [] }), reload: () => ({ dir: '', errors: [], ruleSets: [] }) },
      terminals: { restart: vi.fn(), explain: () => null },
      forgetTab,
      info: () => ({ platform: 'linux', defaultShell: '/bin/bash', version: '0.8.0' }),
      setKeepScreen: vi.fn(),
      updateStatus: vi.fn(),
      updateAndRestart: vi.fn(),
    } as unknown as HostApiDeps)
    const tab = { name: '', host: 'h', command: '', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' }
    const g = (await api.call('createGroup', ['G'])) as { group: { id: string }; layout: unknown }
    expect(isLayout(g.layout)).toBe(true)
    const c = (await api.call('createSession', [{ name: 'a', groupId: null, tab }])) as { session: { id: string; tabs: { id: string }[] }; layout: unknown }
    expect(isLayout(c.layout)).toBe(true)
    const sid = c.session.id
    const t1 = c.session.tabs[0].id
    const added = (await api.call('addTab', [sid, tab, null])) as { tab: { id: string }; layout: unknown }
    expect(isLayout(added.layout)).toBe(true)
    const split = (await api.call('splitTab', [sid, tab, t1, 'row'])) as { tab: { id: string }; layout: unknown }
    expect(isLayout(split.layout)).toBe(true)
    for (const [m, a] of [
      ['updateSession', [sid, { name: 'b', groupId: g.group.id }]],
      ['moveSession', [sid, null, null]],
      ['updateTab', [{ ...tab, id: t1, name: 'x' }]],
      ['unsplitTab', [split.tab.id]],
      ['setSplits', [sid, []]],
      ['removeTab', [added.tab.id]],
      ['renameGroup', [g.group.id, 'H']],
      ['setGroupCollapsed', [g.group.id, true]],
      ['moveGroup', [g.group.id, null]],
      ['removeGroup', [g.group.id]],
      ['removeSession', [sid]],
    ] as [string, unknown[]][]) {
      expect(isLayout(await api.call(m, a)), m).toBe(true)
    }
    expect(store.layout().sessions).toEqual([])
    expect(forgetTab).toHaveBeenCalled()
  })
})

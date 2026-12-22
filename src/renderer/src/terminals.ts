/**
 * タブごとの xterm.js を React の外で持つ（id はタブの id）。ブラウザ版。
 * 端末の中身は PC の nagaya（中継機）から届く画面と出力を出すだけで、打った文字は PC に送る。
 * プロセス・状態の判定・自動再接続は PC が受け持つ（状態は PC から届く）。
 *
 * 画面と出力が届くのは、見ているタブ（App が reportSelected で知らせる。ダッシュボードなら全部）だけ。
 * 見ていないタブの端末は古いままで、見始めたときに PC から画面が届いて描き直す。
 */
import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import type { TerminalMenuAction } from '@shared/api'
import { compileRuleSet, type DetectResult } from '@shared/detect'
import { remapKey } from '@shared/keyRemap'
import { keyStrokeOf, type KeyStroke } from '@shared/voice'
import { DEFAULT_FONT, fontFamilyCss } from '@shared/font'
import type { StreamAction, TabStatus } from '@shared/remote/protocol'
import type { AgentState, FontSetting, RulesPayload, TabConfig } from '@shared/types'
import { getKeyRemap } from './keyRemapSetting'
import { showMenu } from './menu'
import { releaseTextTarget } from './textTarget'
import { TicketLinkProvider, type TicketHandler } from './ticketLinks'
import { onThemeChange, termTheme } from './termTheme'
import { ensureWebFont, onWebFontLoaded } from './webfonts'

const isMac = navigator.platform.toLowerCase().includes('mac')
/** 判定の詳細を出しているあいだ、PC に聞き直す間隔 */
const EXPLAIN_INTERVAL_MS = 1000

/** PC の nagaya とのやり取り（web/link.ts の PcLink） */
export interface TerminalLink {
  setWatched(tabs: string[]): void
  input(tab: string, data: string): void
  requestSize(tab: string, cols: number, rows: number): void
  forgetSize(tab: string): void
  restart(tab: string): Promise<void>
  explain(tab: string): Promise<DetectResult | null>
  statusOf(tab: string): TabStatus | undefined
  clipboardWrite(text: string): void
  clipboardRead(): Promise<string>
}

/** 端末の中のプロセスの状態 */
export type ConnStatus = 'running' | 'exited' | 'reconnecting'

export interface ConnEvent {
  id: string
  status: ConnStatus
  /** 再接続の何回目か（reconnecting のとき） */
  attempt?: number
  /** 再接続するまでの秒数（reconnecting のとき） */
  delaySec?: number
}

interface Entry {
  id: string
  cfg: TabConfig
  term: Terminal
  fit: FitAddon
  el: HTMLDivElement
  observer: ResizeObserver
  /** 表示が変わるたびに増える数（ダッシュボードが、変わったカードだけ描き直すため） */
  rev: number
  /** いつもの置き場（タブの TerminalSlot） */
  home: HTMLElement
  /** ダッシュボードに貸し出しているか（そのあいだは home に戻さない） */
  borrowed: boolean
  /** PC から届いた画面を書き終えたか（書き終えるまでは、大きさを変えず、求めもしない） */
  synced: boolean
  /** 届いた画面の数（後から次の画面が届いたかを見分ける） */
  snapGen: number
  /** PC の端末の大きさに合わせて出しているか（ほかのブラウザが大きさを変えたとき）。触ると、この画面の大きさを求め直す */
  foreignSize: boolean
}

/** 端末の右クリックメニューで選ばれた、分割の操作（App が処理する） */
export interface PaneMenuEvent {
  id: string
  action: Extract<NonNullable<TerminalMenuAction>, { type: 'split' | 'unsplit' }>
}

export interface PopoutEvent {
  id: string
  popped: boolean
  focused: boolean
}

export interface StateEvent {
  id: string
  state: AgentState
}

type Listener<T> = (v: T) => void

/** 選択範囲を解説して読み上げる処理（tab は選択のある端末のタブ） */
export type SpeakHandler = (tab: string, text: string) => void

/** 端末が自分で返す答え（カーソルの位置・端末の種類など）。PC の端末が答えるので、ブラウザからは送らない */
const TERMINAL_REPLY = /^(\x1b\[\??[\d;]*[Rcn]|\x1b\[>[\d;]*c|\x1b\[\?[\d;]*u|\x1bP[\s\S]*\x1b\\|\x1b\][\s\S]*(\x07|\x1b\\)|\x1b\[[\d;]*t)$/

/** リンクをブラウザの新しいタブで開く */
function openLink(uri: string): void {
  window.open(uri, '_blank', 'noopener')
}

class TerminalManager {
  private entries = new Map<string, Entry>()
  private link: TerminalLink | null = null
  /** 端末の引換券をクリックしたときの処理（宅配ボックスが使えないときは null） */
  private ticketHandler: TicketHandler | null = null
  /** 選択範囲の読み上げ（使えないときは null） */
  private speakHandler: SpeakHandler | null = null
  private states = new Map<string, AgentState>()
  private conns = new Map<string, ConnEvent>()
  private ruleErrors: string[] = []
  private agentNames: string[] = []
  private stateListeners = new Set<Listener<StateEvent>>()
  private connListeners = new Set<Listener<ConnEvent>>()
  private paneMenuListeners = new Set<Listener<PaneMenuEvent>>()
  private font: FontSetting = { ...DEFAULT_FONT }
  /** 最後にキーボードの入力先になったタブ（スマホのキーの列の送り先） */
  private lastFocused: string | null = null

  constructor() {
    onThemeChange(() => {
      for (const e of this.entries.values()) e.term.options.theme = termTheme()
    })
    // Web フォントを読み終えたら、文字の幅を測り直す
    onWebFontLoaded(() => this.remeasureSoon())
    // Google Fonts のフォントは文字の範囲ごとに分かれていて、初めて使う文字の分は後から読み込まれる
    // （罫線の「│」は JetBrains Mono の分になく、BIZ UDGothic の分を後から読む）。xterm.js（DOM 描画）は
    // 文字ごとの幅を一度測ると覚えておき、その幅で字間を詰めるので、読み込む前に測った幅が残ると、
    // その文字より右がずれる。フォントのファイルを読み終えるたびに測り直す
    document.fonts?.addEventListener('loadingdone', () => this.remeasureSoon())
    // 隠れているあいだ（最小化・後ろのタブ）に測った幅が残らないよう、見えるようになったら測り直す
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') this.remeasureSoon()
    })
  }

  private remeasurePending = false

  /** 文字の幅を測り直す（続けて呼ばれても、次の描画の前に 1 回だけ行う） */
  private remeasureSoon(): void {
    if (this.remeasurePending) return
    this.remeasurePending = true
    requestAnimationFrame(() => {
      this.remeasurePending = false
      this.remeasure()
    })
  }

  /**
   * 文字の大きさと、文字ごとの幅の覚えを測り直して描き直す。
   * 同じ値を入れ直しても測り直さないので、フォントの指定をいったん変えて戻す
   */
  private remeasure(): void {
    const css = fontFamilyCss(this.font.family)
    for (const e of this.entries.values()) {
      e.term.options.fontFamily = `${css}, monospace`
      e.term.options.fontFamily = css
      this.fitEntry(e)
    }
  }

  /** PC とのやり取りを使い始める（App を出す前に呼ぶ） */
  connect(link: TerminalLink): void {
    this.link = link
  }

  /** 端末の引換券をクリックしたときの処理を決める（null ならリンクにしない） */
  setTicketHandler(handler: TicketHandler | null): void {
    this.ticketHandler = handler
  }

  setSpeakHandler(handler: SpeakHandler | null): void {
    this.speakHandler = handler
  }

  /**
   * 選択している文字を読み上げに回す（Ctrl+Shift+E）。最後に入力先になった端末の選択を優先し、
   * なければ選択のある端末を探す。選択が無ければ false
   */
  speakSelection(): boolean {
    if (!this.speakHandler) return false
    const last = this.lastFocused ? this.entries.get(this.lastFocused) : undefined
    const e = last?.term.hasSelection() ? last : [...this.entries.values()].find((x) => x.term.hasSelection())
    const text = e?.term.getSelection() ?? ''
    if (!e || text.trim() === '') return false
    this.speakHandler(e.id, text)
    return true
  }

  // ---- PC から ----

  /** タブの状態・プロセスの状態が届いた */
  applyStatus(s: TabStatus): void {
    const prevState = this.states.get(s.tab)
    const state = s.conn === 'running' ? s.state : 'unknown'
    if (prevState !== state) {
      this.states.set(s.tab, state)
      this.stateListeners.forEach((l) => l({ id: s.tab, state }))
    }
    const ev: ConnEvent = { id: s.tab, status: s.conn, attempt: s.attempt, delaySec: s.delaySec }
    const prev = this.conns.get(s.tab)
    if (!prev || prev.status !== ev.status || prev.attempt !== ev.attempt) {
      this.conns.set(s.tab, ev)
      this.connListeners.forEach((l) => l(ev))
    }
  }

  /** 画面・出力・大きさの変化が届いた */
  applyStream(tab: string, actions: StreamAction[]): void {
    const e = this.entries.get(tab)
    if (!e) return
    for (const a of actions) {
      if (a.type === 'reset') {
        // 画面を書き終えるまで、大きさを変えない（書いている途中で変えると、PC の端末と違う桁で書かれ、
        // 行が折り返されて色や文字がずれる。PC の端末の大きさは変わらないので、アプリも描き直さない）
        e.synced = false
        const snapGen = ++e.snapGen
        this.inOrder(e, () => {
          e.synced = false
          e.term.reset()
          if (e.term.cols !== a.cols || e.term.rows !== a.rows) e.term.resize(a.cols, a.rows)
        })
        e.term.write(a.data, () => {
          // あとから次の画面が届いていれば、そちらを書き終えたときに合わせる
          if (snapGen !== e.snapGen) return
          e.synced = true
          e.rev++
          // この画面の大きさにしてもらう
          this.link?.forgetSize(tab)
          this.fitEntry(e)
        })
      } else if (a.type === 'write') {
        e.term.write(a.data, () => e.rev++)
      } else if (a.type === 'resize') {
        // 前に届いた出力を書き終えてから変える（出力は PC の端末の大きさに合わせて作られている）
        this.inOrder(e, () => {
          if (e.term.cols === a.cols && e.term.rows === a.rows) return
          e.term.resize(a.cols, a.rows)
          // ほかのブラウザが大きさを変えた（こちらで触ったら、この画面の大きさを求め直す）
          const want = this.proposed(e)
          e.foreignSize = !!want && (want.cols !== a.cols || want.rows !== a.rows)
          if (e.foreignSize) this.link?.forgetSize(tab)
        })
      }
    }
  }

  /** それまでに渡した出力を書き終えてから fn を実行する（write は非同期なので、届いた順を守るため） */
  private inOrder(e: Entry, fn: () => void): void {
    e.term.write('', fn)
  }

  // ---- フォント ----

  setFont(font: FontSetting): void {
    if (font.family === this.font.family && font.size === this.font.size) return
    this.font = { ...font }
    ensureWebFont(font.family)
    for (const e of this.entries.values()) {
      e.term.options.fontFamily = fontFamilyCss(font.family)
      e.term.options.fontSize = font.size
      this.fitEntry(e)
    }
  }

  // ---- ルール（判定は PC が行う。ここではルールの名前とエラーだけ持つ） ----

  setRules(p: RulesPayload): void {
    const errors = [...p.errors]
    const names: string[] = []
    for (const raw of p.ruleSets) {
      try {
        compileRuleSet(raw, raw.agent)
        names.push(raw.agent)
      } catch (e) {
        errors.push((e as Error).message)
      }
    }
    this.ruleErrors = errors
    this.agentNames = names
  }

  get errors(): string[] {
    return this.ruleErrors
  }

  get agents(): string[] {
    return this.agentNames
  }

  // ---- 見ているタブ ----

  /** 画面に出ているタブ（ダッシュボードならすべて）。PC にはこれらの画面と出力だけを送ってもらう */
  setVisible(ids: string[]): void {
    this.link?.setWatched(ids)
    for (const id of ids) {
      const e = this.entries.get(id)
      if (e) this.fitEntry(e)
    }
  }

  // ---- 端末 ----

  /** 端末を作って container に置く（作成済みなら置き直すだけ） */
  attach(cfg: TabConfig, container: HTMLElement): void {
    const id = cfg.id
    const found = this.entries.get(id)
    if (found) {
      found.home = container
      if (!found.borrowed && found.el.parentElement !== container) container.appendChild(found.el)
      return
    }
    const el = document.createElement('div')
    el.className = 'term-inner'
    container.appendChild(el)
    const term = new Terminal({
      fontFamily: fontFamilyCss(this.font.family),
      fontSize: this.font.size,
      lineHeight: 1.15,
      cursorBlink: true,
      scrollback: 5000,
      allowProposedApi: true,
      theme: termTheme(),
      macOptionIsMeta: true,
      linkHandler: { activate: (_e, uri) => openLink(uri) },
    })
    const fit = new FitAddon()
    term.loadAddon(fit)
    term.loadAddon(new Unicode11Addon())
    term.loadAddon(new WebLinksAddon((_e, uri) => openLink(uri)))
    term.registerLinkProvider(new TicketLinkProvider(term, () => this.ticketHandler))
    term.unicode.activeVersion = '11' // 日本語・絵文字の幅を Claude Code の想定に合わせる
    term.open(el)
    term.write('\x1b[2m画面を受け取っています…\x1b[0m')

    const entry: Entry = {
      id,
      cfg,
      term,
      fit,
      el,
      observer: new ResizeObserver(() => this.fitEntry(entry)),
      rev: 0,
      home: container,
      borrowed: false,
      synced: false,
      snapGen: 0,
      foreignSize: false,
    }
    this.entries.set(id, entry)
    entry.observer.observe(el)

    term.onData((data) => {
      // 端末が自分で返す答えは送らない（PC の端末が答える）
      if (TERMINAL_REPLY.test(data)) return
      this.reclaimSize(entry)
      this.link?.input(id, data)
    })
    term.onBinary((data) => this.link?.input(id, data))
    term.attachCustomKeyEventHandler((ev) => this.handleKey(entry, ev))
    // 選択しただけでコピーする
    const copySelection = (): void => {
      if (term.hasSelection()) this.link?.clipboardWrite(term.getSelection())
    }
    el.addEventListener('mousedown', (ev) => {
      if (ev.button !== 0) return
      window.addEventListener('mouseup', copySelection, { once: true })
    })
    el.addEventListener('dblclick', copySelection)
    el.addEventListener('contextmenu', (ev) => {
      // 右クリック: メニュー（コピー・貼り付け・分割）を出す
      ev.preventDefault()
      void this.contextMenu(entry)
    })
    term.textarea?.addEventListener('focus', () => {
      this.lastFocused = id
      // 音声入力の送り先を、チャットの入力欄から端末に戻す
      releaseTextTarget()
      this.reclaimSize(entry)
    })

    // 状態がすでに届いていれば出す
    const st = this.link?.statusOf(id)
    if (st) this.applyStatus(st)
    this.fitEntry(entry)
  }

  private handleKey(e: Entry, ev: KeyboardEvent): boolean {
    if (ev.type !== 'keydown') return true
    const key = ev.key.toLowerCase()
    const mod = isMac ? ev.metaKey : ev.ctrlKey
    if (mod && !ev.altKey) {
      // Ctrl+C: 選択があればコピー、なければそのまま ^C を送る
      if (key === 'c' && (e.term.hasSelection() || ev.shiftKey)) {
        if (e.term.hasSelection()) {
          this.link?.clipboardWrite(e.term.getSelection())
          e.term.clearSelection()
        }
        ev.preventDefault()
        return false
      }
      // Ctrl+V はブラウザの貼り付け（paste イベント）に任せる（xterm.js がブラケットペーストで送る）
      if (key === 'v') return false
    }
    // キーの置き換え（≡ の「キーの置き換え…」で登録したもの）
    const remapped = this.remap(e.id, keyStrokeOf(ev), ev.isComposing || ev.keyCode === 229)
    if (remapped !== null) {
      ev.preventDefault()
      this.reclaimSize(e)
      this.link?.input(e.id, remapped)
      return false
    }
    // Shift+Enter: Claude Code の入力欄で改行する（ESC + CR を送る）
    if (key === 'enter' && ev.shiftKey && !ev.ctrlKey && !ev.altKey) {
      ev.preventDefault()
      this.link?.input(e.id, '\x1b\r')
      return false
    }
    return true
  }

  /** キーの置き換え（@shared/keyRemap）で送る文字。置き換えないなら null */
  private remap(id: string, key: KeyStroke, composing = false): string | null {
    const e = this.entries.get(id)
    if (!e) return null
    return remapKey(getKeyRemap(), {
      key,
      composing,
      agent: e.cfg.agent,
      state: this.candidate(id),
      appCursor: e.term.modes.applicationCursorKeysMode,
    })
  }

  /** 最後にキーボードの入力先になったタブで、そのキーを押したときの置き換え（音声入力の送るキー）。置き換えないなら null */
  remapForFocused(key: KeyStroke): string | null {
    return this.lastFocused ? this.remap(this.lastFocused, key) : null
  }

  private async contextMenu(e: Entry): Promise<void> {
    const selection = e.term.hasSelection() ? e.term.getSelection() : ''
    const action = await showMenu<NonNullable<TerminalMenuAction>>([
      { label: 'コピー', enabled: selection !== '', value: { type: 'copy' } },
      { label: '貼り付け', value: { type: 'paste' } },
      ...(this.speakHandler
        ? [{ label: '選択範囲を解説して読み上げる', enabled: selection.trim() !== '', value: { type: 'speak' } as const, hint: 'Ctrl+Shift+E' }]
        : []),
      { separator: true },
      { label: '右に分割…', value: { type: 'split', dir: 'row' } },
      { label: '下に分割…', value: { type: 'split', dir: 'column' } },
      { label: '分割から外す（別のタブにする）', value: { type: 'unsplit' } },
    ])
    if (!action) return
    if (action.type === 'copy') {
      if (selection) this.link?.clipboardWrite(selection)
      e.term.clearSelection()
      e.term.focus()
    } else if (action.type === 'paste') {
      await this.paste(e)
      e.term.focus()
    } else if (action.type === 'speak') {
      if (selection) this.speakHandler?.(e.id, selection)
    } else {
      this.paneMenuListeners.forEach((l) => l({ id: e.id, action }))
    }
  }

  /** 端末の右クリックメニューで分割の操作が選ばれたとき */
  onPaneMenu(l: Listener<PaneMenuEvent>): () => void {
    this.paneMenuListeners.add(l)
    return () => this.paneMenuListeners.delete(l)
  }

  private async paste(e: Entry): Promise<void> {
    const text = await (this.link?.clipboardRead() ?? Promise.resolve('')).catch(() => '')
    if (text) e.term.paste(text) // ブラケットペーストに対応した形で送られる
  }

  /** 置き場に入る桁数・行数 */
  private proposed(e: Entry): { cols: number; rows: number } | null {
    if (e.el.clientWidth === 0 || e.el.clientHeight === 0) return null
    const d = e.fit.proposeDimensions()
    if (!d || !Number.isFinite(d.cols) || !Number.isFinite(d.rows)) return null
    return { cols: Math.max(20, d.cols), rows: Math.max(5, d.rows) }
  }

  /** 置き場の大きさに合わせ、見ているタブなら PC の端末もその大きさにしてもらう */
  private fitEntry(e: Entry): void {
    // 画面を書いている途中では変えない（書き終えたときに、もう一度呼ぶ）
    if (!e.synced) return
    const want = this.proposed(e)
    if (!want || e.foreignSize) return
    if (e.term.cols !== want.cols || e.term.rows !== want.rows) e.term.resize(want.cols, want.rows)
    this.link?.requestSize(e.id, want.cols, want.rows)
  }

  /** すべての端末を、この画面の大きさに戻してもらう（このブラウザが主導権を取ったとき） */
  refitAll(): void {
    for (const e of this.entries.values()) {
      e.foreignSize = false
      this.link?.forgetSize(e.id)
      this.fitEntry(e)
    }
  }

  /** ほかのブラウザに合わせた大きさを、この画面の大きさに戻してもらう（このブラウザで触ったとき） */
  private reclaimSize(e: Entry): void {
    if (!e.foreignSize) return
    e.foreignSize = false
    this.fitEntry(e)
  }

  async restart(id: string): Promise<void> {
    const e = this.entries.get(id)
    if (e) {
      e.term.reset()
      e.rev++
    }
    await this.link?.restart(id)
  }

  /** タブの設定が変わったとき（ブラウザ版では PC が受け持つので、持っておくだけ） */
  updateConfig(cfg: TabConfig): void {
    const e = this.entries.get(cfg.id)
    if (e) e.cfg = cfg
  }

  focus(id: string): void {
    const e = this.entries.get(id)
    if (!e) return
    this.fitEntry(e)
    e.term.focus()
    this.lastFocused = id
    releaseTextTarget()
  }

  dispose(id: string): void {
    const e = this.entries.get(id)
    if (!e) return
    e.observer.disconnect()
    e.term.dispose()
    e.el.remove()
    this.entries.delete(id)
    this.states.delete(id)
    this.conns.delete(id)
  }

  isRunning(id: string): boolean {
    return (this.conns.get(id)?.status ?? 'exited') === 'running'
  }

  // ---- 画面と判定 ----

  /** 今の画面（スクロールバックを除いた、いちばん下の rows 行）をテキストで返す */
  screenLines(id: string): string[] {
    const e = this.entries.get(id)
    if (!e) return []
    const buf = e.term.buffer.active
    const out: string[] = []
    for (let i = 0; i < e.term.rows; i++) out.push(buf.getLine(buf.baseY + i)?.translateToString(true) ?? '')
    return out
  }

  onState(l: Listener<StateEvent>): () => void {
    this.stateListeners.add(l)
    return () => this.stateListeners.delete(l)
  }

  onConn(l: Listener<ConnEvent>): () => void {
    this.connListeners.add(l)
    return () => this.connListeners.delete(l)
  }

  /** 判定の詳細を受け取る（PC に定期的に聞く。戻り値で止める） */
  explain(id: string | null, l: Listener<{ id: string; result: DetectResult | null }>): () => void {
    if (!id) return () => undefined
    let stopped = false
    const ask = (): void => {
      void this.link
        ?.explain(id)
        .then((result) => {
          if (!stopped) l({ id, result })
        })
        .catch(() => undefined)
    }
    ask()
    const timer = window.setInterval(ask, EXPLAIN_INTERVAL_MS)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }

  // ---- ダッシュボード ----

  /** 今の画面の行（ダッシュボードが選択肢を読み取るため） */
  liveLines(id: string): string[] {
    return this.screenLines(id)
  }

  /** 表示が変わるたびに増える数（端末がなければ -1） */
  revision(id: string): number {
    return this.entries.get(id)?.rev ?? -1
  }

  /** 端末で打ったのと同じ扱いで送る（Enter で起動し直す・再接続なども PC で効く） */
  input(id: string, data: string): void {
    this.link?.input(id, data)
  }

  /** 最後にキーボードの入力先になったタブに送る（スマホのキーの列） */
  inputToFocused(data: string): void {
    if (this.lastFocused && this.entries.has(this.lastFocused)) this.input(this.lastFocused, data)
  }

  /**
   * 最後にキーボードの入力先になったタブに、貼り付けとして送る（音声入力の確定した文）。
   * 端末がブラケットペーストを受け付けていれば、その形で送る。送り先が無ければ false
   */
  pasteToFocused(text: string): boolean {
    const e = this.lastFocused ? this.entries.get(this.lastFocused) : undefined
    if (!e || !text) return false
    e.term.paste(text)
    return true
  }

  /** 矢印キーなどの形（端末のモードに合わせる） */
  cursorKey(name: 'up' | 'down' | 'left' | 'right'): string {
    const e = this.lastFocused ? this.entries.get(this.lastFocused) : undefined
    const app = e?.term.modes.applicationCursorKeysMode ?? false
    const c = { up: 'A', down: 'B', right: 'C', left: 'D' }[name]
    return app ? `\x1bO${c}` : `\x1b[${c}`
  }

  /** 端末をダッシュボードのカードに貸し出す（container に移して、そこで直接操作できるようにする） */
  borrow(id: string, container: HTMLElement): boolean {
    const e = this.entries.get(id)
    if (!e) return false
    e.borrowed = true
    if (e.el.parentElement !== container) container.appendChild(e.el)
    this.fitEntry(e)
    return true
  }

  /** 貸し出した端末を、いつもの置き場に戻す */
  giveBack(id: string): void {
    const e = this.entries.get(id)
    if (!e?.borrowed) return
    e.borrowed = false
    if (e.el.parentElement !== e.home) e.home.appendChild(e.el)
    this.fitEntry(e)
  }

  isReconnecting(id: string): boolean {
    return this.conns.get(id)?.status === 'reconnecting'
  }

  candidate(id: string): AgentState {
    return this.states.get(id) ?? 'unknown'
  }

  // ---- 別ウィンドウ（ブラウザ版にはない） ----

  onPopout(_l: Listener<PopoutEvent>): () => void {
    return () => undefined
  }

  isPopped(_id: string): boolean {
    return false
  }

  isPopoutFocused(_id: string): boolean {
    return false
  }
}

export const terminals = new TerminalManager()

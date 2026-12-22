/**
 * 音声入力（ブラウザ版だけ）。マイクの音声を、このブラウザの中（CPU）で認識し、確定した文を
 * 最後に操作した端末へ貼り付ける。音声はどこにも送らない。
 * 最後に操作したのが大家のチャットの入力欄なら、端末の代わりにそこへ入れる（renderer/src/textTarget.ts）。
 *
 * - 認識の部品は Moonshine Voice（public/moonshine/<版>/。出どころはそこの README.md）。
 *   認識は部品の Web Worker（SttWorkerHost）の中で動き、画面は固まらない
 * - モデル（「軽い」= Tiny 約 31 MB・「正確」= Small 約 117 MB）は初回に https://download.moonshine.ai から取り、
 *   ブラウザの Cache Storage に覚える（2 回目からはそこから読む）
 * - 部品はマルチスレッド版なので、ページがクロスオリジン分離（COOP/COEP のヘッダー）されている必要がある
 * - 登録した言葉（キーターム）を出やすくする。一覧はサイトに保存し、どのブラウザでも同じものを使う（KeytermStore。AWS のサイトでは S3）。
 *   保存していなければ・ローカル接続では、はじめの一覧（@shared/voice の DEFAULT_VOICE_KEYTERMS）を使う
 * - 「話す」を押してから最初に貼り付ける文の頭に、誤認識があり得ることを知らせる印（VOICE_PREFIX）を付ける
 * - 開発用に、RTF（処理時間 ÷ 音声の長さ）と、原稿を読んだときの CER（文字誤り率）を出す
 * - プッシュ・トゥ・トーク: 決めたキーを押しているあいだだけ聞く。離したら、貼り付けた文があれば、決めたキー（Enter・Ctrl+S など）を順に端末に送る
 * - 設定（貼り付け・プッシュ・トゥ・トーク・送るキー・登録した言葉・開発用）は、欄の「設定」から開く窓にまとめる
 */
import {
  characterErrorRate,
  decodeVoiceSettings,
  DEFAULT_VOICE_KEYTERMS,
  DEFAULT_VOICE_SETTINGS,
  encodeVoiceSettings,
  isModifierCode,
  isSendableKey,
  keyStrokeBytes,
  keyStrokeLabel,
  keyStrokeOf,
  matchesKeyDown,
  MAX_SEND_DELAY_MS,
  MAX_SEND_KEYS,
  MAX_VOICE_KEYTERMS,
  normalizeVoiceSettings,
  pttKeyProblem,
  parseKeytermText,
  RtfMeter,
  SAMPLE_SCRIPT,
  voiceModel,
  VOICE_MODELS,
  voiceOptions,
  VOICE_PREFIX,
  type KeyStroke,
  type VoiceModel,
  type VoiceSettings,
} from '@shared/voice'
import type { KeytermStore } from '@shared/voiceStore'
import { activeTextTarget, VOICE_TARGET_ATTR } from '../renderer/src/textTarget'
import { terminals } from '../renderer/src/terminals'
import { h } from './dom'

/** 認識の部品の置き場（版ごとに分ける。public/moonshine/<版>/README.md） */
const MOONSHINE_DIR = 'moonshine/0.1.6/'
const MODEL_KEY = 'nagaya.voice.model'
/** 設定（VoiceSettings の JSON） */
const SETTINGS_KEY = 'nagaya.voice.settings'
/** 前の版で覚えた「貼り付ける」のチェック（設定が無ければ引き継ぐ） */
const LEGACY_SEND_KEY = 'nagaya.voice.send'
const COLLAPSED_KEY = 'nagaya.voice.collapsed'


// ---- 認識の部品（stt-worker-host.js）のうち、使うところの形 ----

interface Line {
  readonly id: string
  readonly text: string
  readonly isComplete: boolean
}
interface LineListener {
  onLineStarted?(e: { line: Line }): void
  onLineUpdated?(e: { line: Line }): void
  onLineTextChanged?(e: { line: Line }): void
  onLineCompleted?(e: { line: Line }): void
  onError?(e: { error: Error }): void
}
interface SttWorkerHost {
  onProgress?: (transcriberId: string, loaded: number, total: number | undefined, file: string) => void
  onPass?: (streamId: string, ms: number) => void
  loadTranscriber(config: {
    transcriberId: string
    modelArch: number
    options?: Record<string, string>
    source: { kind: 'catalog'; language: string }
  }): Promise<void>
  createStream(transcriberId: string, streamId: string): Promise<void>
  setListener(streamId: string, listener: LineListener): void
  start(streamId: string): Promise<void>
  addAudio(streamId: string, audio: Float32Array, sampleRate: number): void
  stop(streamId: string): Promise<void>
  closeStream(streamId: string): Promise<void>
  close(): void
}
interface SttModule {
  SttWorkerHost: new () => SttWorkerHost
}

function loadSttModule(): Promise<SttModule> {
  // バンドルに入れず、置いたファイルをそのまま読む（中で自分の隣の moonshine.wasm・Worker を探すため）
  const url = new URL(`${MOONSHINE_DIR}stt-worker-host.js`, document.baseURI).href
  return import(/* @vite-ignore */ url) as Promise<SttModule>
}

function readPref(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // 覚えられなくても使える
  }
}

function mb(bytes: number): string {
  return (bytes / 1024 / 1024).toFixed(1)
}

function errorText(e: unknown): string {
  const name = (e as { name?: unknown } | null)?.name
  if (name === 'NotAllowedError') return 'マイクを使うことが許可されませんでした。ブラウザのアドレスバーの設定で、このサイトのマイクを許可してください。'
  if (name === 'NotFoundError') return 'マイクが見つかりません。'
  if (name === 'NotReadableError') return 'マイクを開けません（ほかのアプリが使っている可能性があります）。'
  return `うまくいきませんでした: ${(e as Error)?.message ?? String(e)}`
}

/** マイクを開いて、約 0.1 秒ずつの音声（1 チャンネル）を onChunk に渡す */
class Microphone {
  private stream: MediaStream | null = null
  private ctx: AudioContext | null = null

  async open(onChunk: (pcm: Float32Array, sampleRate: number) => void): Promise<void> {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    try {
      const ctx = new AudioContext()
      this.ctx = ctx
      await ctx.audioWorklet.addModule(new URL('./voiceCapture.worklet.js', import.meta.url))
      const source = ctx.createMediaStreamSource(this.stream)
      const node = new AudioWorkletNode(ctx, 'nagaya-voice-capture')
      node.port.onmessage = (e: MessageEvent<Float32Array>) => onChunk(e.data, ctx.sampleRate)
      // 出力先につながっていないと動かさないブラウザがあるので、音量 0 でつなぐ
      const mute = ctx.createGain()
      mute.gain.value = 0
      source.connect(node).connect(mute).connect(ctx.destination)
      if (ctx.state === 'suspended') await ctx.resume()
    } catch (e) {
      this.close()
      throw e
    }
  }

  close(): void {
    for (const t of this.stream?.getTracks() ?? []) t.stop()
    this.stream = null
    void this.ctx?.close().catch(() => undefined)
    this.ctx = null
  }
}

/** キーを受け取っている途中なら、やめる関数（受け取っているあいだは、プッシュ・トゥ・トークを効かせない） */
let cancelRecording: (() => void) | null = null

/**
 * 次に押したキーを 1 つ受け取る（端末やページには届けない）。allowModifier なら、修飾キーだけを押して離したものも受け取る。
 * Esc（修飾キーなし）でやめると null
 */
export function recordKey(allowModifier: boolean): Promise<KeyStroke | null> {
  cancelRecording?.()
  return new Promise((resolve) => {
    let pendingMod: KeyStroke | null = null
    const swallowUp = (code: string): void => {
      // 受け取ったキーを離したときに、ボタンを押したことにならないようにする（Space・Enter でボタンが押されるため）
      const up = (e: KeyboardEvent): void => {
        if (e.code !== code) return
        e.preventDefault()
        e.stopPropagation()
        window.removeEventListener('keyup', up, true)
      }
      window.addEventListener('keyup', up, true)
    }
    const done = (v: KeyStroke | null): void => {
      window.removeEventListener('keydown', down, true)
      window.removeEventListener('keyup', up, true)
      cancelRecording = null
      resolve(v)
    }
    const down = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (e.repeat) return
      if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
        swallowUp(e.code)
        return done(null)
      }
      if (isModifierCode(e.code)) {
        pendingMod = allowModifier ? keyStrokeOf(e) : null
        return
      }
      swallowUp(e.code)
      done(keyStrokeOf(e))
    }
    const up = (e: KeyboardEvent): void => {
      e.preventDefault()
      e.stopPropagation()
      if (pendingMod && e.code === pendingMod.code) done(pendingMod)
    }
    window.addEventListener('keydown', down, true)
    window.addEventListener('keyup', up, true)
    cancelRecording = () => done(null)
  })
}

/** 文字を打つ欄か（端末の入力に使う xterm の隠れた欄と、音声入力の送り先の欄は除く）。そこでは、プッシュ・トゥ・トークのキーを横取りしない */
function isTextField(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false
  if (t.classList.contains('xterm-helper-textarea') || t.hasAttribute(VOICE_TARGET_ATTR)) return false
  return t.isContentEditable || t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement
}

/** nagaya のショートカット（api.ts。Ctrl+Shift + E・O・K・D・S・R・矢印）と重なるなら、その理由（両方が動いてしまうため） */
export function shortcutProblem(k: KeyStroke): string | null {
  if (!k.ctrl || !k.shift || k.alt || k.meta || !/^(Key[EOKDSR]|Arrow(Up|Down|Left|Right))$/.test(k.code)) return null
  return `${keyStrokeLabel(k)} は nagaya のショートカットに使っています。ほかのキーを選んでください。`
}

const wait = (ms: number): Promise<void> => new Promise((res) => setTimeout(res, ms))

type Phase = 'idle' | 'loading' | 'listening' | 'stopping'

/** 音声入力の欄。サイドバーの下の方に置く。1 つだけ作り、サイドバーが描き直されても同じものを付け直す（読み込んだモデルを捨てないため） */
class VoicePanel {
  private readonly el: HTMLElement
  private readonly modelSelect: HTMLSelectElement
  private readonly toggleBtn: HTMLButtonElement
  private readonly progress: HTMLProgressElement
  private readonly status: HTMLElement
  private readonly partialEl: HTMLElement
  private readonly errorEl: HTMLElement
  private readonly pttHint: HTMLElement
  private readonly settingsBtn: HTMLButtonElement
  /** 設定の窓の「開発用」にある、話す・止めるボタン（窓を開いているあいだは、欄のボタンを押せないため） */
  private readonly devToggle: HTMLButtonElement
  /** 設定の窓に入れる「登録した言葉」「開発用」（作り直さず、窓を開くたびに入れる） */
  private readonly termsBox: HTMLElement
  private readonly devBox: HTMLElement
  private readonly rtfEl: HTMLElement
  private readonly cerEl: HTMLElement
  private readonly termsArea: HTMLTextAreaElement
  private readonly termsStatus: HTMLElement
  private readonly termsSave: HTMLButtonElement
  private readonly termsReload: HTMLButtonElement
  private readonly headBtn: HTMLButtonElement
  private readonly headState: HTMLElement
  private readonly body: HTMLElement

  private phase: Phase = 'idle'
  private settings: VoiceSettings = decodeVoiceSettings(readPref(SETTINGS_KEY), readPref(LEGACY_SEND_KEY))
  /** 開いている設定の窓（閉じる関数） */
  private closeSettings: (() => void) | null = null
  /** プッシュ・トゥ・トークのキーを押している */
  private pttHeld = false
  /** 今の聞き取りを、プッシュ・トゥ・トークで始めた（離したら止めて、送るキーを押す） */
  private pttSession = false
  /** 今の聞き取りで、端末に貼り付けた文の数（無ければ、離しても送るキーを押さない） */
  private pastedCount = 0
  private host: SttWorkerHost | null = null
  /** host に読み込んであるモデル */
  private loaded: VoiceModel | null = null
  private streamId: string | null = null
  private streamNo = 0
  private readonly mic = new Microphone()
  private readonly rtf = new RtfMeter()
  /** 話している途中の行（id ごと） */
  private readonly partial = new Map<string, string>()
  private readonly completed = new Set<string>()
  /** CER を測るために、測り始めてから確定した文をためる */
  private measured: string[] | null = null
  /** 次に貼り付ける文の頭に VOICE_PREFIX を付けるか（「話す」を押すたびに付け直す） */
  private prefixPending = false
  private rtfTimer = 0
  /** 使う言葉の一覧（保存されたもの。読むまでは、はじめの一覧） */
  private terms: string[] = [...DEFAULT_VOICE_KEYTERMS]
  /** host に読み込んだときの言葉の一覧（変わっていたら、次に話すときに読み込み直す） */
  private loadedTerms = ''
  /** 保存した一覧を読んでいる途中（話す前に待つ） */
  private termsLoading: Promise<void> | null = null

  constructor(private readonly store: KeytermStore | undefined) {
    this.modelSelect = h('select', { class: 'voice-model', 'aria-label': 'モデル' })
    const current = voiceModel(readPref(MODEL_KEY))
    for (const m of VOICE_MODELS) {
      const o = h('option', { value: m.id }, m.label)
      o.selected = m.id === current.id
      this.modelSelect.append(o)
    }
    this.modelSelect.addEventListener('change', () => {
      writePref(MODEL_KEY, this.modelSelect.value)
      void this.switchModel()
    })
    this.toggleBtn = h('button', { type: 'button', class: 'primary voice-toggle' }, '話す')
    keepTerminalFocus(this.toggleBtn)
    this.toggleBtn.addEventListener('click', () => void (this.phase === 'listening' ? this.stop() : this.start()))

    this.progress = h('progress', { class: 'voice-progress', max: '100' })
    this.progress.hidden = true
    this.status = h('div', { class: 'voice-status' })
    this.partialEl = h('div', { class: 'voice-partial', 'aria-live': 'polite' })
    this.errorEl = h('div', { class: 'error', role: 'alert' })

    this.pttHint = h('div', { class: 'voice-status voice-ptt-hint' })
    this.settingsBtn = h('button', { type: 'button', class: 'voice-settings-btn', title: '音声入力の設定', 'aria-label': '音声入力の設定' }, '設定')
    keepTerminalFocus(this.settingsBtn)
    this.settingsBtn.addEventListener('click', () => this.openSettings())
    this.devToggle = h('button', { type: 'button', class: 'primary voice-toggle' }, '話す')
    this.devToggle.addEventListener('click', () => void (this.phase === 'listening' ? this.stop() : this.start()))

    this.rtfEl = h('div', { class: 'voice-dev-line' })
    this.cerEl = h('div', { class: 'voice-dev-line' })
    const cerBtn = h('button', { type: 'button' }, '測り始める')
    keepTerminalFocus(cerBtn)
    cerBtn.addEventListener('click', () => {
      this.measured = []
      this.showCer()
    })

    this.termsArea = h('textarea', {
      class: 'voice-terms',
      rows: '8',
      spellcheck: 'false',
      'aria-label': '登録した言葉（1 行に 1 語）',
    })
    this.termsArea.value = this.terms.join('\n')
    this.termsStatus = h('div', { class: 'voice-dev-note' })
    this.termsSave = h('button', { type: 'button' }, '保存')
    this.termsReload = h('button', { type: 'button' }, '読み込み直す')
    keepTerminalFocus(this.termsSave)
    keepTerminalFocus(this.termsReload)
    this.termsSave.addEventListener('click', () => void this.saveTerms())
    this.termsReload.addEventListener('click', () => void this.loadTerms(true))
    if (!store) {
      this.termsArea.readOnly = true
      this.termsSave.hidden = true
      this.termsReload.hidden = true
      this.termsStatus.textContent = 'この画面（ローカル接続など）では一覧を保存できません。はじめの一覧を使います。'
    }

    // 見出しを押すと開閉する（閉じても、話している途中なら聞き続ける）。開閉はブラウザごとに覚える
    const chev = h('span', { class: 'voice-chev' })
    chev.innerHTML =
      '<svg class="chev open" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>'
    this.headState = h('span', { class: 'voice-head-state' })
    this.headBtn = h(
      'button',
      { type: 'button', class: 'voice-head-btn', 'aria-expanded': 'true', title: 'クリックで開閉' },
      chev,
      h('h2', {}, '音声入力'),
      this.headState,
    )
    keepTerminalFocus(this.headBtn)
    this.headBtn.addEventListener('click', () => this.setCollapsed(!this.el.classList.contains('collapsed')))
    this.body = h('div', { class: 'voice-body' })

    this.el = h(
      'section',
      { class: 'voice-panel', 'aria-label': '音声入力' },
      h('header', { class: 'voice-head' }, this.headBtn),
      this.body,
    )
    // 欄はサイドバーの下端に付き、中身が増えると上に伸びる。出たり消えたりするもの（話している途中の文・進み具合・
    // 知らせ）を操作の上に置き、モデルの選択と「話す」「設定」は、いつも欄のいちばん下（同じ位置）にする
    this.body.append(
      this.pttHint,
      this.progress,
      this.status,
      this.partialEl,
      this.errorEl,
      h('div', { class: 'voice-row' }, this.modelSelect),
      h('div', { class: 'voice-row' }, this.toggleBtn, this.settingsBtn),
    )
    this.termsBox = h(
      'div',
      { class: 'voice-section' },
      h(
        'div',
        { class: 'voice-dev-note' },
        `出やすくしたい言葉を、出てほしい書き方で 1 行に 1 語ずつ書く（${MAX_VOICE_KEYTERMS} 語まで）。多すぎると、ほかの言葉の精度が落ちる。どのブラウザでも同じ一覧を使う。`,
      ),
      this.termsArea,
      h('div', { class: 'voice-dev-row' }, this.termsSave, this.termsReload),
      this.termsStatus,
    )
    this.devBox = h(
      'details',
      { class: 'voice-dev' },
      h('summary', {}, '開発用（RTF・CER）'),
      this.rtfEl,
      h('div', { class: 'voice-dev-note' }, '「測り始める」を押してから「話す」を押し、下の原稿を読み上げる。確定した文と原稿を比べた CER を出す（空白・句読点は数えない）。'),
      h('div', { class: 'voice-dev-row' }, cerBtn, this.devToggle),
      this.cerEl,
      h('pre', { class: 'voice-script' }, SAMPLE_SCRIPT),
    )

    // プッシュ・トゥ・トーク。端末より先に受け取り、そのキーは端末に届けない
    window.addEventListener('keydown', (e) => this.onPttKey(e), true)
    window.addEventListener('keyup', (e) => this.onPttKey(e), true)
    // 押したままほかの窓に移ると keyup が届かないので、離したことにする
    window.addEventListener('blur', () => this.releasePtt())

    this.setCollapsed(readPref(COLLAPSED_KEY) === '1', false)
    this.render()
  }

  /** 設定を変えて、ブラウザに覚える */
  private updateSettings(patch: Partial<VoiceSettings>): void {
    this.settings = normalizeVoiceSettings({ ...this.settings, ...patch })
    writePref(SETTINGS_KEY, encodeVoiceSettings(this.settings))
    this.render()
  }

  // ---- プッシュ・トゥ・トーク ----

  private onPttKey(e: KeyboardEvent): void {
    const ptt = this.settings.pttKey
    if (!ptt || cancelRecording || !this.el.isConnected) return
    if (e.type === 'keydown') {
      if (this.pttHeld) {
        // 押しっぱなしのあいだの繰り返しも、端末に届けない
        if (e.code === ptt.code) {
          e.preventDefault()
          e.stopPropagation()
        }
        return
      }
      if (e.repeat || isTextField(e.target) || !matchesKeyDown(ptt, keyStrokeOf(e))) return
      e.preventDefault()
      e.stopPropagation()
      this.pressPtt()
    } else if (e.type === 'keyup' && this.pttHeld && e.code === ptt.code) {
      e.preventDefault()
      e.stopPropagation()
      this.releasePtt()
    }
  }

  private pressPtt(): void {
    this.pttHeld = true
    // 「話す」で聞いている途中・準備中なら、そのまま（離しても止めない）
    if (this.phase !== 'idle') return
    this.pttSession = true
    void this.start()
  }

  private releasePtt(): void {
    if (!this.pttHeld) return
    this.pttHeld = false
    if (!this.pttSession) return
    if (this.phase === 'listening') void this.finishPtt()
    // 準備中なら、start() が聞き始めたところで止める
    else if (this.phase !== 'loading') this.pttSession = false
  }

  /** 離したとき: 話しかけの文も確定させて止め、貼り付けた文があれば、送るキーを順に押す */
  private async finishPtt(): Promise<void> {
    this.pttSession = false
    await this.stop()
    const s = this.settings
    if (!s.paste || !s.autoSend || this.pastedCount === 0 || s.sendKeys.length === 0) return
    // 大家のチャットに入れていたなら、キーの代わりに、チャットの送るを押す
    const target = activeTextTarget()
    if (target) {
      await wait(s.sendDelayMs)
      if (this.phase === 'idle') target.submit()
      return
    }
    // 矢印キーは、端末のモードで形が変わる
    const appCursor = terminals.cursorKey('up') === '\x1bOA'
    for (const k of s.sendKeys) {
      // 貼り付けのすぐ後のキーを、貼り付けの一部と見るアプリがあるので、少し待つ
      await wait(s.sendDelayMs)
      // 待つあいだに、また押して聞き始めていたら、送るのをやめる（次の文の前に Enter を押さない）
      if (this.phase !== 'idle') return
      // キーの置き換えに当てはまれば、端末で押したときと同じに置き換える
      const bytes = terminals.remapForFocused(k) ?? keyStrokeBytes(k, appCursor)
      if (bytes) terminals.inputToFocused(bytes)
    }
  }

  // ---- 設定の窓 ----

  private openSettings(): void {
    if (this.closeSettings) return
    const back = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const overlay = h('div', { class: 'overlay' })
    const dialog = h('div', { class: 'dialog voice-settings', role: 'dialog', 'aria-modal': 'true', 'aria-label': '音声入力の設定' })
    overlay.append(dialog)
    const finish = (): void => {
      cancelRecording?.()
      overlay.remove()
      this.closeSettings = null
      this.render()
      // 端末に入力していたなら、端末に戻す
      back?.focus()
    }
    this.closeSettings = finish
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) finish()
    })
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') finish()
    })

    const paste = h('input', { type: 'checkbox' })
    paste.addEventListener('change', () => {
      this.updateSettings({ paste: paste.checked })
      fill()
    })

    const pttKey = h('span', { class: 'voice-key' })
    const pttRecord = h('button', { type: 'button' }, 'キーを登録')
    const pttClear = h('button', { type: 'button' }, '使わない')
    const pttNote = h('div', { class: 'hint voice-key-note' })
    pttRecord.addEventListener('click', () => {
      void (async () => {
        pttRecord.textContent = 'キーを押してください（Esc でやめる）'
        pttNote.textContent = ''
        const k = await recordKey(true)
        if (k) {
          const problem = pttKeyProblem(k) ?? shortcutProblem(k)
          if (problem) pttNote.textContent = problem
          else this.updateSettings({ pttKey: k })
        }
        fill()
      })()
    })
    pttClear.addEventListener('click', () => {
      this.updateSettings({ pttKey: null })
      fill()
    })

    const autoSend = h('input', { type: 'checkbox' })
    autoSend.addEventListener('change', () => {
      this.updateSettings({ autoSend: autoSend.checked })
      fill()
    })
    const keyList = h('div', { class: 'voice-keys' })
    const addKey = h('button', { type: 'button' }, '＋ キーを追加')
    const keyNote = h('div', { class: 'hint voice-key-note' })
    addKey.addEventListener('click', () => {
      void (async () => {
        addKey.textContent = 'キーを押してください（Esc でやめる）'
        keyNote.textContent = ''
        const k = await recordKey(false)
        if (k) {
          if (isSendableKey(k)) this.updateSettings({ sendKeys: [...this.settings.sendKeys, k] })
          else keyNote.textContent = `${keyStrokeLabel(k)} は端末に送れません。`
        }
        fill()
      })()
    })
    const delay = h('input', { type: 'number', min: '0', max: String(MAX_SEND_DELAY_MS), step: '50', class: 'voice-delay' })
    delay.addEventListener('change', () => {
      this.updateSettings({ sendDelayMs: delay.value === '' ? DEFAULT_VOICE_SETTINGS.sendDelayMs : Number(delay.value) })
      fill()
    })

    const reset = h('button', { type: 'button', class: 'reset' }, '既定に戻す')
    reset.title = '貼り付け・プッシュ・トゥ・トーク・送るキーを既定に戻す（登録した言葉はそのまま）'
    reset.addEventListener('click', () => {
      cancelRecording?.()
      this.updateSettings(DEFAULT_VOICE_SETTINGS)
      pttNote.textContent = ''
      keyNote.textContent = ''
      fill()
    })
    const close = h('button', { type: 'button', class: 'primary' }, '閉じる')
    close.addEventListener('click', finish)

    const fill = (): void => {
      const s = this.settings
      paste.checked = s.paste
      pttKey.textContent = s.pttKey ? keyStrokeLabel(s.pttKey) : '使わない'
      pttKey.classList.toggle('none', !s.pttKey)
      pttRecord.textContent = s.pttKey ? 'キーを変える' : 'キーを登録'
      pttClear.disabled = !s.pttKey
      autoSend.checked = s.autoSend
      autoSend.disabled = !s.paste
      keyList.replaceChildren(
        ...s.sendKeys.map((k, i) => {
          const remove = h('button', { type: 'button', class: 'voice-key-remove', 'aria-label': `${keyStrokeLabel(k)} を外す`, title: '外す' }, '×')
          remove.addEventListener('click', () => {
            this.updateSettings({ sendKeys: s.sendKeys.filter((_, j) => j !== i) })
            fill()
          })
          return h('span', { class: 'voice-key' }, h('span', {}, keyStrokeLabel(k)), remove)
        }),
        ...(s.sendKeys.length === 0 ? [h('span', { class: 'voice-key none' }, 'なし')] : []),
      )
      addKey.textContent = '＋ キーを追加'
      addKey.disabled = s.sendKeys.length >= MAX_SEND_KEYS
      delay.value = String(s.sendDelayMs)
    }
    fill()

    const section = (title: string, ...children: (Node | string)[]): HTMLElement =>
      h('section', { class: 'voice-section' }, h('h3', {}, title), ...children)

    dialog.append(
      h('h2', {}, '音声入力の設定'),
      section('貼り付け', h('label', { class: 'voice-check' }, paste, '確定した文を端末に貼り付ける')),
      section(
        'プッシュ・トゥ・トーク',
        h('div', { class: 'voice-key-row' }, pttKey, pttRecord, pttClear),
        h(
          'div',
          { class: 'hint voice-hint' },
          '登録したキーを押しているあいだだけ聞き、離すと止めます（「話す」を押さなくてよい）。端末に入力しているときに効き、そのキーは端末には送りません。Ctrl・Alt との組み合わせや F キー、右 Alt などの修飾キーだけも選べます。',
        ),
        pttNote,
      ),
      section(
        '離したあとに送るキー',
        h('label', { class: 'voice-check' }, autoSend, 'キーを離したら、貼り付けた文のあとに次のキーを順に押す'),
        h('div', { class: 'voice-key-row' }, keyList, addKey),
        h(
          'div',
          { class: 'hint voice-hint' },
          `Claude Code なら Enter。Ctrl+S で送る環境なら Ctrl+S にするなど、使う環境に合わせる（${MAX_SEND_KEYS} 個まで。左から順に押す）。何も貼り付けなかったときは押しません。プッシュ・トゥ・トークで話したときだけ働きます。`,
        ),
        keyNote,
        h('label', { class: 'voice-delay-row' }, h('span', {}, 'キーの前に待つ時間'), delay, h('span', {}, 'ミリ秒')),
        h('div', { class: 'hint voice-hint' }, '貼り付けた直後のキーを、貼り付けの一部と見て無視するアプリがあるため、少し待ってから押します。'),
      ),
      section('登録した言葉', this.termsBox),
      this.devBox,
      h('div', { class: 'buttons' }, reset, close),
    )
    document.body.append(overlay)
    close.focus()
  }

  /** 開閉する。remember が true なら、ブラウザに覚える */
  private setCollapsed(collapsed: boolean, remember = true): void {
    this.el.classList.toggle('collapsed', collapsed)
    this.body.hidden = collapsed
    this.headBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true')
    this.headBtn.querySelector('.chev')?.classList.toggle('open', !collapsed)
    if (remember) writePref(COLLAPSED_KEY, collapsed ? '1' : '0')
    this.render()
  }

  /** サイドバーの置き場に付ける */
  mount(host: HTMLElement): void {
    host.append(this.el)
    // ほかのブラウザで変えたかもしれないので、出すたびに読み直す
    void this.loadTerms(false)
    this.checkIsolation()
    this.render()
  }

  /** クロスオリジン分離されていなければ、使えないことを出す。使えるなら true */
  private checkIsolation(): boolean {
    if (window.crossOriginIsolated) return true
    this.errorEl.textContent =
      'この画面はクロスオリジン分離（COOP/COEP のヘッダー）されていないため、音声入力を使えません。配信の設定を確かめてください。'
    return false
  }

  /** 置き場から外す（サイドバーが消えるとき。マイクも止める） */
  unmount(): void {
    this.closeSettings?.()
    this.el.remove()
    this.pttHeld = false
    this.pttSession = false
    void this.stop()
  }

  private selected(): VoiceModel {
    return voiceModel(this.modelSelect.value)
  }

  /** モデルを変えたら、聞いていれば止め、次に話すときに読み込み直す（両方を持つとメモリを多く使うので、前のは捨てる） */
  private async switchModel(): Promise<void> {
    if (this.loaded?.id === this.selected().id) return
    await this.stop()
    this.host?.close()
    this.host = null
    this.loaded = null
    this.rtf.reset()
    this.render()
  }

  /**
   * 保存した一覧を読み直す。書き換えて保存していないときは、replace（「読み込み直す」を押した）でなければ
   * 書いたものを残す（使う一覧は、読んだものになる）
   */
  private loadTerms(replace: boolean): Promise<void> {
    if (!this.store) return Promise.resolve()
    if (this.termsLoading) return this.termsLoading
    const store = this.store
    this.termsStatus.textContent = '読んでいます…'
    this.termsLoading = (async () => {
      try {
        const edited = this.termsEdited()
        const saved = await store.load()
        this.terms = saved ?? [...DEFAULT_VOICE_KEYTERMS]
        if (replace || !edited) this.termsArea.value = this.terms.join('\n')
        this.termsStatus.textContent =
          (saved ? `${this.terms.length} 語` : `${this.terms.length} 語（まだ保存していないので、はじめの一覧）`) +
          (!replace && edited ? '。書き換えたものは、まだ保存していません' : '')
      } catch (e) {
        this.termsStatus.textContent = `一覧を読めませんでした（今の一覧のまま使います）: ${(e as Error).message}`
      } finally {
        this.termsLoading = null
      }
    })()
    return this.termsLoading
  }

  /** 書き換えたまま保存していないか */
  private termsEdited(): boolean {
    return parseKeytermText(this.termsArea.value).join('\n') !== this.terms.join('\n')
  }

  private async saveTerms(): Promise<void> {
    if (!this.store) return
    const terms = parseKeytermText(this.termsArea.value)
    this.termsSave.disabled = true
    this.termsStatus.textContent = '保存しています…'
    try {
      await this.store.save(terms)
      this.terms = terms
      this.termsArea.value = terms.join('\n')
      this.termsStatus.textContent =
        `保存しました（${terms.length} 語）。` + (this.phase === 'listening' ? '「止める」→「話す」で使い始めます。' : '次に「話す」を押したときから使います。')
    } catch (e) {
      this.termsStatus.textContent = `保存できませんでした: ${(e as Error).message}`
    } finally {
      this.termsSave.disabled = false
    }
  }

  private async ensureModel(): Promise<SttWorkerHost> {
    const model = this.selected()
    if (this.termsLoading) await this.termsLoading
    const terms = [...this.terms]
    const termsKey = terms.join(',')
    // 言葉は読み込むときにしか渡せないので、変わっていたら読み込み直す（モデルはブラウザに覚えてあるので速い）
    if (this.host && this.loaded?.id === model.id && this.loadedTerms === termsKey) return this.host
    this.host?.close()
    this.host = null
    this.loaded = null
    this.phase = 'loading'
    this.status.textContent = '準備しています…'
    this.progress.hidden = false
    this.progress.removeAttribute('value') // 量が分かるまでは、動いているだけの表示
    this.render()
    const { SttWorkerHost } = await loadSttModule()
    const host = new SttWorkerHost()
    host.onProgress = (_id, loaded, total) => {
      if (total) {
        this.progress.value = Math.floor((loaded / total) * 100)
        this.status.textContent = `モデルを読み込んでいます ${Math.floor((loaded / total) * 100)}%（${mb(loaded)} / ${mb(total)} MB）`
      } else {
        this.status.textContent = `モデルを読み込んでいます（${mb(loaded)} MB）`
      }
    }
    host.onPass = (streamId, ms) => {
      if (streamId === this.streamId) this.rtf.addPass(ms)
    }
    const started = performance.now()
    try {
      await host.loadTranscriber({
        transcriberId: model.id,
        modelArch: model.arch,
        options: voiceOptions(terms),
        source: { kind: 'catalog', language: 'ja' },
      })
    } catch (e) {
      host.close()
      throw e
    }
    this.host = host
    this.loaded = model
    this.loadedTerms = termsKey
    console.info(`[voice] ${model.id} を読み込みました（${Math.round(performance.now() - started)} ms）`)
    return host
  }

  async start(): Promise<void> {
    if (this.phase !== 'idle') return
    this.errorEl.textContent = ''
    if (!this.checkIsolation()) return
    // マイクを開き終えるまで、もう一度押されても始めない
    this.phase = 'loading'
    this.render()
    try {
      const host = await this.ensureModel()
      const streamId = `s${++this.streamNo}`
      await host.createStream(this.loaded!.id, streamId)
      host.setListener(streamId, this.listener(streamId))
      await host.start(streamId)
      this.streamId = streamId
      this.partial.clear()
      this.prefixPending = true
      this.pastedCount = 0
      await this.mic.open((pcm, sampleRate) => {
        if (this.streamId !== streamId) return
        this.rtf.addAudio(pcm.length / sampleRate)
        host.addAudio(streamId, pcm, sampleRate)
      })
      this.phase = 'listening'
      this.status.textContent = ''
      this.rtfTimer = window.setInterval(() => this.showRtf(), 500)
      // 読み込みのあいだに欄が外されていたら（サイドバーが消えたら）、マイクを開いたままにしない
      if (!this.el.isConnected) {
        this.progress.hidden = true
        await this.stop()
        return
      }
    } catch (e) {
      this.mic.close()
      await this.closeStream()
      this.phase = 'idle'
      this.status.textContent = ''
      this.errorEl.textContent = errorText(e)
    }
    this.progress.hidden = true
    this.render()
    // プッシュ・トゥ・トークのキーを、準備のあいだに離していたら、ここで止める
    if (this.pttSession && !this.pttHeld) {
      if (this.phase === 'listening') await this.finishPtt()
      else this.pttSession = false
    }
  }

  async stop(): Promise<void> {
    if (this.phase !== 'listening') return
    this.phase = 'stopping'
    this.render()
    this.mic.close()
    window.clearInterval(this.rtfTimer)
    // 話しかけの途中の行も確定させてから閉じる
    const id = this.streamId
    if (id) await this.host?.stop(id).catch(() => undefined)
    await this.closeStream()
    this.partial.clear()
    this.phase = 'idle'
    this.showRtf()
    this.render()
  }

  private async closeStream(): Promise<void> {
    const id = this.streamId
    this.streamId = null
    if (id) await this.host?.closeStream(id).catch(() => undefined)
  }

  private listener(streamId: string): LineListener {
    const update = (e: { line: Line }): void => {
      if (this.streamId !== streamId && this.phase !== 'stopping') return
      if (this.completed.has(e.line.id)) return
      this.partial.set(e.line.id, e.line.text)
      this.renderPartial()
    }
    return {
      onLineStarted: update,
      onLineUpdated: update,
      onLineTextChanged: update,
      onLineCompleted: (e) => {
        if (this.completed.has(e.line.id)) return
        this.completed.add(e.line.id)
        this.partial.delete(e.line.id)
        this.renderPartial()
        this.commit(e.line.text)
      },
      onError: (e) => {
        this.errorEl.textContent = errorText(e.error)
      },
    }
  }

  /**
   * 確定した文を、端末に貼り付ける。送信（Enter など）はここではしない（プッシュ・トゥ・トークで、送るキーを決めていれば、離したときに押す）
   */
  private commit(raw: string): void {
    const text = raw.trim()
    if (!text) return
    if (this.settings.paste) {
      const line = this.prefixPending ? VOICE_PREFIX + text : text
      const target = activeTextTarget()
      if (target) target.insert(line)
      if (target || terminals.pasteToFocused(line)) {
        this.prefixPending = false
        this.pastedCount++
        this.status.textContent = ''
      } else {
        this.status.textContent = '送り先の端末がありません。端末を一度クリックしてから話してください。'
      }
    }
    if (this.measured) {
      this.measured.push(text)
      this.showCer()
    }
  }

  private renderPartial(): void {
    const text = [...this.partial.values()].join('')
    this.partialEl.textContent = text || (this.phase === 'listening' ? '聞いています…' : '')
  }

  private showRtf(): void {
    const v = this.rtf.value
    this.rtfEl.textContent =
      v === null
        ? `RTF: まだ音声がありません（モデル: ${this.loaded?.id ?? '未読み込み'}）`
        : `RTF ${v.toFixed(3)}（処理 ${(this.rtf.ms / 1000).toFixed(1)} 秒 ÷ 音声 ${this.rtf.seconds.toFixed(1)} 秒・モデル ${this.loaded?.id ?? '-'}）`
  }

  private showCer(): void {
    if (!this.measured) {
      this.cerEl.textContent = ''
      return
    }
    const hyp = this.measured.join('')
    const r = characterErrorRate(SAMPLE_SCRIPT, hyp)
    this.cerEl.textContent =
      r.rate === null ? '' : `CER ${(r.rate * 100).toFixed(1)}%（誤り ${r.errors} / 原稿 ${r.length} 文字・モデル ${this.loaded?.id ?? '-'}）`
    console.info('[voice] CER', { model: this.loaded?.id, ...r, hypothesis: hyp })
  }

  private render(): void {
    const busy = this.phase === 'loading' || this.phase === 'stopping'
    this.toggleBtn.disabled = busy
    this.toggleBtn.textContent = this.phase === 'listening' ? '止める' : this.phase === 'loading' ? '準備中…' : this.phase === 'stopping' ? '止めています…' : '話す'
    this.toggleBtn.classList.toggle('listening', this.phase === 'listening')
    this.devToggle.disabled = this.toggleBtn.disabled
    this.devToggle.textContent = this.toggleBtn.textContent
    this.devToggle.classList.toggle('listening', this.phase === 'listening')
    const s = this.settings
    this.pttHint.textContent = s.pttKey
      ? `${keyStrokeLabel(s.pttKey)} を押しているあいだ聞きます` +
        (s.paste && s.autoSend && s.sendKeys.length > 0 ? `。離すと ${s.sendKeys.map(keyStrokeLabel).join(' → ')} を押します` : '')
      : ''
    this.modelSelect.disabled = busy
    this.el.classList.toggle('listening', this.phase === 'listening')
    // 閉じているときも、話している途中・準備中だと見出しで分かるようにする
    this.headState.textContent = !this.el.classList.contains('collapsed')
      ? ''
      : this.phase === 'listening' ? '聞いています' : this.phase === 'loading' ? '準備中…' : this.phase === 'stopping' ? '止めています…' : ''
    this.renderPartial()
    this.showRtf()
  }
}

/** ボタンを押しても端末からフォーカスを奪わない（スマホのキーボードを閉じない） */
function keepTerminalFocus(b: HTMLButtonElement): void {
  b.addEventListener('mousedown', (e) => e.preventDefault())
}

/** 音声入力の欄を、渡された置き場に付ける関数を作る。返す関数で外す（マイクも止める）。store が無ければ、言葉の一覧は保存できない */
export function voiceMounter(store: KeytermStore | undefined): (host: HTMLElement) => () => void {
  let panel: VoicePanel | null = null
  return (host) => {
    const p = (panel ??= new VoicePanel(store))
    p.mount(host)
    return () => p.unmount()
  }
}

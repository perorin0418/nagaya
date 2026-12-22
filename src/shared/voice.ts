/**
 * 音声入力（ブラウザ版）の、画面やブラウザの機能に依らない部分。
 * モデルの種類、処理速度の指標（RTF）、文字誤り率（CER）、CER を測るための原稿、
 * 設定（プッシュ・トゥ・トークのキー・離したあとに送るキー）と、キーを端末に送る文字にする変換。
 */

/**
 * 選べるモデル。arch は Moonshine の ModelArch の値（TinyStreaming = 2、SmallStreaming = 4）。
 * 画面では Tiny・Small の名前を出さず、「軽い」「正確」と呼ぶ（id はブラウザに覚えた選択と合わせるため、そのまま）
 */
export interface VoiceModel {
  id: 'tiny' | 'small'
  label: string
  arch: number
}

export const VOICE_MODELS: readonly VoiceModel[] = [
  { id: 'tiny', label: '軽い（スマホ向け・速い・約 31 MB）', arch: 2 },
  { id: 'small', label: '正確（PC 向け・約 117 MB）', arch: 4 },
]

/** 選んでいないとき（初めて使うとき）のモデル。速さより正確さを取る */
export const DEFAULT_VOICE_MODEL = 'small'

export function voiceModel(id: string | null | undefined): VoiceModel {
  return VOICE_MODELS.find((m) => m.id === id) ?? VOICE_MODELS.find((m) => m.id === DEFAULT_VOICE_MODEL)!
}

/**
 * 出やすくする言葉（キーターム）の、はじめの一覧。開発の話でよく使い、モデルが聞き違えやすい言葉。
 * 利用者が一覧を保存していない（サイトに一覧が無い・ローカル接続）ときに使う。
 * 出てほしい書き方（カタカナ・漢字）で書く。多すぎると、ほかの言葉の精度が落ちる（公式の説明）ので、数十語にとどめる
 */
export const DEFAULT_VOICE_KEYTERMS: readonly string[] = [
  // git・GitHub
  'コミット', 'プッシュ', 'プル', 'プルリクエスト', 'ブランチ', 'マージ', 'リベース', 'コンフリクト', 'リポジトリ', 'イシュー', 'レビュー',
  // 作る・動かす
  'ビルド', 'デプロイ', 'リリース', 'テスト', 'ユニットテスト', 'リファクタリング', 'デバッグ', 'ログ', 'エラー', 'スタックトレース',
  'コンテナ', 'サーバー', 'クライアント', 'エンドポイント', 'タイムアウト', 'キャッシュ', 'ライブラリ', 'パッケージ', 'ディレクトリ',
  // コードの言葉
  '関数', '引数', '戻り値', '変数', '環境変数', '型', '非同期', '例外', '依存関係', '設定ファイル', '型チェック',
  // Claude Code
  'クロード', 'スキル', 'プラグイン', 'サブエージェント', 'プロンプト',
]

/** 登録できる言葉の数と、1 語の長さの上限 */
export const MAX_VOICE_KEYTERMS = 200
export const MAX_VOICE_KEYTERM_LENGTH = 40

/**
 * 言葉の並びを整える。前後の空白を取り、空のもの・重なったものを除き、上限で切る。
 * 認識の部品には言葉をカンマでつないで渡すので、言葉の中のカンマ（全角も）は空白にする
 */
export function cleanKeyterms(terms: readonly unknown[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const t of terms) {
    if (typeof t !== 'string') continue
    const term = t.replace(/[,，、]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!term || [...term].length > MAX_VOICE_KEYTERM_LENGTH || seen.has(term)) continue
    seen.add(term)
    out.push(term)
    if (out.length >= MAX_VOICE_KEYTERMS) break
  }
  return out
}

/** 1 行に 1 語で書いた文字から、言葉の並びを作る */
export function parseKeytermText(text: string): string[] {
  return cleanKeyterms(text.split(/\r?\n/))
}

/** 保存した一覧の置き場（宅配ボックスのバケットの中。box/ と違い、1 日で消えない） */
export const VOICE_KEYTERMS_KEY = 'shared/voice-keyterms.json'

/** 保存する一覧の中身（JSON） */
export function encodeKeyterms(terms: readonly string[]): string {
  return JSON.stringify({ version: 1, terms: cleanKeyterms(terms) }, null, 2)
}

/** 保存した一覧を読む。形が違えば null（はじめの一覧を使う） */
export function decodeKeyterms(json: string): string[] | null {
  try {
    const v = JSON.parse(json) as { version?: unknown; terms?: unknown }
    if (v?.version !== 1 || !Array.isArray(v.terms)) return null
    return cleanKeyterms(v.terms)
  } catch {
    return null
  }
}

/** 端末に貼り付ける文の頭に付ける印（受け取る Claude に、誤認識があり得ると知らせる） */
export const VOICE_PREFIX = '（音声入力なので、誤認識を含む）'

/**
 * 認識の設定。日本語は 1 秒あたりの出力トークン数の上限を 13.0 にする（公式の推奨。既定の 6.5 は英語向けで、
 * 日本語のように 1 文字ずつトークンになる言語では、ふつうの速さの発話を「同じ語の繰り返し」と見て打ち切ってしまう）。
 * 言葉（キーターム）はカンマでつないで渡す
 */
export function voiceOptions(keyterms: readonly string[]): Record<string, string> {
  const terms = cleanKeyterms(keyterms)
  return { max_tokens_per_second: '13.0', ...(terms.length > 0 ? { keyterms: terms.join(',') } : {}) }
}

/**
 * RTF（処理時間 ÷ 音声の長さ）を数える。1 より小さければ、話す速さより速く処理できている。
 * 音声を渡すたびに addAudio、認識を 1 回するたびに addPass を呼ぶ
 */
export class RtfMeter {
  private audioSeconds = 0
  private processMs = 0

  addAudio(seconds: number): void {
    if (Number.isFinite(seconds) && seconds > 0) this.audioSeconds += seconds
  }

  addPass(ms: number): void {
    if (Number.isFinite(ms) && ms > 0) this.processMs += ms
  }

  reset(): void {
    this.audioSeconds = 0
    this.processMs = 0
  }

  /** 音声がまだ無ければ null */
  get value(): number | null {
    return this.audioSeconds > 0 ? this.processMs / 1000 / this.audioSeconds : null
  }

  get seconds(): number {
    return this.audioSeconds
  }

  get ms(): number {
    return this.processMs
  }
}

/** CER を比べる前に、空白と句読点・括弧を除く（読み上げでは出し方が揺れるため） */
export function normalizeForCer(text: string): string {
  return text.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '')
}

export interface CerResult {
  /** 置換・脱落・挿入の数 */
  errors: number
  /** 原稿の文字数（除いたあと） */
  length: number
  /** errors ÷ length。原稿が空なら null */
  rate: number | null
}

/** 文字誤り率。原稿（reference）と認識結果（hypothesis）の編集距離を、原稿の文字数で割る */
export function characterErrorRate(reference: string, hypothesis: string): CerResult {
  const ref = [...normalizeForCer(reference)]
  const hyp = [...normalizeForCer(hypothesis)]
  let prev = Array.from({ length: hyp.length + 1 }, (_, j) => j)
  for (let i = 1; i <= ref.length; i++) {
    const cur = [i]
    for (let j = 1; j <= hyp.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1))
    }
    prev = cur
  }
  const errors = prev[hyp.length]
  return { errors, length: ref.length, rate: ref.length > 0 ? errors / ref.length : null }
}

/**
 * CER を測るための原稿（読み上げて 1 分ほど）。ふだんの言い回し・数・カタカナ語・開発の言葉を混ぜてある
 */
export const SAMPLE_SCRIPT = [
  '今日は朝から雨が降っていたので、駅まで歩かずにバスを使いました。',
  '午後三時から会議があるので、それまでに資料の見直しを終わらせておきます。',
  '新しい機能のテストが通ったら、プルリクエストを作ってレビューを頼んでください。',
  'エラーの原因は、設定ファイルのパスが古いままになっていたことでした。',
  'このボタンを押すと、確認の画面が出てから保存されます。',
  '来週の月曜日までに、見積もりの金額を二つの案に分けて出してほしいそうです。',
  '音声認識の精度を確かめるために、この文章をふつうの速さで読み上げています。',
].join('\n')

// ---- 音声入力の設定（ブラウザごとに覚える）: 貼り付け・プッシュ・トゥ・トーク・離したあとに送るキー ----

/**
 * 1 つのキー入力（修飾キーとの組み合わせ）。KeyboardEvent の code・key と修飾キーの状態をそのまま持つ。
 * code は押した場所（「右 Alt」などを区別する）、key はその配列で出る文字
 */
export interface KeyStroke {
  code: string
  key: string
  ctrl: boolean
  alt: boolean
  shift: boolean
  meta: boolean
}

/** 修飾キーそのものの code（プッシュ・トゥ・トークには単独で使える。送るキーには使えない） */
const MODIFIER_CODES: Record<string, 'ctrl' | 'alt' | 'shift' | 'meta'> = {
  ControlLeft: 'ctrl',
  ControlRight: 'ctrl',
  AltLeft: 'alt',
  AltRight: 'alt',
  ShiftLeft: 'shift',
  ShiftRight: 'shift',
  MetaLeft: 'meta',
  MetaRight: 'meta',
}

export function isModifierCode(code: string): boolean {
  return code in MODIFIER_CODES
}

/** KeyboardEvent（の形のもの）から KeyStroke を作る */
export function keyStrokeOf(e: {
  code: string
  key: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
}): KeyStroke {
  const s: KeyStroke = { code: e.code, key: e.key, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey }
  // 修飾キーを単独で押したときは、自分自身の印を外す（押した瞬間は true・離した瞬間は false とブラウザで揺れるため）
  const own = MODIFIER_CODES[e.code]
  if (own) s[own] = false
  return s
}

const MODIFIER_LABELS: Record<string, string> = {
  ControlLeft: '左Ctrl',
  ControlRight: '右Ctrl',
  AltLeft: '左Alt',
  AltRight: '右Alt',
  ShiftLeft: '左Shift',
  ShiftRight: '右Shift',
  MetaLeft: '左Meta',
  MetaRight: '右Meta',
}

const KEY_LABELS: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: '↑',
  ArrowDown: '↓',
  ArrowLeft: '←',
  ArrowRight: '→',
  Escape: 'Esc',
}

/** 画面に出す名前（例: 「Ctrl+S」「Enter」「右Alt」「Ctrl+Space」） */
export function keyStrokeLabel(s: KeyStroke): string {
  const mods = [s.ctrl && 'Ctrl', s.alt && 'Alt', s.shift && 'Shift', s.meta && 'Meta'].filter(Boolean) as string[]
  let name = MODIFIER_LABELS[s.code]
  if (!name) {
    // Ctrl などを押しながらだと key が変わる配列があるので、英字・数字は code から読む
    const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(s.code)
    name = m ? (m[1] ?? m[2]) : (KEY_LABELS[s.key] ?? (s.key.length === 1 ? s.key.toUpperCase() : s.key))
  }
  return [...mods, name].join('+')
}

/** プッシュ・トゥ・トークのキーが押されたか（押した瞬間の keydown で見る。修飾キーの状態も合っていること） */
export function matchesKeyDown(target: KeyStroke, e: KeyStroke): boolean {
  return target.code === e.code && target.ctrl === e.ctrl && target.alt === e.alt && target.shift === e.shift && target.meta === e.meta
}

const F_KEYS: Record<string, string> = {
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~',
}

const SPECIAL_KEYS: Record<string, string> = {
  Enter: '\r',
  Tab: '\t',
  Escape: '\x1b',
  Backspace: '\x7f',
  Delete: '\x1b[3~',
  Home: '\x1b[H',
  End: '\x1b[F',
  PageUp: '\x1b[5~',
  PageDown: '\x1b[6~',
  Insert: '\x1b[2~',
  ...F_KEYS,
}

const ARROWS: Record<string, string> = { ArrowUp: 'A', ArrowDown: 'B', ArrowRight: 'C', ArrowLeft: 'D' }

/** Ctrl と組み合わせたときに制御文字になる記号 */
const CTRL_SYMBOLS: Record<string, string> = {
  '@': '\x00',
  ' ': '\x00',
  '[': '\x1b',
  '\\': '\x1c',
  ']': '\x1d',
  '^': '\x1e',
  '_': '\x1f',
  '?': '\x7f',
}

/**
 * 端末に送る文字（端末でそのキーを押したときに送られるのと同じもの）。送れないキー（Meta・修飾キーだけ・
 * Ctrl と組み合わせて意味の無いキーなど）なら null。appCursor は端末のアプリケーションカーソルキーモード（矢印の形が変わる）
 */
export function keyStrokeBytes(s: KeyStroke, appCursor = false): string | null {
  if (s.meta || isModifierCode(s.code)) return null
  const esc = s.alt ? '\x1b' : ''
  const arrow = ARROWS[s.key]
  if (arrow) {
    if (s.ctrl || s.alt || s.shift) {
      const mod = 1 + (s.shift ? 1 : 0) + (s.alt ? 2 : 0) + (s.ctrl ? 4 : 0)
      return `\x1b[1;${mod}${arrow}`
    }
    return appCursor ? `\x1bO${arrow}` : `\x1b[${arrow}`
  }
  if (s.key === 'Tab' && s.shift && !s.ctrl) return esc + '\x1b[Z'
  const special = SPECIAL_KEYS[s.key]
  if (special !== undefined) return s.ctrl ? null : esc + special
  if (s.ctrl) {
    const letter = /^Key([A-Z])$/.exec(s.code)?.[1]
    if (letter) return esc + String.fromCharCode(letter.charCodeAt(0) - 64)
    const sym = CTRL_SYMBOLS[s.key]
    return sym === undefined ? null : esc + sym
  }
  if ([...s.key].length === 1) return esc + s.key
  return null
}

/**
 * プッシュ・トゥ・トークに使えないキーなら、その理由。使えるなら null。
 * 修飾キーなしで文字や Enter などを打つキーは、端末で打てなくなるので選ばせない
 */
export function pttKeyProblem(s: KeyStroke): string | null {
  if (isModifierCode(s.code) || s.ctrl || s.alt || s.meta) return null
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(s.key)) return null
  if ([...s.key].length === 1 || s.key in SPECIAL_KEYS || s.key in ARROWS) {
    return `${keyStrokeLabel(s)} だけだと、端末でそのキーを打てなくなります。Ctrl・Alt と組み合わせるか、F キーや修飾キー（右 Alt など）を選んでください。`
  }
  return null
}

/** 端末に送れるキーか（送るキーに登録できるか） */
export function isSendableKey(s: KeyStroke): boolean {
  return keyStrokeBytes(s) !== null
}

export interface VoiceSettings {
  /** 確定した文を端末に貼り付ける */
  paste: boolean
  /** 押しているあいだだけ聞くキー。null なら使わない */
  pttKey: KeyStroke | null
  /** プッシュ・トゥ・トークのキーを離して、貼り付けた文があれば sendKeys を順に押す */
  autoSend: boolean
  /** 離したあとに押すキー（順に送る。例: Enter・Ctrl+S） */
  sendKeys: KeyStroke[]
  /** 貼り付けてから最初のキーまで・キーとキーのあいだに待つ時間（ミリ秒）。続けて送ると、貼り付けの一部と見る端末のアプリがあるため */
  sendDelayMs: number
}

export const MAX_SEND_KEYS = 8
export const MAX_SEND_DELAY_MS = 2000

export const ENTER_KEY: KeyStroke = { code: 'Enter', key: 'Enter', ctrl: false, alt: false, shift: false, meta: false }

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  paste: true,
  pttKey: null,
  autoSend: false,
  sendKeys: [ENTER_KEY],
  sendDelayMs: 150,
}

export function normalizeKeyStroke(v: unknown): KeyStroke | null {
  const o = v as Partial<Record<keyof KeyStroke, unknown>> | null
  if (!o || typeof o.code !== 'string' || !o.code || typeof o.key !== 'string') return null
  return { code: o.code, key: o.key, ctrl: o.ctrl === true, alt: o.alt === true, shift: o.shift === true, meta: o.meta === true }
}

/** 覚えた設定を整える（足りない・おかしい項目は既定にする） */
export function normalizeVoiceSettings(v: unknown): VoiceSettings {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof VoiceSettings, unknown>>
  const d = DEFAULT_VOICE_SETTINGS
  const sendKeys = Array.isArray(o.sendKeys)
    ? o.sendKeys.map(normalizeKeyStroke).filter((k): k is KeyStroke => k !== null && isSendableKey(k)).slice(0, MAX_SEND_KEYS)
    : [...d.sendKeys]
  const delay = Number(o.sendDelayMs)
  return {
    paste: typeof o.paste === 'boolean' ? o.paste : d.paste,
    pttKey: o.pttKey === undefined ? d.pttKey : normalizeKeyStroke(o.pttKey),
    autoSend: typeof o.autoSend === 'boolean' ? o.autoSend : d.autoSend,
    sendKeys,
    sendDelayMs: Number.isFinite(delay) && o.sendDelayMs !== null && o.sendDelayMs !== '' ? Math.min(MAX_SEND_DELAY_MS, Math.max(0, Math.round(delay))) : d.sendDelayMs,
  }
}

/**
 * ブラウザに覚えた設定を読む。json が無ければ、前の版で覚えた「貼り付ける」のチェック（'0' ならオフ）を引き継ぐ
 */
export function decodeVoiceSettings(json: string | null, legacyPaste: string | null): VoiceSettings {
  if (json) {
    try {
      return normalizeVoiceSettings(JSON.parse(json))
    } catch {
      // 壊れていれば既定にする
    }
  }
  return { ...normalizeVoiceSettings({}), paste: legacyPaste !== '0' }
}

export function encodeVoiceSettings(s: VoiceSettings): string {
  return JSON.stringify(normalizeVoiceSettings(s))
}

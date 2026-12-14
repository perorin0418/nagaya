/**
 * 音声入力（ブラウザ版）の、画面やブラウザの機能に依らない部分。
 * モデルの種類、処理速度の指標（RTF）、文字誤り率（CER）、CER を測るための原稿。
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

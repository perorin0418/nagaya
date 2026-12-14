/**
 * 選択範囲の読み上げ（端末で選んだ文字を、短く解説して読み上げる）の共通部分。純粋な関数だけ。
 * 中継機（src/main/speech.ts）が解説文と音声を作り、ブラウザ（src/web/speech.ts）が鳴らす。
 */

/** 読み上げの設定（PC ごとに保存する） */
export interface SpeechSettings {
  /** 解説文を作るコマンド。標準入力に「指示文 + 選択した文字」を渡し、標準出力を解説文として使う */
  command: string
  /** コマンドに渡す指示文（選択した文字の前に付ける） */
  prompt: string
  /** VOICEVOX ENGINE の URL */
  voicevoxUrl: string
  /** VOICEVOX の話者（スタイル）の ID */
  speaker: number
  /** 話す速さ（1 が標準） */
  speed: number
  /** VOICEVOX が動いていなければ起動するか（URL がこの PC のときだけ） */
  autoStart: boolean
  /** VOICEVOX を起動するコマンド（空なら自動: VOICEVOX のアプリのエンジンか、Docker などのコンテナ） */
  startCommand: string
}

export const DEFAULT_SPEECH_PROMPT = [
  '次は、端末（ターミナル）で選択された文字列です。何を意味するかを、日本語の話し言葉で、2 文以内で短く説明してください。',
  '音声で読み上げるので、記号・パス・URL・コードは書かず、英単語やコマンド名はカタカナで書いてください。',
  '前置き・見出し・箇条書き・Markdown は付けず、説明の文だけを返してください。',
].join('\n')

export const DEFAULT_SPEECH_SETTINGS: SpeechSettings = {
  command: 'claude -p',
  prompt: DEFAULT_SPEECH_PROMPT,
  voicevoxUrl: 'http://127.0.0.1:50021',
  speaker: 3,
  speed: 1.2,
  autoStart: true,
  startCommand: '',
}

/** 読み上げを頼める選択の長さの上限（文字数） */
export const MAX_SPEECH_SELECTION = 500
/** 解説文の長さの上限（文字数。これより長ければ切る） */
export const MAX_SPEECH_TEXT = 300
/** 音声を分けて送るときの 1 つ分の大きさ（バイト。base64 にして暗号化しても、メッセージ 1 件の上限 200 KB に収まる大きさ） */
export const SPEECH_PART_BYTES = 64 * 1024
export const MIN_SPEECH_SPEED = 0.5
export const MAX_SPEECH_SPEED = 2

const MAX_COMMAND = 1000
const MAX_PROMPT = 4000

/** 保存・受け取った設定を、使える形にそろえる（足りない・おかしい項目は既定の値） */
export function normalizeSpeechSettings(v: unknown): SpeechSettings {
  const o = (typeof v === 'object' && v !== null ? v : {}) as Record<string, unknown>
  const d = DEFAULT_SPEECH_SETTINGS
  const text = (x: unknown, max: number, def: string): string => (typeof x === 'string' && x.trim() !== '' ? x.trim().slice(0, max) : def)
  const url = text(o.voicevoxUrl, 500, d.voicevoxUrl).replace(/\/+$/, '')
  const speaker = typeof o.speaker === 'number' && Number.isInteger(o.speaker) && o.speaker >= 0 ? o.speaker : d.speaker
  const speed = typeof o.speed === 'number' && Number.isFinite(o.speed) ? Math.min(MAX_SPEECH_SPEED, Math.max(MIN_SPEECH_SPEED, o.speed)) : d.speed
  return {
    command: text(o.command, MAX_COMMAND, d.command),
    prompt: text(o.prompt, MAX_PROMPT, d.prompt),
    voicevoxUrl: /^https?:\/\/[^\s]+$/i.test(url) ? url : d.voicevoxUrl,
    speaker,
    speed: Math.round(speed * 100) / 100,
    autoStart: o.autoStart !== false,
    startCommand: typeof o.startCommand === 'string' ? o.startCommand.trim().slice(0, MAX_COMMAND) : d.startCommand,
  }
}

/** 秘密らしい文字列の形（見つけたら、外のコマンドに渡さない） */
const SECRET_PATTERNS: { name: string; re: RegExp }[] = [
  { name: '秘密鍵', re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { name: 'AWS のアクセスキー', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'GitHub のトークン', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/ },
  { name: 'API キー', re: /\bsk-[A-Za-z0-9_-]{20,}/ },
  { name: 'Slack のトークン', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { name: 'JWT', re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/ },
  { name: 'パスワード・トークンの値', re: /\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key)\b["']?\s*[:=]\s*["']?[^\s"']{8,}/i },
]

/** 秘密らしい文字列があれば、その種類を返す（なければ null） */
export function findSecret(text: string): string | null {
  for (const p of SECRET_PATTERNS) if (p.re.test(text)) return p.name
  return null
}

/** 読み上げを頼める選択か。頼めなければ理由を返す（頼めれば null） */
export function checkSpeechSelection(text: string): string | null {
  const t = text.trim()
  if (t === '') return '文字が選択されていません'
  const n = [...t].length
  if (n > MAX_SPEECH_SELECTION) return `選択が長すぎます（${n} 文字。${MAX_SPEECH_SELECTION} 文字まで）`
  const secret = findSecret(t)
  if (secret) return `選択に${secret}らしい文字列が含まれているので、読み上げません`
  return null
}

/** コマンドに渡す文（指示文 + 選択した文字） */
export function speechInput(prompt: string, selection: string): string {
  return `${prompt}\n\n---\n${selection.trim()}\n`
}

/** コマンドの出力を、読み上げる解説文にする（Markdown の印を外し、改行をつなぎ、長すぎれば切る） */
export function cleanSpeechText(out: string): string {
  const t = out
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '') // 色などのエスケープ
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[`*_#>|]/g, '')
    .replace(/^\s*[-・]\s+/gm, '')
    .replace(/\s*\n\s*/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const chars = [...t]
  return chars.length > MAX_SPEECH_TEXT ? `${chars.slice(0, MAX_SPEECH_TEXT).join('')}…` : t
}

/** 読み上げの進み具合（ブラウザが聞きにくる） */
export type SpeechJobStatus =
  /** 解説文を作っている（starting は、あわせて VOICEVOX を起動しているとき） */
  | { state: 'explaining'; starting?: boolean }
  /** 音声を作っている（解説文はできた。starting は VOICEVOX を起動して待っているとき） */
  | { state: 'synthesizing'; text: string; starting?: boolean }
  /** できた（音声は parts 個に分けて speakPart で受け取る。format は音声の形式。ブラウザは中身から見分けて鳴らす） */
  | { state: 'done'; text: string; parts: number; format?: 'mp3' | 'wav' }
  | { state: 'error'; error: string; text?: string }

/** バイト列を、SPEECH_PART_BYTES ずつに分けた base64 にする */
export function splitBase64(bytes: Uint8Array, partBytes: number = SPEECH_PART_BYTES): string[] {
  const out: string[] = []
  for (let i = 0; i < bytes.length; i += partBytes) out.push(toBase64(bytes.subarray(i, i + partBytes)))
  return out
}

function toBase64(bytes: Uint8Array): string {
  let s = ''
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

/** base64 の断片をつないで、バイト列に戻す */
export function joinBase64(parts: string[]): Uint8Array {
  const chunks = parts.map((p) => {
    const s = atob(p)
    const b = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i)
    return b
  })
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

/** VOICEVOX の話者（キャラクター）と、そのスタイル（ノーマル・あまあま など。id が話者の ID） */
export interface VoicevoxSpeaker {
  name: string
  styles: { id: number; name: string }[]
}

/** 話者の一覧の問い合わせの答え（starting は、VOICEVOX を起動し始めたので、少し待って聞き直してほしいとき） */
export type SpeakersResult = { speakers: VoicevoxSpeaker[] } | { starting: true }

/** VOICEVOX の GET /speakers の答えを読む（形の違うものは捨てる） */
export function parseVoicevoxSpeakers(v: unknown): VoicevoxSpeaker[] {
  if (!Array.isArray(v)) throw new Error('VOICEVOX の話者の一覧の形が違います')
  const out: VoicevoxSpeaker[] = []
  for (const sp of v) {
    if (typeof sp !== 'object' || sp === null) continue
    const o = sp as { name?: unknown; styles?: unknown }
    if (typeof o.name !== 'string' || !Array.isArray(o.styles)) continue
    const styles = o.styles
      .filter((st): st is { id: number; name: string } => {
        const x = st as { id?: unknown; name?: unknown }
        return typeof x === 'object' && x !== null && Number.isInteger(x.id) && typeof x.name === 'string'
      })
      // 歌う用のスタイル（type が sing・frame_decode）は読み上げに使えないので外す。
      // 読み上げ用は talk のほか、新しい版では streaming_talk などもあるので、歌う用だけを外す
      .filter((st) => {
        const type = (st as { type?: unknown }).type
        return type !== 'sing' && type !== 'frame_decode'
      })
      .map((st) => ({ id: st.id, name: st.name }))
    if (styles.length) out.push({ name: o.name, styles })
  }
  return out
}

/** 話者の ID を「ずんだもん（ノーマル）」の形にする（一覧に無ければ null） */
export function speakerLabel(speakers: VoicevoxSpeaker[], id: number): string | null {
  for (const sp of speakers) for (const st of sp.styles) if (st.id === id) return `${sp.name}（${st.name}）`
  return null
}

/**
 * 音声入力の送り先になる、端末でない入力欄（大家のチャットの入力欄）。
 * 入力欄にフォーカスが来たら claim し、端末にフォーカスが移ったら（terminals.ts）外す。
 * 送り先があれば、音声入力（src/web/voice.ts）は端末の代わりにここへ文を入れる。
 */
export interface TextTarget {
  /** 確定した文を、入力欄のカーソルの位置に入れる */
  insert(text: string): void
  /** 入力欄の文を送る（プッシュ・トゥ・トークで、離したときに送る設定のとき） */
  submit(): void
}

/** プッシュ・トゥ・トークのキーを、この印の付いた入力欄では横取りしてよい（src/web/voice.ts の isTextField） */
export const VOICE_TARGET_ATTR = 'data-voice-target'

let current: TextTarget | null = null

/** 入力欄にフォーカスが来た: 音声入力の送り先にする */
export function claimTextTarget(t: TextTarget): void {
  current = t
}

/** t が送り先なら外す（入力欄を隠した・消した）。t を渡さなければ、どれでも外す（端末にフォーカスが移った） */
export function releaseTextTarget(t?: TextTarget): void {
  if (!t || current === t) current = null
}

export function activeTextTarget(): TextTarget | null {
  return current
}

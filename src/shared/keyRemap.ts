/**
 * キーの置き換え。端末で決めたキーを押したら、代わりに別のキー（いくつでも順に）を送る。
 *
 * 例: Claude Code で Enter を改行・Ctrl+S を送信にしたいなら、判定ルール claude・入力待ちと作業中のタブで
 * 「Enter → Alt+Enter（ESC + CR。Claude Code は改行として扱う）」「Ctrl+S → Enter」と登録する。
 * 端末の中のアプリの設定（Claude Code の keybindings.json など）に頼らずに、キーの割り当てを変えられる。
 *
 * 置き換えるかどうかは、タブの判定ルール（TabConfig.agent）と今の状態で絞れる。設定はブラウザごとに覚える
 */
import type { AgentState } from './types'
import { keyStrokeBytes, matchesKeyDown, normalizeKeyStroke, type KeyStroke } from './voice'

export interface KeyRemapRule {
  /** 押すキー */
  from: KeyStroke
  /** 代わりに送るキー（順に送る）。空なら、この置き換えは使わない */
  to: KeyStroke[]
  /** 置き換えるタブの判定ルール。空ならすべてのタブ */
  agent: string
  /** 置き換えるときの状態。空なら、どの状態でも置き換えない */
  states: AgentState[]
}

export interface KeyRemapSettings {
  rules: KeyRemapRule[]
}

export const MAX_REMAP_RULES = 32
export const MAX_REMAP_KEYS = 8

export const ALL_STATES: readonly AgentState[] = ['idle', 'working', 'blocked', 'unknown']

export const DEFAULT_KEY_REMAP: KeyRemapSettings = { rules: [] }

/** 押したキーと、そのときのタブ */
export interface RemapInput {
  key: KeyStroke
  /** 日本語などの変換中か（変換中のキーは置き換えない） */
  composing?: boolean
  /** タブの判定ルール */
  agent: string
  /** タブの今の状態 */
  state: AgentState
  /** 矢印キーをアプリケーションモードの形で送るか */
  appCursor?: boolean
}

/** 置き換えて送る文字。当てはまる置き換えがなければ null（いつもどおり端末に任せる）。上にある置き換えを先に見る */
export function remapKey(settings: KeyRemapSettings, input: RemapInput): string | null {
  if (input.composing) return null
  for (const r of settings.rules) {
    if (!matchesKeyDown(r.from, input.key)) continue
    if (r.agent !== '' && r.agent !== input.agent) continue
    if (!r.states.includes(input.state)) continue
    const bytes = r.to.map((k) => keyStrokeBytes(k, input.appCursor ?? false))
    if (bytes.length === 0 || bytes.some((b) => b === null)) continue
    return bytes.join('')
  }
  return null
}

function normalizeRule(v: unknown): KeyRemapRule | null {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<Record<keyof KeyRemapRule, unknown>>
  const from = normalizeKeyStroke(o.from)
  if (!from) return null
  const to = Array.isArray(o.to)
    ? o.to
        .map(normalizeKeyStroke)
        .filter((k): k is KeyStroke => k !== null && keyStrokeBytes(k) !== null)
        .slice(0, MAX_REMAP_KEYS)
    : []
  const states = Array.isArray(o.states) ? ALL_STATES.filter((s) => (o.states as unknown[]).includes(s)) : [...ALL_STATES]
  return { from, to, agent: typeof o.agent === 'string' ? o.agent.trim() : '', states }
}

/** 覚えた設定を整える（おかしい置き換えは捨てる） */
export function normalizeKeyRemap(v: unknown): KeyRemapSettings {
  const o = (v && typeof v === 'object' ? v : {}) as { rules?: unknown }
  const rules = Array.isArray(o.rules) ? o.rules.map(normalizeRule).filter((r): r is KeyRemapRule => r !== null) : []
  return { rules: rules.slice(0, MAX_REMAP_RULES) }
}

export function decodeKeyRemap(json: string | null): KeyRemapSettings {
  if (!json) return normalizeKeyRemap(DEFAULT_KEY_REMAP)
  try {
    return normalizeKeyRemap(JSON.parse(json))
  } catch {
    return normalizeKeyRemap(DEFAULT_KEY_REMAP)
  }
}

export function encodeKeyRemap(s: KeyRemapSettings): string {
  return JSON.stringify(normalizeKeyRemap(s))
}

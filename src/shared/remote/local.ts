/**
 * ローカル接続（LAN）: ブラウザと PC の nagaya（中継機）が、AppSync Events を通さずに WebSocket で直接やり取りするときの決めごと。
 * 中継機が https で画面（dist-web）を配り、同じ場所の /ws で WebSocket を受ける。
 * WebSocket の上では、AppSync Events と同じ「チャンネルへの購読・発行」をまねる（中身の暗号化もそのまま）。
 *
 *   ブラウザ → 中継機: { op: 'sub', ch } / { op: 'unsub', ch } / { op: 'pub', ch, ev: [...] } / { op: 'hb' }
 *   中継機 → ブラウザ: { op: 'ev', ch, e } / { op: 'hb' } / { op: 'err', m }
 *
 * どちらも 15 秒ごとに hb（生きている知らせ）を送り、45 秒何も届かなければ切れたとみなす。
 */

export const LOCAL_WS_PATH = '/ws'
/** ローカル接続で配る config.json の中身（ブラウザはこれでローカル接続だと知る） */
export const LOCAL_SITE_CONFIG = { local: true } as const
export const LOCAL_DEFAULT_PORT = 47470
export const LOCAL_HEARTBEAT_MS = 15_000
export const LOCAL_DEAD_MS = 45_000
/** 1 回の発行に入れられる数 */
export const LOCAL_MAX_EVENTS = 10

export type LocalUp =
  | { op: 'sub'; ch: string }
  | { op: 'unsub'; ch: string }
  | { op: 'pub'; ch: string; ev: unknown[] }
  | { op: 'hb' }

export type LocalDown = { op: 'ev'; ch: string; e: unknown } | { op: 'hb' } | { op: 'err'; m: string }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

function parse(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown
    return isObj(v) ? v : null
  } catch {
    return null
  }
}

export function parseLocalUp(text: string): LocalUp | null {
  const v = parse(text)
  if (!v) return null
  if (v.op === 'hb') return { op: 'hb' }
  if (typeof v.ch !== 'string' || v.ch.length > 200) return null
  if (v.op === 'sub' || v.op === 'unsub') return { op: v.op, ch: v.ch }
  if (v.op === 'pub' && Array.isArray(v.ev) && v.ev.length > 0 && v.ev.length <= LOCAL_MAX_EVENTS) return { op: 'pub', ch: v.ch, ev: v.ev }
  return null
}

export function parseLocalDown(text: string): LocalDown | null {
  const v = parse(text)
  if (!v) return null
  if (v.op === 'hb') return { op: 'hb' }
  if (v.op === 'ev' && typeof v.ch === 'string') return { op: 'ev', ch: v.ch, e: v.e }
  if (v.op === 'err') return { op: 'err', m: String(v.m ?? '') }
  return null
}

/** config.json がローカル接続のものか */
export function isLocalSiteConfig(v: unknown): boolean {
  return isObj(v) && v.local === true
}

/** 待ち受けのポートとして使える値か */
export function isValidPort(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1024 && n <= 65535
}

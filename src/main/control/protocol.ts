/**
 * 操作の窓口（同じ PC のプログラムから、動いている nagaya を操作する通り道）の決めごと。
 * 窓口の側（server.ts）と、つなぐ側（src/cli/ctl.ts）の両方が使う。Electron にも node-pty にも依存しない。
 *
 * - 通り道: Linux・macOS は設定の場所の Unix ドメインソケット（control.sock）、Windows は名前付きパイプ
 *   （\\.\pipe\nagaya-control-<ユーザー名>-<設定の場所の指紋>）。Windows のパイプは、ほかのユーザーからも開けることがあるので、
 *   どちらでも下の合い言葉の確かめ合いをする
 * - 合い言葉（トークン）: 窓口を開くたびに作り直し、設定の場所の control.token に置く（本人だけが読める）。
 *   通り道には流さず、互いに「相手が渡した使い捨ての値」と合い言葉から作った値（HMAC）を送って、
 *   相手が合い言葉を知っていることを確かめ合う（偽の窓口にも、合い言葉を渡さない）
 * - やり取り: 1 行に 1 つの JSON（改行で区切る）
 *     窓口 → { type: 'hello', nonce, version }
 *     つなぐ側 → { type: 'auth', mac: HMAC(token, 'client:' + 窓口の nonce), nonce }
 *     窓口 → { type: 'ready', mac: HMAC(token, 'server:' + つなぐ側の nonce) }（違えば { type: 'error' } を送って切る）
 *     以降: つなぐ側 → { id, method, params } / 窓口 → { id, result } か { id, error }
 *           watch を呼んだ後は、窓口 → { type: 'event', event } が届き続ける
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { userInfo } from 'node:os'
import { join } from 'node:path'

/** 窓口とつなぐ側で、やり取りの形が合っているか（形を変えたら上げる） */
export const CONTROL_PROTOCOL = 1

export const TOKEN_FILE = 'control.token'

/** Unix ドメインソケットのパスの長さの上限（Linux は 107、macOS は 103 バイト） */
const UNIX_PATH_MAX = 100

/** 設定の場所の指紋（パイプの名前などに使う） */
function fingerprint(dataDir: string, platform: NodeJS.Platform): string {
  const key = platform === 'win32' ? dataDir.toLowerCase() : dataDir
  return createHash('sha256').update(key).digest('hex').slice(0, 16)
}

/** 窓口の通り道（設定の場所ごとに 1 つ） */
export function controlPath(dataDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') {
    // パイプの名前は PC 全体で 1 つの空間なので、ユーザー名と設定の場所の指紋を入れる
    let user = 'user'
    try {
      user = userInfo().username.replace(/[^A-Za-z0-9_.-]/g, '_') || user
    } catch {
      // ユーザー名が取れなくても、設定の場所の指紋で分かれる
    }
    return `\\\\.\\pipe\\nagaya-control-${user}-${fingerprint(dataDir, platform)}`
  }
  const p = join(dataDir, 'control.sock')
  if (Buffer.byteLength(p) <= UNIX_PATH_MAX) return p
  // 設定の場所が深すぎて入らないときは、実行時のフォルダーに置く（中身は合い言葉で守る）
  const base = process.env.XDG_RUNTIME_DIR || '/tmp'
  return join(base, `nagaya-control-${process.getuid?.() ?? 'u'}-${fingerprint(dataDir, platform)}.sock`)
}

export function newSecret(): string {
  return randomBytes(32).toString('hex')
}

export function mac(token: string, role: 'client' | 'server', nonce: string): string {
  return createHmac('sha256', token).update(`${role}:${nonce}`).digest('hex')
}

/** 値が合っているか（かかる時間で中身が分からないように比べる） */
export function sameMac(a: unknown, b: string): boolean {
  if (typeof a !== 'string') return false
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/** 1 行に 1 つの JSON を読む（途中で切れて届いた分は、次に届くまで持っておく） */
export class LineReader {
  private buf = ''

  constructor(
    private readonly onMessage: (msg: unknown) => void,
    /** 1 行がこれより長ければ、おかしな相手とみなす */
    private readonly maxLine = 4 * 1024 * 1024,
  ) {}

  push(chunk: Buffer | string): void {
    this.buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      this.onMessage(JSON.parse(line))
    }
    if (this.buf.length > this.maxLine) throw new Error('1 行が長すぎます')
  }
}

export const encode = (msg: unknown): string => `${JSON.stringify(msg)}\n`

/** 状態の名前（CLI で使う英語の名前） */
export const AGENT_STATES = ['working', 'blocked', 'idle', 'unknown'] as const

/** 状態の変化などの知らせ（watch で届く） */
export type ControlEvent =
  | { type: 'state'; session: string; tab: string; state: string }
  | { type: 'conn'; session: string; tab: string; conn: string; exitCode?: number }
  | { type: 'session-added'; session: string; name: string }
  | { type: 'session-removed'; session: string; name: string; reason: 'request' | 'exit' | 'expired' | 'other' }

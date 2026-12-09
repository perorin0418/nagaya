/**
 * PC の nagaya とブラウザのあいだの暗号化（AWS の AppSync Events の中でも、中身を読まれず、偽装もされないように）。
 * PC とブラウザの両方で使う（どちらも WebCrypto の crypto.subtle）。
 *
 * - 鍵: 合言葉から PBKDF2（SHA-256、60 万回）で作る AES-256 の鍵。ソルトは PC ごとの乱数（ロビーの名乗りで配る）
 * - 暗号化: AES-256-GCM。暗号化と改ざんの検出を一度に行うので、鍵を持たない人が作ったメッセージは開けずに捨てられる。
 *   チャンネルの名前を付き添いのデータ（AAD）として検証に含め、別のチャンネルへの付け替えも検出する
 * - 同じものの送り直し: 中身に時刻を入れ、古すぎるもの・先すぎるものは捨てる
 *   （キー入力の連番・呼び出しの ID による重複の除去と合わせて防ぐ）
 */

/** 合言葉から鍵を作るときの繰り返しの回数（総当たりを遅らせる） */
export const KDF_ITERATIONS = 600_000
/** 時刻のずれをどこまで認めるか（これより古い・先のものは捨てる） */
export const MAX_SKEW_MS = 2 * 60_000

const enc = new TextEncoder()
const dec = new TextDecoder()

// ---- base64url ----

export function toB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromB64(s: string): Uint8Array {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function random(n: number): Uint8Array {
  const a = new Uint8Array(n)
  crypto.getRandomValues(a)
  return a
}

/** PC ごとのソルト（base64url） */
export function newSalt(): string {
  return toB64(random(16))
}

// ---- 鍵 ----

/** 合言葉とソルトから AES-256-GCM の鍵を作る（取り出せない鍵にする） */
export async function deriveKey(passphrase: string, salt: string, iterations = KDF_ITERATIONS): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase.normalize('NFC')), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(salt) as BufferSource, iterations },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

// ---- 暗号化 ----

/** 暗号化したメッセージ（AppSync Events には、これを JSON にして流す） */
export interface Envelope {
  t: 'e'
  /** IV（base64url） */
  i: string
  /** 暗号文（base64url） */
  d: string
}

export function isEnvelope(v: unknown): v is Envelope {
  const o = v as Partial<Envelope> | null
  return !!o && o.t === 'e' && typeof o.i === 'string' && typeof o.d === 'string'
}

/** obj を暗号化する（aad: 検証に含める文字列。チャンネルの名前など） */
export async function seal(key: CryptoKey, aad: string, obj: unknown): Promise<Envelope> {
  const iv = random(12)
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: iv as BufferSource, additionalData: enc.encode(aad) as BufferSource },
    key,
    enc.encode(JSON.stringify(obj)) as BufferSource,
  )
  return { t: 'e', i: toB64(iv), d: toB64(new Uint8Array(data)) }
}

/** 開く。鍵・aad が違う、改ざんされているなら null */
export async function open(key: CryptoKey, aad: string, env: Envelope): Promise<unknown> {
  try {
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: fromB64(env.i) as BufferSource, additionalData: enc.encode(aad) as BufferSource },
      key,
      fromB64(env.d) as BufferSource,
    )
    return JSON.parse(dec.decode(data))
  } catch {
    return null
  }
}

// ---- 合言葉の確かめ ----

const CHECK_TEXT = 'nagaya-key-check'
const checkAad = (pcId: string): string => `check:${pcId}`

/** 合言葉が合っているかを確かめる値（PC がロビーの名乗りに入れる） */
export function makeCheck(key: CryptoKey, pcId: string): Promise<Envelope> {
  return seal(key, checkAad(pcId), CHECK_TEXT)
}

/** 鍵で確かめの値を開けるか（合言葉が合っているか） */
export async function verifyCheck(key: CryptoKey, pcId: string, check: Envelope): Promise<boolean> {
  return (await open(key, checkAad(pcId), check)) === CHECK_TEXT
}

// ---- 送受信の口を包む ----

export interface PubSubLike {
  subscribe(channel: string, handler: (event: unknown) => void): () => void
  publish(channel: string, events: unknown[]): Promise<void>
}

export interface SecureOptions {
  /** 暗号化するチャンネルか（PC ごとの up・down。ロビーはそのまま） */
  secure(channel: string): boolean
  now?: () => number
  /** 開けなかったもの（鍵が違う・改ざん・古すぎる）を捨てたとき */
  onReject?: (channel: string, reason: string) => void
}

/**
 * 送受信の口を包み、secure なチャンネルだけ暗号化して送り、開いて渡す。
 * 受け取ったものは、届いた順に開いて渡す（開くのは非同期なので、順番が入れ替わらないように一つずつ）
 */
export function securePubSub(inner: PubSubLike, key: CryptoKey, opts: SecureOptions): PubSubLike {
  const now = opts.now ?? Date.now
  return {
    publish: async (channel, events) => {
      if (!opts.secure(channel)) return inner.publish(channel, events)
      const t = now()
      const sealed = await Promise.all(events.map((e) => seal(key, channel, { m: e, ts: t })))
      return inner.publish(channel, sealed)
    },
    subscribe: (channel, handler) => {
      if (!opts.secure(channel)) return inner.subscribe(channel, handler)
      let chain: Promise<void> = Promise.resolve()
      return inner.subscribe(channel, (raw) => {
        chain = chain.then(async () => {
          let env: unknown = raw
          if (typeof raw === 'string') {
            try {
              env = JSON.parse(raw)
            } catch {
              env = null
            }
          }
          if (!isEnvelope(env)) return opts.onReject?.(channel, '暗号化されていません')
          const inner = (await open(key, channel, env)) as { m?: unknown; ts?: unknown } | null
          if (!inner || typeof inner.ts !== 'number') return opts.onReject?.(channel, '開けません（合言葉が違うか、改ざんされています）')
          if (Math.abs(now() - inner.ts) > MAX_SKEW_MS) return opts.onReject?.(channel, '時刻が離れすぎています')
          try {
            handler(inner.m)
          } catch {
            // 1 件の処理の失敗で、ほかを止めない
          }
        })
      })
    },
  }
}

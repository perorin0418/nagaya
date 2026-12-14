/**
 * 宅配ボックスの暗号化（koya の nagaya-box とブラウザの両方で使う。どちらも WebCrypto の crypto.subtle）。
 * 設計は docs/takuhai-box.md。
 *
 * - 引換券: `<受け取り番号 6 文字>-<秘密 26 文字>`（Crockford の Base32）。送る側がファイルごとに作る
 * - 鍵: HKDF-SHA256 で、秘密から AES-256-GCM の鍵を作る（salt は受け取り番号）。秘密は十分に長い乱数なので、計算を重くはしない
 * - ファイル: CHUNK_SIZE ずつの塊に分け、塊ごとに AES-256-GCM で暗号化する。
 *   IV は塊の番号（鍵がファイルごとに違うので重ならない）。付き添いのデータ（AAD）に「塊の番号」と「最後の塊か」を入れ、
 *   塊の入れ替え・抜き取り・途中で切ることを、復号のときに検出する
 * - 付帯情報（ファイル名・大きさなど）も同じ鍵で暗号化して、別のオブジェクトに置く
 */

/** 平文の塊の大きさ（S3 の分割アップロードの 1 部分にする。部分は最後を除いて 5 MiB 以上が要る） */
export const CHUNK_SIZE = 8 * 1024 * 1024
/** AES-GCM の検査の値（タグ）の大きさ */
export const TAG_SIZE = 16
const VERSION = 1

// ---- Crockford の Base32 ----

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/** バイト列を Base32 にする（先頭から 5 ビットずつ。端数のビットは 0 で埋める） */
export function toBase32(bytes: Uint8Array): string {
  let out = ''
  let buf = 0
  let bits = 0
  for (const b of bytes) {
    buf = (buf << 8) | b
    bits += 8
    while (bits >= 5) {
      out += ALPHABET[(buf >>> (bits - 5)) & 31]
      bits -= 5
    }
    buf &= (1 << bits) - 1
  }
  if (bits > 0) out += ALPHABET[(buf << (5 - bits)) & 31]
  return out
}

/** Base32 をバイト列に戻す（n バイト。読み違えやすい文字は寄せる: O→0、I・L→1） */
export function fromBase32(s: string, n: number): Uint8Array | null {
  const out = new Uint8Array(n)
  let buf = 0
  let bits = 0
  let i = 0
  for (const ch of normalizeBase32(s)) {
    const v = ALPHABET.indexOf(ch)
    if (v < 0) return null
    buf = (buf << 5) | v
    bits += 5
    if (bits >= 8) {
      if (i >= n) return null
      out[i++] = (buf >>> (bits - 8)) & 0xff
      bits -= 8
    }
    buf &= (1 << bits) - 1
  }
  return i === n ? out : null
}

function normalizeBase32(s: string): string {
  return s.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1')
}

function random(n: number): Uint8Array {
  const a = new Uint8Array(n)
  crypto.getRandomValues(a)
  return a
}

// ---- 引換券 ----

/** 受け取り番号の文字数（30 ビット） */
const NUMBER_LEN = 6
/** 秘密のバイト数（128 ビット。Base32 で 26 文字） */
const SECRET_BYTES = 16
const SECRET_LEN = 26

export interface Ticket {
  /** 受け取り番号（S3 の置き場所の名前になる。大文字の Base32） */
  number: string
  /** 秘密（S3 には置かない） */
  secret: Uint8Array
}

export function newTicket(): Ticket {
  return { number: toBase32(random(4)).slice(0, NUMBER_LEN), secret: random(SECRET_BYTES) }
}

export function formatTicket(t: Ticket): string {
  return `${t.number}-${toBase32(t.secret)}`
}

/**
 * 引換券を読む。区切りや空白・大文字小文字の違い、読み違えやすい文字（O と 0、I・L と 1）は気にしない。
 * 形が違えば null
 */
export function parseTicket(s: string): Ticket | null {
  const chars = normalizeBase32(s.replace(/[^0-9A-Za-z]/g, ''))
  if (chars.length !== NUMBER_LEN + SECRET_LEN) return null
  const number = chars.slice(0, NUMBER_LEN)
  if ([...number].some((c) => !ALPHABET.includes(c))) return null
  const secret = fromBase32(chars.slice(NUMBER_LEN), SECRET_BYTES)
  return secret ? { number, secret } : null
}

/**
 * 貼られた文字から引換券の部分を取り出す（見つからなければそのまま返す）。
 * 端末の「引換券: XXXXXX-…」の行や「nagaya-box pickup XXXXXX-…」のコマンドごと貼られても読めるように
 */
export function extractTicket(text: string): string {
  const m = /[0-9A-Za-z]{6}-[0-9A-Za-z]{26}/.exec(text)
  return m ? m[0] : text
}

/**
 * 文の中の引換券を、出てくる順にすべて探す（端末の引換券をクリックできるようにするため）。
 * 前後に英数字やパス・URL の一部になる文字（`/` `.` `-` `_`）が続くものは、別の文字列の一部とみなして除く
 * （後ろの `.` は、文の終わりの句点として許す。`.` の後に英数字が続くときだけ除く）
 */
export function findTickets(text: string): { index: number; ticket: string }[] {
  const found: { index: number; ticket: string }[] = []
  for (const m of text.matchAll(/(?<![0-9A-Za-z/._-])[0-9A-Za-z]{6}-[0-9A-Za-z]{26}(?![0-9A-Za-z/_-]|\.[0-9A-Za-z])/g)) {
    if (parseTicket(m[0])) found.push({ index: m.index, ticket: m[0] })
  }
  return found
}

// ---- 鍵 ----

const enc = new TextEncoder()
const dec = new TextDecoder()

export async function ticketKey(t: Ticket): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', t.secret as BufferSource, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: enc.encode(`nagaya-box:${t.number}`) as BufferSource, info: enc.encode(`nagaya-box v${VERSION}`) as BufferSource },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

// ---- 塊 ----

/** 塊の数（0 バイトのファイルでも、空の塊を 1 つ送る） */
export function chunkCount(size: number): number {
  return Math.max(1, Math.ceil(size / CHUNK_SIZE))
}

/** 暗号化した塊 index の、暗号文の中での位置と長さ */
export function chunkRange(index: number, size: number): { offset: number; length: number } {
  const start = index * CHUNK_SIZE
  const plain = Math.min(CHUNK_SIZE, size - start)
  return { offset: index * (CHUNK_SIZE + TAG_SIZE), length: Math.max(0, plain) + TAG_SIZE }
}

/** 暗号文全体の大きさ */
export function sealedSize(size: number): number {
  const n = chunkCount(size)
  return size + n * TAG_SIZE
}

function chunkIv(index: number): Uint8Array {
  const iv = new Uint8Array(12)
  new DataView(iv.buffer).setUint32(8, index)
  // 付帯情報（IV の先頭が 1）と重ならないように、塊は先頭を 0 にしておく
  return iv
}

function chunkAad(index: number, last: boolean): Uint8Array {
  return enc.encode(`nagaya-box v${VERSION} chunk ${index} ${last ? 'last' : 'more'}`)
}

export async function sealChunk(key: CryptoKey, index: number, last: boolean, plain: Uint8Array): Promise<Uint8Array> {
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: chunkIv(index) as BufferSource, additionalData: chunkAad(index, last) as BufferSource },
    key,
    plain as BufferSource,
  )
  return new Uint8Array(data)
}

/** 塊を復号する。引換券が違う・壊れている・入れ替えられているときは BoxCryptoError */
export async function openChunk(key: CryptoKey, index: number, last: boolean, sealed: Uint8Array): Promise<Uint8Array> {
  try {
    const data = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: chunkIv(index) as BufferSource, additionalData: chunkAad(index, last) as BufferSource },
      key,
      sealed as BufferSource,
    )
    return new Uint8Array(data)
  } catch {
    throw new BoxCryptoError('ファイルの中身を復号できません（壊れているか、途中で書き換えられています）')
  }
}

// ---- 付帯情報 ----

export interface BoxMeta {
  /** ファイル名（パスを含まない） */
  name: string
  /** 平文の大きさ（バイト） */
  size: number
  /** 送った時刻（ミリ秒） */
  at: number
  /** 送り主（koya のコンテナの名前など。空でもよい） */
  from: string
}

const META_IV = (() => {
  const iv = new Uint8Array(12)
  iv[0] = 1
  return iv
})()
const META_AAD = enc.encode(`nagaya-box v${VERSION} meta`)

export class BoxCryptoError extends Error {}

export async function sealMeta(key: CryptoKey, meta: BoxMeta): Promise<Uint8Array> {
  const body = enc.encode(JSON.stringify({ v: VERSION, chunk: CHUNK_SIZE, ...meta }))
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: META_IV as BufferSource, additionalData: META_AAD as BufferSource }, key, body as BufferSource)
  return new Uint8Array(data)
}

/** 付帯情報を復号する。引換券が違うときは BoxCryptoError */
export async function openMeta(key: CryptoKey, sealed: Uint8Array): Promise<BoxMeta> {
  let raw: unknown
  try {
    const data = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: META_IV as BufferSource, additionalData: META_AAD as BufferSource }, key, sealed as BufferSource)
    raw = JSON.parse(dec.decode(data))
  } catch {
    throw new BoxCryptoError('引換券が違います')
  }
  const o = (raw ?? {}) as Record<string, unknown>
  if (o.v !== VERSION || o.chunk !== CHUNK_SIZE) throw new BoxCryptoError('この版では読めない形式です。nagaya を新しくしてください')
  if (typeof o.name !== 'string' || typeof o.size !== 'number' || !Number.isSafeInteger(o.size) || o.size < 0) {
    throw new BoxCryptoError('付帯情報の形が違います')
  }
  return {
    name: safeName(o.name),
    size: o.size,
    at: typeof o.at === 'number' ? o.at : 0,
    from: typeof o.from === 'string' ? o.from : '',
  }
}

/** 保存に使えるファイル名にする（パスの区切りや制御文字を除く） */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? ''
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim()
  return cleaned === '' || cleaned === '.' || cleaned === '..' ? 'file' : cleaned.slice(0, 200)
}

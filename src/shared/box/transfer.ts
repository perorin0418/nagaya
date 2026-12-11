/**
 * 宅配ボックスの送る・受け取る（koya の nagaya-box とブラウザの両方で使う）。
 * S3 の置き方:
 *   box/<受け取り番号>/meta  暗号化した付帯情報
 *   box/<受け取り番号>/data  暗号化したファイル（塊を並べたもの。塊 1 つが分割アップロードの 1 部分）
 */
import { AwsError, type S3Client } from './aws'
import {
  BoxCryptoError,
  chunkCount,
  chunkRange,
  CHUNK_SIZE,
  formatTicket,
  newTicket,
  openChunk,
  openMeta,
  parseTicket,
  sealChunk,
  sealMeta,
  ticketKey,
  type BoxMeta,
  type Ticket,
} from './crypto'

export const BOX_PREFIX = 'box/'
export const metaKey = (number: string): string => `${BOX_PREFIX}${number}/meta`
export const dataKey = (number: string): string => `${BOX_PREFIX}${number}/data`

/** 送るファイル（ブラウザの File、Node のファイルの両方をこの形にして渡す） */
export interface Source {
  size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

/** 受け取ったものの書き出し先（先頭から順に呼ぶ） */
export interface Sink {
  write(chunk: Uint8Array): Promise<void>
}

/** done・total はバイト */
export type Progress = (done: number, total: number) => void

export class BoxError extends Error {}

/** 受け取り番号がかぶったときに、作り直す回数 */
const MAX_TICKET_TRIES = 5

/** ファイルを暗号化して上げ、引換券を返す */
export async function send(s3: S3Client, source: Source, info: { name: string; from: string }, onProgress?: Progress): Promise<string> {
  const meta: BoxMeta = { name: info.name, size: source.size, at: Date.now(), from: info.from }
  let ticket: Ticket | null = null
  let key: CryptoKey | null = null
  for (let i = 0; i < MAX_TICKET_TRIES && !ticket; i++) {
    const t = newTicket()
    const k = await ticketKey(t)
    try {
      // 先に付帯情報を置いて、受け取り番号を取る（同じ番号がすでにあれば 412 で失敗する）
      await s3.put(metaKey(t.number), await sealMeta(k, meta), { ifNoneMatch: true })
      ticket = t
      key = k
    } catch (e) {
      if (!(e instanceof AwsError && (e.status === 412 || e.status === 409))) throw e
    }
  }
  if (!ticket || !key) throw new BoxError('受け取り番号を決められません。やり直してください')

  const n = chunkCount(source.size)
  const uploadId = await s3.createMultipart(dataKey(ticket.number))
  try {
    const etags: string[] = []
    for (let i = 0; i < n; i++) {
      const offset = i * CHUNK_SIZE
      const plain = await source.read(offset, Math.min(CHUNK_SIZE, source.size - offset))
      const sealed = await sealChunk(key, i, i === n - 1, plain)
      etags.push(await s3.uploadPart(dataKey(ticket.number), uploadId, i + 1, sealed))
      onProgress?.(Math.min(source.size, offset + CHUNK_SIZE), source.size)
    }
    await s3.completeMultipart(dataKey(ticket.number), uploadId, etags, { ifNoneMatch: true })
  } catch (e) {
    await s3.abortMultipart(dataKey(ticket.number), uploadId).catch(() => undefined)
    throw e
  }
  return formatTicket(ticket)
}

export interface Parcel {
  ticket: Ticket
  key: CryptoKey
  meta: BoxMeta
}

/** 見つからない（権限で一覧を許していないと、ないものは 403 になる） */
function notFound(e: unknown): boolean {
  return e instanceof AwsError && (e.status === 403 || e.status === 404)
}

/** 引換券で付帯情報を取って開く（ファイル名と大きさが分かる） */
export async function peek(s3: S3Client, ticketText: string): Promise<Parcel> {
  const ticket = parseTicket(ticketText)
  if (!ticket) throw new BoxError('引換券の形が違います（「XXXXXX-」に続けて 26 文字）')
  const key = await ticketKey(ticket)
  let sealed: Uint8Array
  try {
    sealed = await s3.get(metaKey(ticket.number))
  } catch (e) {
    if (notFound(e)) throw new BoxError('荷物が見つかりません（受け取り番号が違うか、期限が過ぎて消えました）')
    throw e
  }
  const meta = await openMeta(key, sealed)
  return { ticket, key, meta }
}

/** 中身を取って復号し、sink に順に書く */
export async function receive(s3: S3Client, parcel: Parcel, sink: Sink, onProgress?: Progress): Promise<void> {
  const { ticket, key, meta } = parcel
  const n = chunkCount(meta.size)
  for (let i = 0; i < n; i++) {
    const range = chunkRange(i, meta.size)
    let sealed: Uint8Array
    try {
      sealed = await s3.get(dataKey(ticket.number), range)
    } catch (e) {
      if (notFound(e)) throw new BoxError('中身がまだありません（送っている途中か、送るのに失敗しました）')
      if (e instanceof AwsError && e.status === 416) throw new BoxError('中身が短すぎます（壊れています）')
      throw e
    }
    if (sealed.length !== range.length) throw new BoxCryptoError('中身の長さが合いません（壊れています）')
    await sink.write(await openChunk(key, i, i === n - 1, sealed))
    onProgress?.(Math.min(meta.size, (i + 1) * CHUNK_SIZE), meta.size)
  }
}

// ---- 一覧（人のロールだけが使える） ----

export interface BoxEntry {
  number: string
  /** 暗号文の大きさ（中身がまだなければ null） */
  size: number | null
  /** 置いた時刻（ミリ秒） */
  at: number
}

export async function listBox(s3: S3Client): Promise<BoxEntry[]> {
  const byNumber = new Map<string, BoxEntry>()
  for (const o of await s3.list(BOX_PREFIX)) {
    const m = /^box\/([0-9A-Z]+)\/(meta|data)$/.exec(o.key)
    if (!m) continue
    const e = byNumber.get(m[1]) ?? { number: m[1], size: null, at: o.lastModified }
    if (m[2] === 'data') e.size = o.size
    e.at = Math.min(e.at, o.lastModified)
    byNumber.set(m[1], e)
  }
  return [...byNumber.values()].sort((a, b) => b.at - a.at)
}

export async function removeParcel(s3: S3Client, number: string): Promise<void> {
  await s3.delete(dataKey(number))
  await s3.delete(metaKey(number))
}

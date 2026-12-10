/**
 * WebSocket（RFC 6455）の、待ち受ける側の最小限の実装（依存を増やさないため自前）。
 * テキストのメッセージだけを扱う（バイナリは閉じる）。分割されたフレーム・ping・close に応える。
 */
import { createHash } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

/** 受け取る 1 メッセージの大きさの上限（バイト） */
export const MAX_MESSAGE_BYTES = 2 * 1024 * 1024
/** 送れずに溜まった量がこれを超えたら、相手が遅すぎるとみなして切る */
export const MAX_BUFFERED_BYTES = 8 * 1024 * 1024

export function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64')
}

export interface UpgradeCheck {
  /** 受け付ける Origin か（ブラウザ以外は Origin を付けないことがある） */
  origin(origin: string | undefined, host: string | undefined): boolean
}

/**
 * HTTP の upgrade の要求に応えて WebSocket にする。受け付けないときは 4xx を返して null
 */
export function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, check: UpgradeCheck): WsConn | null {
  const reject = (code: number, text: string): null => {
    socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
    return null
  }
  const key = req.headers['sec-websocket-key']
  if (req.method !== 'GET' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof key !== 'string') {
    return reject(400, 'Bad Request')
  }
  if (req.headers['sec-websocket-version'] !== '13') return reject(426, 'Upgrade Required')
  if (!check.origin(req.headers.origin, req.headers.host)) return reject(403, 'Forbidden')
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' + `Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`,
  )
  const conn = new WsConn(socket)
  if (head.length > 0) conn.feed(head)
  return conn
}

/** フレームを作る（待ち受ける側からはマスクしない） */
export function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length
  let header: Buffer
  if (n < 126) {
    header = Buffer.from([0x80 | opcode, n])
  } else if (n < 0x10000) {
    header = Buffer.alloc(4)
    header[0] = 0x80 | opcode
    header[1] = 126
    header.writeUInt16BE(n, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(n), 2)
  }
  return Buffer.concat([header, payload])
}

export class WsConn {
  onmessage: ((text: string) => void) | null = null
  onclose: (() => void) | null = null
  private buf: Buffer = Buffer.alloc(0)
  private parts: Buffer[] = []
  private partsLen = 0
  private closed = false

  constructor(private readonly socket: Duplex) {
    socket.on('data', (d: Buffer) => this.feed(d))
    socket.on('close', () => this.finish())
    socket.on('end', () => this.finish())
    socket.on('error', () => this.finish())
  }

  get isOpen(): boolean {
    return !this.closed
  }

  /** テキストを送る。溜まりすぎていたら切る */
  send(text: string): void {
    if (this.closed) return
    const s = this.socket as Duplex & { writableLength?: number }
    if ((s.writableLength ?? 0) > MAX_BUFFERED_BYTES) {
      this.close(1008, 'too slow')
      return
    }
    this.socket.write(frame(0x1, Buffer.from(text, 'utf8')))
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return
    const body = Buffer.alloc(2 + Buffer.byteLength(reason))
    body.writeUInt16BE(code, 0)
    body.write(reason, 2)
    try {
      this.socket.write(frame(0x8, body))
    } catch {
      // 書けなくても閉じる
    }
    this.socket.end()
    // 相手が閉じなくても、少し待って切る
    setTimeout(() => this.socket.destroy(), 1000).unref?.()
    this.finish()
  }

  private finish(): void {
    if (this.closed) return
    this.closed = true
    this.buf = Buffer.alloc(0)
    this.parts = []
    this.onclose?.()
  }

  /** 届いたバイト列（テストからも呼ぶ） */
  feed(d: Buffer): void {
    if (this.closed) return
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d
    for (;;) {
      if (this.buf.length < 2) return
      const b0 = this.buf[0]
      const b1 = this.buf[1]
      const fin = (b0 & 0x80) !== 0
      const opcode = b0 & 0x0f
      const masked = (b1 & 0x80) !== 0
      let n = b1 & 0x7f
      let off = 2
      if (n === 126) {
        if (this.buf.length < 4) return
        n = this.buf.readUInt16BE(2)
        off = 4
      } else if (n === 127) {
        if (this.buf.length < 10) return
        const big = this.buf.readBigUInt64BE(2)
        if (big > BigInt(MAX_MESSAGE_BYTES)) return this.close(1009, 'too big')
        n = Number(big)
        off = 10
      }
      // ブラウザからのフレームは必ずマスクされている
      if (!masked || (b0 & 0x70) !== 0) return this.close(1002, 'protocol error')
      if (n > MAX_MESSAGE_BYTES) return this.close(1009, 'too big')
      if (this.buf.length < off + 4 + n) return
      const mask = this.buf.subarray(off, off + 4)
      const payload = Buffer.from(this.buf.subarray(off + 4, off + 4 + n))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      this.buf = this.buf.subarray(off + 4 + n)
      if (!this.handle(fin, opcode, payload)) return
    }
  }

  /** 1 フレームを処理する（続けて読むなら true） */
  private handle(fin: boolean, opcode: number, payload: Buffer): boolean {
    if (opcode >= 0x8) {
      // 制御フレームは分割されず、125 バイトまで
      if (!fin || payload.length > 125) {
        this.close(1002, 'protocol error')
        return false
      }
      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000
        this.close(code === 1005 || code === 1006 ? 1000 : code)
        return false
      }
      if (opcode === 0x9) this.socket.write(frame(0xa, payload))
      return true
    }
    if (opcode === 0x2) {
      this.close(1003, 'text only')
      return false
    }
    if (opcode === 0x1) {
      if (this.parts.length > 0) {
        this.close(1002, 'protocol error')
        return false
      }
    } else if (opcode !== 0x0 || this.parts.length === 0) {
      this.close(1002, 'protocol error')
      return false
    }
    this.parts.push(payload)
    this.partsLen += payload.length
    if (this.partsLen > MAX_MESSAGE_BYTES) {
      this.close(1009, 'too big')
      return false
    }
    if (!fin) return true
    const text = Buffer.concat(this.parts).toString('utf8')
    this.parts = []
    this.partsLen = 0
    try {
      this.onmessage?.(text)
    } catch {
      // 1 件の処理の失敗で、接続を止めない
    }
    return !this.closed
  }
}

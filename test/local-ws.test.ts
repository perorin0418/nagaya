import { EventEmitter } from 'node:events'
import { describe, expect, test } from 'vitest'
import { acceptKey, frame, MAX_MESSAGE_BYTES, WsConn } from '../src/main/local/ws'

/** テスト用のソケット（書いたものを記録する） */
class FakeSocket extends EventEmitter {
  written: Buffer[] = []
  ended = false
  destroyed = false
  writableLength = 0
  write(b: Buffer | string): boolean {
    this.written.push(Buffer.isBuffer(b) ? b : Buffer.from(b))
    return true
  }
  end(): void {
    this.ended = true
  }
  destroy(): void {
    this.destroyed = true
  }
}

/** ブラウザが送るフレーム（マスクする） */
function clientFrame(opcode: number, payload: Buffer, fin = true): Buffer {
  const mask = Buffer.from([1, 2, 3, 4])
  const n = payload.length
  const head = n < 126 ? Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | n]) : Buffer.alloc(4)
  if (n >= 126) {
    head[0] = (fin ? 0x80 : 0) | opcode
    head[1] = 0x80 | 126
    head.writeUInt16BE(n, 2)
  }
  const body = Buffer.from(payload)
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3]
  return Buffer.concat([head, mask, body])
}

function setup() {
  const sock = new FakeSocket()
  const conn = new WsConn(sock as never)
  const got: string[] = []
  let closed = 0
  conn.onmessage = (t) => got.push(t)
  conn.onclose = () => closed++
  return { sock, conn, got, closed: () => closed }
}

describe('WebSocket（待ち受ける側）', () => {
  test('Sec-WebSocket-Accept は RFC 6455 の例と同じ', () => {
    expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=')
  })

  test('マスクされたテキストを読み、細切れに届いても組み立てる', () => {
    const { conn, got } = setup()
    const f = Buffer.concat([clientFrame(1, Buffer.from('こんにちは')), clientFrame(1, Buffer.from('x'.repeat(300)))])
    for (let i = 0; i < f.length; i += 7) conn.feed(f.subarray(i, i + 7))
    expect(got).toEqual(['こんにちは', 'x'.repeat(300)])
  })

  test('分割されたメッセージ（継続フレーム）をつなぐ。間の ping には pong を返す', () => {
    const { conn, got, sock } = setup()
    conn.feed(clientFrame(1, Buffer.from('ab'), false))
    conn.feed(clientFrame(9, Buffer.from('p')))
    conn.feed(clientFrame(0, Buffer.from('cd'), true))
    expect(got).toEqual(['abcd'])
    expect(sock.written[0]).toEqual(frame(0xa, Buffer.from('p')))
  })

  test('マスクのないフレーム・バイナリは閉じる', () => {
    const a = setup()
    a.conn.feed(frame(1, Buffer.from('x')))
    expect(a.closed()).toBe(1)
    expect(a.sock.ended).toBe(true)
    const b = setup()
    b.conn.feed(clientFrame(2, Buffer.from('x')))
    expect(b.closed()).toBe(1)
    expect(b.got).toEqual([])
  })

  test('大きすぎるものは閉じる（1009）', () => {
    const { conn, sock, closed } = setup()
    const head = Buffer.alloc(10)
    head[0] = 0x81
    head[1] = 0x80 | 127
    head.writeBigUInt64BE(BigInt(MAX_MESSAGE_BYTES + 1), 2)
    conn.feed(head)
    expect(closed()).toBe(1)
    expect(sock.written.at(-1)!.subarray(2, 4).readUInt16BE(0)).toBe(1009)
  })

  test('相手の close に close で応える。送ったものは 1 フレームのテキスト', () => {
    const { conn, sock, closed } = setup()
    conn.send('あ')
    expect(sock.written[0]).toEqual(frame(1, Buffer.from('あ')))
    const body = Buffer.alloc(2)
    body.writeUInt16BE(1000, 0)
    conn.feed(clientFrame(8, body))
    expect(closed()).toBe(1)
    expect(sock.written.at(-1)![0]).toBe(0x88)
    conn.send('もう送らない')
    expect(sock.written.length).toBe(2)
  })

  test('送れずに溜まりすぎたら切る', () => {
    const { conn, sock, closed } = setup()
    sock.writableLength = 100 * 1024 * 1024
    conn.send('x')
    expect(closed()).toBe(1)
  })

  test('長さ 126〜65535 は 2 バイトの長さで送る', () => {
    const f = frame(1, Buffer.alloc(1000))
    expect(f[1]).toBe(126)
    expect(f.readUInt16BE(2)).toBe(1000)
    const g = frame(1, Buffer.alloc(70_000))
    expect(g[1]).toBe(127)
    expect(Number(g.readBigUInt64BE(2))).toBe(70_000)
  })
})

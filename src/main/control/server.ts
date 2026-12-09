/**
 * 操作の窓口の、待ち受ける側。決めごとは protocol.ts。
 * 窓口を開くたびに合い言葉を作り直し、設定の場所の control.token に置く（本人だけが読める）。
 */
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { join } from 'node:path'
import { ControlError, type ControlApi } from './api'
import { CONTROL_PROTOCOL, controlPath, encode, LineReader, mac, newSecret, sameMac, TOKEN_FILE, type ControlEvent } from './protocol'

export interface ControlServerOptions {
  dataDir: string
  api: ControlApi
  /** 状態の変化などを受け取る（やめる関数を返す） */
  subscribe(cb: (e: ControlEvent) => void): () => void
  version: string
  log(msg: string): void
  platform?: NodeJS.Platform
}

/** 合い言葉の確かめ合いを待つ時間 */
const AUTH_TIMEOUT_MS = 5000

export class ControlServer {
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()
  private token = ''
  private stopped = false
  readonly path: string
  private readonly tokenFile: string
  private readonly platform: NodeJS.Platform

  constructor(private readonly o: ControlServerOptions) {
    this.platform = o.platform ?? process.platform
    this.path = controlPath(o.dataDir, this.platform)
    this.tokenFile = join(o.dataDir, TOKEN_FILE)
  }

  /** 待ち受けを始める（ほかの nagaya が同じ設定の場所で開いていれば、開かない） */
  async start(): Promise<boolean> {
    if (this.server) return true
    // ほかの nagaya が使っていれば開かない（合い言葉のファイルも書き換えない）
    if (await alive(this.path)) {
      this.o.log(`操作の窓口は、ほかの nagaya が開いています（${this.path}）`)
      return false
    }
    if (this.platform !== 'win32' && existsSync(this.path)) {
      // 前に落ちたときのソケットが残っていれば消す
      try {
        unlinkSync(this.path)
      } catch {
        /* 消せなければ、次の listen で分かる */
      }
    }
    this.token = newSecret()
    mkdirSync(this.o.dataDir, { recursive: true })
    writeFileSync(this.tokenFile, `${this.token}\n`, { encoding: 'utf8', mode: 0o600 })
    try {
      chmodSync(this.tokenFile, 0o600) // 前からあったファイルにも
    } catch {
      /* Windows では効かない（ユーザーのフォルダーの権限で守る） */
    }
    const server = createServer((s) => this.accept(s))
    const ok = await new Promise<boolean>((resolve) => {
      server.once('error', (e) => {
        this.o.log(`操作の窓口を開けませんでした（${this.path}）: ${(e as Error).message}`)
        resolve(false)
      })
      server.listen(this.path, () => resolve(true))
    })
    if (!ok) return false
    this.server = server
    if (this.stopped) {
      // 開いているあいだに終わることになった
      this.stopped = false
      this.stop()
      return false
    }
    if (this.platform !== 'win32') {
      try {
        chmodSync(this.path, 0o600)
      } catch {
        /* 合い言葉で守っているので、続ける */
      }
    }
    return true
  }

  stop(): void {
    if (!this.server) {
      this.stopped = true
      return
    }
    for (const s of this.sockets) s.destroy()
    this.sockets.clear()
    this.server.close()
    this.server = null
    try {
      if (existsSync(this.tokenFile)) unlinkSync(this.tokenFile)
    } catch {
      /* 無視 */
    }
  }

  private accept(sock: Socket): void {
    this.sockets.add(sock)
    const abort = new AbortController()
    let authed = false
    let unwatch: (() => void) | null = null
    const nonce = newSecret()
    const send = (msg: unknown): void => {
      if (!sock.destroyed) sock.write(encode(msg))
    }
    const timer = setTimeout(() => {
      if (!authed) sock.destroy()
    }, AUTH_TIMEOUT_MS)

    const reader = new LineReader((msg) => {
      const m = (msg ?? {}) as Record<string, unknown>
      if (!authed) {
        if (m.type !== 'auth' || typeof m.nonce !== 'string' || !sameMac(m.mac, mac(this.token, 'client', nonce))) {
          send({ type: 'error', error: '合い言葉が合いません（nagaya を起動し直した後なら、つなぎ直してください）' })
          sock.end()
          return
        }
        authed = true
        clearTimeout(timer)
        send({ type: 'ready', mac: mac(this.token, 'server', m.nonce), protocol: CONTROL_PROTOCOL })
        return
      }
      const id = m.id
      const method = typeof m.method === 'string' ? m.method : ''
      if (method === 'watch') {
        unwatch ??= this.o.subscribe((event) => send({ type: 'event', event }))
        send({ id, result: { watching: true } })
        return
      }
      this.o.api.call(method, m.params, { signal: abort.signal }).then(
        (result) => send({ id, result: result ?? null }),
        (e: Error) => send({ id, error: e.message, code: e instanceof ControlError ? e.code : 'error' }),
      )
    })

    sock.on('data', (d) => {
      try {
        reader.push(d)
      } catch (e) {
        send({ type: 'error', error: `読めない送りものです: ${(e as Error).message}` })
        sock.destroy()
      }
    })
    const close = (): void => {
      clearTimeout(timer)
      abort.abort()
      unwatch?.()
      unwatch = null
      this.sockets.delete(sock)
    }
    sock.on('close', close)
    sock.on('error', () => sock.destroy())
    send({ type: 'hello', nonce, version: this.o.version, protocol: CONTROL_PROTOCOL })
  }
}

/** そのソケットで、だれかが待ち受けているか */
function alive(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const c = createConnection(path)
    c.once('connect', () => {
      c.destroy()
      resolve(true)
    })
    c.once('error', () => resolve(false))
  })
}

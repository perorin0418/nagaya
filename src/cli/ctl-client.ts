/**
 * 操作の窓口につなぐ側（CLI から使う）。決めごとは src/main/control/protocol.ts。
 * node-pty などの重い部品に依存しない（Windows 用の操作だけの CLI でも使うため）。
 */
import { readFileSync } from 'node:fs'
import { createConnection, type Socket } from 'node:net'
import { join } from 'node:path'
import { CONTROL_PROTOCOL, controlPath, encode, LineReader, mac, newSecret, sameMac, TOKEN_FILE, type ControlEvent } from '../main/control/protocol'

/** 失敗の理由（CLI の終了コードにする） */
export class CtlError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message)
  }
}

interface Pending {
  resolve(v: unknown): void
  reject(e: Error): void
}

export class CtlClient {
  private nextId = 1
  private readonly pending = new Map<number, Pending>()
  private eventCb: ((e: ControlEvent) => void) | null = null
  private closedCb: (() => void) | null = null
  version = ''

  private constructor(private readonly sock: Socket) {}

  /** 窓口につなぎ、合い言葉を確かめ合う */
  static connect(dataDir: string): Promise<CtlClient> {
    const path = controlPath(dataDir)
    let token: string
    try {
      token = readFileSync(join(dataDir, TOKEN_FILE), 'utf8').trim()
    } catch {
      return Promise.reject(new CtlError(`nagaya が動いていないようです（${join(dataDir, TOKEN_FILE)} がありません）`, 'not-running'))
    }
    return new Promise((resolve, reject) => {
      const sock = createConnection(path)
      const client = new CtlClient(sock)
      const myNonce = newSecret()
      let ready = false
      const fail = (e: Error): void => {
        if (ready) return
        ready = true
        sock.destroy()
        reject(e)
      }
      const reader = new LineReader((msg) => {
        const m = (msg ?? {}) as Record<string, unknown>
        if (!ready) {
          if (m.type === 'hello' && typeof m.nonce === 'string') {
            if (m.protocol !== CONTROL_PROTOCOL)
              return fail(new CtlError(`nagaya の版が合いません（窓口 ${String(m.version)}・やり取りの形 ${String(m.protocol)}、この CLI は ${CONTROL_PROTOCOL}）`, 'incompatible'))
            client.version = typeof m.version === 'string' ? m.version : ''
            sock.write(encode({ type: 'auth', mac: mac(token, 'client', m.nonce), nonce: myNonce }))
            return
          }
          if (m.type === 'ready') {
            // 窓口も合い言葉を知っているか（偽の窓口でないか）
            if (!sameMac(m.mac, mac(token, 'server', myNonce))) return fail(new CtlError('窓口の合い言葉が合いません（偽の窓口の恐れがあります）', 'auth'))
            ready = true
            return resolve(client)
          }
          return fail(new CtlError(typeof m.error === 'string' ? m.error : '窓口につなげませんでした', 'auth'))
        }
        client.receive(m)
      })
      sock.on('data', (d) => {
        try {
          reader.push(d)
        } catch (e) {
          fail(e as Error)
          sock.destroy()
        }
      })
      sock.on('error', (e: NodeJS.ErrnoException) => {
        if (!ready) {
          const gone = e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
          return fail(gone ? new CtlError(`nagaya が動いていないようです（${path} につなげません）`, 'not-running') : e)
        }
        client.close()
      })
      sock.on('close', () => {
        fail(new CtlError('窓口が切れました', 'closed'))
        for (const p of client.pending.values()) p.reject(new CtlError('窓口が切れました', 'closed'))
        client.pending.clear()
        client.closedCb?.()
      })
    })
  }

  private receive(m: Record<string, unknown>): void {
    if (m.type === 'event') {
      this.eventCb?.(m.event as ControlEvent)
      return
    }
    if (m.type === 'error') {
      for (const p of this.pending.values()) p.reject(new CtlError(String(m.error), 'error'))
      this.pending.clear()
      return
    }
    const p = typeof m.id === 'number' ? this.pending.get(m.id) : undefined
    if (!p) return
    this.pending.delete(m.id as number)
    if (typeof m.error === 'string') p.reject(new CtlError(m.error, typeof m.code === 'string' ? m.code : 'error'))
    else p.resolve(m.result)
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject })
      this.sock.write(encode({ id, method, params }))
    })
  }

  /** 状態の変化などを受け取り始める */
  async watch(cb: (e: ControlEvent) => void): Promise<void> {
    this.eventCb = cb
    await this.call('watch')
  }

  onClose(cb: () => void): void {
    this.closedCb = cb
  }

  /** 切る（返事はすべて受け取った後に呼ぶ） */
  close(): void {
    this.sock.destroy()
  }
}

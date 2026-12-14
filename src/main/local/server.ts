/**
 * ローカル接続の待ち受け: https で画面（dist-web）と config.json を配り、/ws で WebSocket を受けて LocalHub に渡す。
 * LAN のどこからでもつながる（0.0.0.0 と ::）。証明書は自己署名（cert.ts）。
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer, type Server } from 'node:https'
import { extname, join, normalize, sep } from 'node:path'
import type { Duplex } from 'node:stream'
import { LOCAL_SITE_CONFIG, LOCAL_WS_PATH } from '@shared/remote/local'
import type { LocalHub } from './hub'
import { upgrade } from './ws'

/** 配る画面のファイル（パスは / で始まる） */
export interface WebFiles {
  get(path: string): Buffer | null
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
}

/** URL のパスを、配るファイルのパスにする（.. などで外に出るものは null） */
export function cleanPath(urlPath: string): string | null {
  let p: string
  try {
    p = decodeURIComponent(urlPath.split('?')[0].split('#')[0])
  } catch {
    return null
  }
  if (!p.startsWith('/') || p.includes('\0') || p.includes('\\')) return null
  const parts: string[] = []
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') return null
    parts.push(seg)
  }
  const out = `/${parts.join('/')}`
  return out === '/' ? '/index.html' : out
}

/** フォルダーから配る */
export function dirWebFiles(dir: string): WebFiles {
  const root = normalize(dir)
  return {
    get(path) {
      const file = normalize(join(root, path))
      if (file !== root && !file.startsWith(root + sep)) return null
      try {
        return existsSync(file) && statSync(file).isFile() ? readFileSync(file) : null
      } catch {
        return null
      }
    },
  }
}

/** 名前と中身の組から配る（1 つの実行ファイルに埋め込んだもの） */
export function mapWebFiles(files: Map<string, Buffer>): WebFiles {
  return { get: (path) => files.get(path) ?? null }
}

/** WebSocket を受け付ける Origin か（同じ場所から開いた画面だけ。Origin のないもの（ブラウザ以外）は通す） */
export function sameOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (origin === undefined) return true
  if (!host) return false
  try {
    const u = new URL(origin)
    return u.protocol === 'https:' && u.host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

export interface LocalServerOptions {
  port: number
  tls: { cert: string; key: string }
  files: WebFiles
  hub: LocalHub
  log?: (msg: string) => void
}

export class LocalServer {
  private server: Server | null = null

  constructor(private readonly o: LocalServerOptions) {}

  /** 待ち受けを始める（ポートが使われているなどで開けなければ、失敗する） */
  start(): Promise<void> {
    if (this.server) return Promise.resolve()
    const server = createServer({ cert: this.o.tls.cert, key: this.o.tls.key }, (req, res) => this.request(req, res))
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.upgrade(req, socket, head))
    // TLS の握手に失敗した（証明書を承認していないブラウザなど）ものは、ログに出さない
    server.on('tlsClientError', () => undefined)
    server.headersTimeout = 20_000
    server.requestTimeout = 30_000
    return new Promise((resolve, reject) => {
      const onError = (e: Error): void => reject(e)
      server.once('error', onError)
      server.listen(this.o.port, () => {
        server.off('error', onError)
        server.on('error', (e) => this.o.log?.(`ローカル接続の待ち受けでエラー: ${e.message}`))
        this.server = server
        resolve()
      })
    })
  }

  get port(): number {
    const a = this.server?.address()
    return typeof a === 'object' && a ? a.port : this.o.port
  }

  /** 閉じる（ポートを放すまで待つ。WebSocket の接続が残っていても 2 秒で諦める） */
  stop(): Promise<void> {
    const s = this.server
    this.server = null
    if (!s) return Promise.resolve()
    return new Promise((resolve) => {
      const t = setTimeout(resolve, 2000)
      s.close(() => {
        clearTimeout(t)
        resolve()
      })
      s.closeAllConnections()
    })
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (cleanPath(req.url ?? '') !== LOCAL_WS_PATH) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    const conn = upgrade(req, socket, head, { origin: sameOrigin })
    if (conn) this.o.hub.attach(conn)
  }

  private request(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Frame-Options', 'DENY')
    // クロスオリジン分離。音声入力の認識の部品（マルチスレッドの WebAssembly）が SharedArrayBuffer を使うため
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin')
    res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp')
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { Allow: 'GET, HEAD' }).end()
      return
    }
    const path = cleanPath(req.url ?? '/')
    if (!path) {
      res.writeHead(400).end()
      return
    }
    let body: Buffer | null
    let type: string
    if (path === '/config.json') {
      body = Buffer.from(JSON.stringify(LOCAL_SITE_CONFIG))
      type = TYPES['.json']
    } else {
      body = this.o.files.get(path)
      type = TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
    }
    if (!body) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('見つかりません')
      return
    }
    // 名前に指紋の入ったもの（assets/）は長く覚えてよい。ほかは毎回確かめる
    const cache = path.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': cache })
    res.end(req.method === 'HEAD' ? undefined : body)
  }
}

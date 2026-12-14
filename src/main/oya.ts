/**
 * 大家デーモン（nagaya-oya。設計は docs/oya.md）を、中継機の子プロセスとして動かす。
 * 設定の場所に oya/ があれば（中継機が起動のときに用意する。src/main/core.ts）`nagaya-oya run --dir <設定の場所>` を起動し、
 * 終わったら間を置いて起動し直し、中継機が終わるときに止める。
 * 別のプロセスにするのは、大家が異常終了しても、処理が終わらなくなっても、端末に影響させないため。
 * Electron にも node-pty にも依存しない（nagaya-service と nagaya-tray で共通）。
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 起動し直すまでの間（最初と最大） */
const RETRY_MIN_MS = 5_000
const RETRY_MAX_MS = 5 * 60_000
/** これだけ動き続けたら、起動し直すまでの間を最初に戻す */
const STABLE_MS = 60_000
/** oya/ ができたかを見る間隔 */
const CHECK_MS = 30_000

export interface OyaSupervisorOptions {
  dataDir: string
  /** nagaya-oya の実行ファイル（見つからなければ null） */
  exe: string | null
  log(msg: string): void
  spawn?: typeof nodeSpawn
  now?: () => number
}

export class OyaSupervisor {
  private child: ChildProcess | null = null
  private stopped = true
  private timer: ReturnType<typeof setTimeout> | null = null
  private retryMs = RETRY_MIN_MS
  private startedAt = 0
  private toldMissing = false

  constructor(private readonly o: OyaSupervisorOptions) {}

  private get spawnFn(): typeof nodeSpawn {
    return this.o.spawn ?? nodeSpawn
  }

  private now(): number {
    return this.o.now ? this.o.now() : Date.now()
  }

  get running(): boolean {
    return this.child !== null
  }

  start(): void {
    if (!this.stopped) return
    this.stopped = false
    this.check()
  }

  /** oya/ があれば起動する。なければ、しばらくしてまた見る */
  private check(): void {
    if (this.stopped) return
    if (!existsSync(join(this.o.dataDir, 'oya'))) {
      this.later(CHECK_MS)
      return
    }
    if (!this.o.exe || !existsSync(this.o.exe)) {
      if (!this.toldMissing) this.o.log(`oya/ がありますが、大家デーモン（nagaya-oya）が見つからないので動かしません${this.o.exe ? `（${this.o.exe}）` : ''}`)
      this.toldMissing = true
      this.later(CHECK_MS)
      return
    }
    this.launch(this.o.exe)
  }

  private later(ms: number): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timer = null
      this.check()
    }, ms)
  }

  private launch(exe: string): void {
    this.startedAt = this.now()
    let child: ChildProcess
    try {
      child = this.spawnFn(exe, ['run', '--dir', this.o.dataDir], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      this.o.log(`大家デーモンを起動できません: ${(e as Error).message}`)
      this.retry()
      return
    }
    this.child = child
    this.o.log(`大家デーモンを起動しました（pid ${child.pid ?? '?'}、${exe}）`)
    for (const stream of [child.stdout, child.stderr]) {
      let rest = ''
      stream?.on('data', (chunk: Buffer) => {
        const lines = (rest + chunk.toString()).split(/\r?\n/)
        rest = lines.pop() ?? ''
        for (const line of lines) if (line) this.o.log(line)
      })
    }
    child.on('error', (e) => this.o.log(`大家デーモンのエラー: ${e.message}`))
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      if (this.stopped) return
      this.o.log(`大家デーモンが終わりました（${signal ?? `終了コード ${code}`}）`)
      if (this.now() - this.startedAt >= STABLE_MS) this.retryMs = RETRY_MIN_MS
      this.retry()
    })
  }

  private retry(): void {
    const ms = this.retryMs
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS)
    this.o.log(`${Math.round(ms / 1000)} 秒後に大家デーモンを起動し直します`)
    this.later(ms)
  }

  /** 止める（中継機が終わるとき） */
  stop(): void {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    const c = this.child
    this.child = null
    if (c) {
      try {
        c.kill()
      } catch {
        // もう終わっている
      }
    }
  }
}

/** 中継機の実行ファイルと同じ場所の nagaya-oya（NAGAYA_OYA があればそれ） */
export function siblingOyaExe(execPath: string, platform: NodeJS.Platform = process.platform): string | null {
  if (process.env.NAGAYA_OYA) return process.env.NAGAYA_OYA
  const p = join(dirname(execPath), platform === 'win32' ? 'nagaya-oya.exe' : 'nagaya-oya')
  return existsSync(p) ? p : null
}

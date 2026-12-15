/**
 * 選択範囲の読み上げで、VOICEVOX ENGINE が動いていなければ起動する（README の「選択範囲の読み上げ」）。
 * 起動するのは、VOICEVOX の URL がこの PC（127.0.0.1・localhost）のときだけ。起動のしかた:
 *   - 設定に起動するコマンドがあれば、それをシェルで動かす
 *   - なければ自動: Windows は VOICEVOX のアプリに入っているエンジン（%LOCALAPPDATA%\Programs\VOICEVOX\vv-engine\run.exe）、
 *     見つからなければ（Windows 以外も）Docker・Podman・nerdctl のどれかで、公式のコンテナを動かす
 * 起動したものは、nagaya を終えても動き続ける（次の読み上げですぐ使えるように）。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { findOnPath, sessionShell } from '../oya/which'

/** 自動で起動するときのコンテナのイメージと名前（Podman が短い名前でレジストリーの選択を求めて止まらないよう、レジストリーまで書く） */
export const VOICEVOX_IMAGE = 'docker.io/voicevox/voicevox_engine:cpu-latest'
export const VOICEVOX_CONTAINER = 'nagaya-voicevox'
/** 起動してから応答するまで待つ上限（初回はコンテナのイメージの取得で、これより長くかかることがある） */
const START_WAIT_MS = 90_000
/** 応答を確かめる間隔 */
const POLL_MS = 1000
/** 応答を確かめるときの待ち時間 */
const PING_TIMEOUT_MS = 2000
/** 起動に失敗してから、もう一度起動を試すまでの間（コンテナを何度も起動しないように） */
const RETRY_AFTER_MS = 60_000

/** 起動のしかた */
export type LaunchPlan =
  | { kind: 'exec'; file: string; args: string[]; label: string }
  | { kind: 'shell'; command: string; label: string }

/** URL がこの PC を指しているか */
export function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase()
    return host === '127.0.0.1' || host === 'localhost' || host === '[::1]' || host === '::1'
  } catch {
    return false
  }
}

function portOf(url: string): number {
  try {
    const u = new URL(url)
    return u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80
  } catch {
    return 50021
  }
}

export interface PlanEnv {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  exists(p: string): boolean
  which(name: string): string | null
}

const realPlanEnv: PlanEnv = {
  platform: process.platform,
  env: process.env,
  exists: existsSync,
  which: (n) => findOnPath(n),
}

/** 起動のしかたを決める。決められなければ理由（文字列）を返す */
export function launchPlan(url: string, command: string, e: PlanEnv = realPlanEnv): LaunchPlan | string {
  if (command.trim()) return { kind: 'shell', command: command.trim(), label: command.trim() }
  const port = portOf(url)
  if (e.platform === 'win32' && e.env.LOCALAPPDATA) {
    const run = join(e.env.LOCALAPPDATA, 'Programs', 'VOICEVOX', 'vv-engine', 'run.exe')
    if (e.exists(run)) return { kind: 'exec', file: run, args: ['--host', '127.0.0.1', '--port', String(port)], label: run }
  }
  for (const rt of ['docker', 'podman', 'nerdctl']) {
    const file = e.which(rt)
    if (!file) continue
    const args = ['run', '-d', '--rm', '--name', VOICEVOX_CONTAINER, '-p', `127.0.0.1:${port}:50021`, VOICEVOX_IMAGE]
    return { kind: 'exec', file, args, label: `${rt} ${args.join(' ')}` }
  }
  return e.platform === 'win32'
    ? 'VOICEVOX のアプリも、Docker・Podman・nerdctl も見つかりません（読み上げの設定で、起動するコマンドを決められます）'
    : 'Docker・Podman・nerdctl が見つかりません（読み上げの設定で、起動するコマンドを決められます）'
}

/** 起動する（終わるのを待たない。nagaya を終えても動き続ける）。起動できなければ例外 */
export type Launch = (plan: LaunchPlan) => void

export const realLaunch: Launch = (plan) => {
  const child =
    plan.kind === 'exec'
      ? nodeSpawn(plan.file, plan.args, { detached: true, stdio: 'ignore', windowsHide: true })
      : process.platform === 'win32'
        ? nodeSpawn(plan.command, { shell: true, detached: true, stdio: 'ignore', windowsHide: true })
        : nodeSpawn(sessionShell(), ['-lc', plan.command], { detached: true, stdio: 'ignore' })
  child.on('error', () => undefined) // 見つからないなどは、応答が来ないことで分かる
  child.unref()
}

/** 応答を確かめるのに使う fetch（GET /version） */
export type PingFetch = (url: string, init: { method: string; signal?: AbortSignal }) => Promise<{ ok: boolean }>

export interface StarterDeps {
  fetch?: PingFetch
  launch?: Launch
  plan?: (url: string, command: string) => LaunchPlan | string
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  log?: (msg: string) => void
  /** 待つ上限（テスト用） */
  waitMs?: number
}

export class VoicevoxStarter {
  /** 起動して応答を待っているもの（URL ごと。同時に頼まれても 1 回だけ起動する） */
  private readonly starting = new Map<string, Promise<void>>()
  /** 最後に起動を試した時刻（URL ごと） */
  private readonly launchedAt = new Map<string, number>()
  private readonly fetch: PingFetch
  private readonly launch: Launch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly deps: StarterDeps = {}) {
    this.fetch = deps.fetch ?? ((url, init) => fetch(url, init))
    this.launch = deps.launch ?? realLaunch
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
  }

  /** 応答するか */
  async ping(url: string): Promise<boolean> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), PING_TIMEOUT_MS)
    try {
      return (await this.fetch(`${url}/version`, { method: 'GET', signal: ac.signal })).ok
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 応答するようにする。応答しなければ（autoStart で、この PC の URL なら）起動して待つ。
   * 起動を始めたら onStarting を呼ぶ。応答しないまま終われば例外
   */
  async ensure(url: string, opts: { autoStart: boolean; command: string; onStarting?: () => void }): Promise<void> {
    if (await this.ping(url)) return
    if (!opts.autoStart) return // 起動しない設定なら、合成のときのエラーで知らせる
    if (!isLocalUrl(url)) return // ほかの PC の VOICEVOX は起動できない
    let p = this.starting.get(url)
    if (!p) {
      p = this.startAndWait(url, opts.command, opts.onStarting).finally(() => this.starting.delete(url))
      this.starting.set(url, p)
    } else {
      opts.onStarting?.()
    }
    await p
  }

  private async startAndWait(url: string, command: string, onStarting?: () => void): Promise<void> {
    const last = this.launchedAt.get(url)
    const plan = (this.deps.plan ?? ((u, c) => launchPlan(u, c)))(url, command)
    if (typeof plan === 'string') throw new Error(`VOICEVOX が動いておらず、起動もできません: ${plan}`)
    onStarting?.()
    // 少し前に起動したばかりなら、起動し直さずに待つだけにする（イメージの取得中など）
    if (last === undefined || this.now() - last >= RETRY_AFTER_MS) {
      this.launchedAt.set(url, this.now())
      this.deps.log?.(`VOICEVOX が動いていないので起動します: ${plan.label}`)
      try {
        this.launch(plan)
      } catch (e) {
        throw new Error(`VOICEVOX を起動できませんでした（${plan.label}）: ${(e as Error).message}`)
      }
    }
    const limit = this.now() + (this.deps.waitMs ?? START_WAIT_MS)
    while (this.now() < limit) {
      await this.sleep(POLL_MS)
      if (await this.ping(url)) {
        this.deps.log?.('VOICEVOX が応答しました')
        return
      }
    }
    throw new Error(
      `VOICEVOX を起動しましたが、${Math.round((this.deps.waitMs ?? START_WAIT_MS) / 1000)} 秒たっても応答しません（${plan.label}）。` +
        'コンテナなら、初回はイメージの取得に数分かかります。少し待ってから、もう一度読み上げてください',
    )
  }
}

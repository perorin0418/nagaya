/**
 * 選択範囲の読み上げの、中継機の側（README の「選択範囲の読み上げ」）。
 * ブラウザから選択した文字を受け取り、
 *   1. 設定のコマンド（既定は claude -p）に「指示文 + 選択した文字」を標準入力で渡し、標準出力を解説文にする
 *   2. VOICEVOX ENGINE（audio_query → synthesis）で解説文を WAV にする
 *   3. ffmpeg があれば、WAV を MP3（48 kbps）にする（約 8 分の 1 になる。無い・失敗したときは WAV のまま）
 * できた音声は分けて持っておき、ブラウザが 1 つずつ受け取る（メッセージ 1 件の大きさに上限があるため）。
 *
 * 解説文を作るのに数秒〜十数秒かかり、機能の呼び出しの待ち時間（20 秒）を超えうるので、
 * speakStart はすぐに返し、ブラウザが speakStatus で進み具合を聞きにくる。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  checkSpeechSelection,
  normalizeSpeechSettings,
  parseVoicevoxSpeakers,
  type SpeakersResult,
  type VoicevoxSpeaker,
  cleanSpeechText,
  speechInput,
  splitBase64,
  type SpeechJobStatus,
  type SpeechSettings,
} from '@shared/speech'
import { findOnPath, sessionShell } from '../oya/which'
import { VoicevoxStarter } from './voicevox'

/** コマンドが終わるのを待つ上限 */
const COMMAND_TIMEOUT_MS = 90_000
/** VOICEVOX の 1 回の呼び出しを待つ上限 */
const VOICEVOX_TIMEOUT_MS = 30_000
/** できた音声を覚えておく時間 */
const JOB_KEEP_MS = 5 * 60_000
/** 同時に覚えておく数（古いものから捨てる） */
const MAX_JOBS = 8
/** コマンドの出力を集める上限（文字数） */
const MAX_OUTPUT = 64 * 1024
/** MP3 への変換を待つ上限 */
const CONVERT_TIMEOUT_MS = 20_000
/** MP3 のビットレート（VOICEVOX の 24 kHz のまま変換できる値。32 kbps だと周波数を下げてしまう） */
export const MP3_BITRATE = '48k'

export interface CommandResult {
  code: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

/** コマンドをシェルで動かし、input を標準入力に渡して出力を集める（テストでは差し替える） */
export type RunCommand = (command: string, input: string, timeoutMs: number) => Promise<CommandResult>

/** VOICEVOX を呼ぶのに使う fetch（テストでは差し替える） */
export type SpeechFetch = (
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }>

/** ffmpeg で WAV を MP3 にする（テストでは差し替える） */
export type ConvertMp3 = (ffmpeg: string, wav: Uint8Array, timeoutMs: number) => Promise<Uint8Array>

export interface SpeechDeps {
  settings(): SpeechSettings
  /** 使う ffmpeg（無ければ null。そのときは WAV のまま送る） */
  ffmpeg?: () => string | null
  run?: RunCommand
  fetch?: SpeechFetch
  convert?: ConvertMp3
  /** VOICEVOX が動いていなければ起動する（src/main/voicevox.ts） */
  starter?: Pick<VoicevoxStarter, 'ensure' | 'ping'>
  now?: () => number
  log?: (msg: string) => void
}

interface Job {
  at: number
  status: SpeechJobStatus
  parts: string[]
}

/**
 * Linux・macOS は、セッションと同じログインシェル（-l）で動かす（PATH をそろえる）。
 * Windows は cmd.exe を通す（claude.cmd のような .cmd も動くように）
 */
export const realRun: RunCommand = (command, input, timeoutMs) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let child
    try {
      child =
        process.platform === 'win32'
          ? nodeSpawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
          : nodeSpawn(sessionShell(), ['-lc', command], { stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: (e as Error).message, timedOut: false })
      return
    }
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, timeoutMs)
    child.stdout?.on('data', (d: Buffer) => {
      if (stdout.length < MAX_OUTPUT) stdout += d.toString()
    })
    child.stderr?.on('data', (d: Buffer) => {
      if (stderr.length < MAX_OUTPUT) stderr += d.toString()
    })
    child.stdin?.on('error', () => undefined) // すぐ終わるコマンドに書き込んだとき（EPIPE）
    child.stdin?.end(input)
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}${e.message}`, timedOut })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr, timedOut })
    })
  })

const realFetch: SpeechFetch = (url, init) => fetch(url, init)

/** 標準入力に WAV を渡し、標準出力から MP3 を受け取る */
export const realConvert: ConvertMp3 = (ffmpeg, wav, timeoutMs) =>
  new Promise((resolve, reject) => {
    // ID3 のタグは付けない（要らない数百バイト）
    const args = ['-hide_banner', '-loglevel', 'error', '-f', 'wav', '-i', 'pipe:0', '-c:a', 'libmp3lame', '-b:a', MP3_BITRATE, '-id3v2_version', '0', '-f', 'mp3', 'pipe:1']
    let child
    try {
      child = nodeSpawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    } catch (e) {
      reject(e as Error)
      return
    }
    const out: Buffer[] = []
    let err = ''
    const timer = setTimeout(() => child.kill(), timeoutMs)
    child.stdout.on('data', (d: Buffer) => out.push(d))
    child.stderr.on('data', (d: Buffer) => {
      if (err.length < 4096) err += d.toString()
    })
    child.stdin.on('error', () => undefined)
    child.stdin.end(wav)
    child.on('error', (e) => {
      clearTimeout(timer)
      reject(e)
    })
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      const mp3 = Buffer.concat(out)
      if (code === 0 && mp3.length > 0) resolve(new Uint8Array(mp3.buffer, mp3.byteOffset, mp3.length))
      else reject(new Error(signal ? `${timeoutMs / 1000} 秒たっても終わらないので止めました` : `終了コード ${code}${err.trim() ? `: ${err.trim().split(/\r?\n/).pop()}` : ''}`))
    })
  })

/**
 * 同梱の ffmpeg（環境変数 NAGAYA_FFMPEG か、実行ファイルと同じフォルダーの ffmpeg(.exe)）。無ければ null
 * （nagaya-tray は nagaya-tray.exe の横に置き、nagaya-service は実行ファイルに埋め込んだものを取り出して使う）
 */
export function siblingFfmpeg(execPath: string, platform: NodeJS.Platform = process.platform): string | null {
  if (process.env.NAGAYA_FFMPEG) return process.env.NAGAYA_FFMPEG
  const p = join(dirname(execPath), platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  return existsSync(p) ? p : null
}

/** 使う ffmpeg を決める: 同梱のもの（bundled）→ PATH の ffmpeg。どちらも無ければ null */
export function resolveFfmpeg(bundled: string | null | undefined): string | null {
  if (bundled && existsSync(bundled)) return bundled
  return findOnPath('ffmpeg')
}

export class SpeechService {
  private readonly jobs = new Map<string, Job>()
  private readonly run: RunCommand
  private readonly fetch: SpeechFetch
  private readonly convert: ConvertMp3
  private readonly starter: Pick<VoicevoxStarter, 'ensure' | 'ping'>
  private readonly now: () => number
  /** 終わっていない処理（テストで待つため） */
  readonly pending = new Set<Promise<void>>()

  constructor(private readonly deps: SpeechDeps) {
    this.run = deps.run ?? realRun
    this.fetch = deps.fetch ?? realFetch
    this.convert = deps.convert ?? realConvert
    this.starter = deps.starter ?? new VoicevoxStarter({ log: deps.log })
    this.now = deps.now ?? Date.now
  }

  /** 読み上げを始める（選択がおかしければエラー）。進み具合は status で聞く */
  start(selection: string): { id: string } {
    const reason = checkSpeechSelection(selection)
    if (reason) throw new Error(reason)
    this.expire()
    const id = randomUUID()
    const job: Job = { at: this.now(), status: { state: 'explaining' }, parts: [] }
    this.jobs.set(id, job)
    const p = this.process(job, selection).finally(() => this.pending.delete(p))
    this.pending.add(p)
    return { id }
  }

  status(id: string): SpeechJobStatus {
    const job = this.jobs.get(id)
    if (!job) throw new Error('読み上げが見つかりません（時間がたって消えたかもしれません）')
    return job.status
  }

  /**
   * VOICEVOX の話者の一覧（設定の窓で選ぶため）。url を省けば設定の URL。
   * VOICEVOX が動いていなければ、自動起動の設定に従って起動を始め、{ starting: true } を返す（ブラウザが少し待って聞き直す）
   */
  async speakers(url?: unknown): Promise<SpeakersResult> {
    const s = this.deps.settings()
    const base = url === undefined || url === null ? s.voicevoxUrl : normalizeSpeechSettings({ voicevoxUrl: url }).voicevoxUrl
    if (!(await this.starter.ping(base))) {
      if (s.autoStart) {
        // 起動を待たずに返す（機能の呼び出しの待ち時間に収まらないため）。失敗は次の問い合わせで分かる
        let failed: Error | null = null
        const p = this.starter.ensure(base, { autoStart: true, command: s.startCommand }).catch((e: Error) => (failed = e))
        await Promise.race([p, new Promise((r) => setTimeout(r, 1500))])
        if (failed) throw failed
        if (await this.starter.ping(base)) return { speakers: await this.fetchSpeakers(base) }
        return { starting: true }
      }
      throw new Error(`VOICEVOX（${base}）に届きません。VOICEVOX を起動してから読み直してください`)
    }
    return { speakers: await this.fetchSpeakers(base) }
  }

  private async fetchSpeakers(base: string): Promise<VoicevoxSpeaker[]> {
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), VOICEVOX_TIMEOUT_MS)
    try {
      const res = await this.fetch(`${base}/speakers`, { method: 'GET', signal: ac.signal })
      if (!res.ok) throw new Error(`VOICEVOX が ${res.status} を返しました`)
      return parseVoicevoxSpeakers(JSON.parse(await res.text()))
    } finally {
      clearTimeout(timer)
    }
  }

  /** できた音声の i 番目（base64） */
  part(id: string, i: number): string {
    const job = this.jobs.get(id)
    if (!job || job.status.state !== 'done') throw new Error('読み上げの音声がまだできていません')
    const p = job.parts[i]
    if (p === undefined) throw new Error('音声の番号が違います')
    return p
  }

  private expire(): void {
    const limit = this.now() - JOB_KEEP_MS
    for (const [id, j] of this.jobs) if (j.at < limit) this.jobs.delete(id)
    while (this.jobs.size >= MAX_JOBS) this.jobs.delete(this.jobs.keys().next().value as string)
  }

  private async process(job: Job, selection: string): Promise<void> {
    const s = this.deps.settings()
    // 解説文を作るあいだに、VOICEVOX が動いているかを確かめ、動いていなければ起動しておく
    let starting = false
    let text: string | null = null
    const ready = this.starter
      .ensure(s.voicevoxUrl, {
        autoStart: s.autoStart,
        command: s.startCommand,
        onStarting: () => {
          starting = true
          // 解説文の失敗などで終わっていたら、書き換えない
          if (job.status.state !== 'explaining' && job.status.state !== 'synthesizing') return
          job.status = text === null ? { state: 'explaining', starting: true } : { state: 'synthesizing', text, starting: true }
        },
      })
      .then(
        () => null,
        (e: Error) => e,
      )
    try {
      text = await this.explain(s, selection)
    } catch (e) {
      job.status = { state: 'error', error: (e as Error).message }
      this.deps.log?.(`解説文を作れませんでした: ${(e as Error).message}`)
      return
    }
    job.status = { state: 'synthesizing', text, ...(starting ? { starting: true } : {}) }
    const startError = await ready
    if (startError) {
      job.status = { state: 'error', error: startError.message, text }
      this.deps.log?.(startError.message)
      return
    }
    job.status = { state: 'synthesizing', text }
    try {
      const wav = await this.synthesize(s, text)
      const { bytes, format } = await this.compress(wav)
      job.parts = splitBase64(bytes)
      job.status = { state: 'done', text, parts: job.parts.length, format }
    } catch (e) {
      job.status = { state: 'error', error: (e as Error).message, text }
      this.deps.log?.(`音声を作れませんでした: ${(e as Error).message}`)
    }
  }

  /** ffmpeg があれば MP3 にする（無い・失敗したときは WAV のまま。読み上げは止めない） */
  private async compress(wav: Uint8Array): Promise<{ bytes: Uint8Array; format: 'mp3' | 'wav' }> {
    const ffmpeg = this.deps.ffmpeg?.() ?? null
    if (!ffmpeg) return { bytes: wav, format: 'wav' }
    try {
      return { bytes: await this.convert(ffmpeg, wav, CONVERT_TIMEOUT_MS), format: 'mp3' }
    } catch (e) {
      this.deps.log?.(`MP3 にできなかったので、WAV のまま送ります（${ffmpeg}）: ${(e as Error).message}`)
      return { bytes: wav, format: 'wav' }
    }
  }

  private async explain(s: SpeechSettings, selection: string): Promise<string> {
    const r = await this.run(s.command, speechInput(s.prompt, selection), COMMAND_TIMEOUT_MS)
    if (r.timedOut) throw new Error(`解説文を作るコマンドが ${COMMAND_TIMEOUT_MS / 1000} 秒たっても終わらないので止めました`)
    if (r.code !== 0) {
      const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join(' / ')
      throw new Error(`解説文を作るコマンド（${s.command}）が失敗しました（終了コード ${r.code ?? '?'}）${tail ? `: ${tail}` : ''}`)
    }
    const text = cleanSpeechText(r.stdout)
    if (!text) throw new Error(`解説文を作るコマンド（${s.command}）が何も出力しませんでした`)
    return text
  }

  private async synthesize(s: SpeechSettings, text: string): Promise<Uint8Array> {
    const base = s.voicevoxUrl
    const call = async (path: string, body?: string): Promise<{ text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer> }> => {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(), VOICEVOX_TIMEOUT_MS)
      try {
        const res = await this.fetch(`${base}${path}`, {
          method: 'POST',
          ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body } : {}),
          signal: ac.signal,
        })
        if (!res.ok) {
          const detail = (await res.text().catch(() => '')).slice(0, 200)
          throw new Error(`VOICEVOX が ${res.status} を返しました${detail ? `: ${detail}` : ''}`)
        }
        return res
      } catch (e) {
        if ((e as Error).message.startsWith('VOICEVOX が')) throw e
        throw new Error(`VOICEVOX（${base}）を呼べませんでした: ${ac.signal.aborted ? '時間切れ' : (e as Error).message}`)
      } finally {
        clearTimeout(timer)
      }
    }
    const q = new URLSearchParams({ text, speaker: String(s.speaker) })
    const query = JSON.parse(await (await call(`/audio_query?${q}`)).text()) as Record<string, unknown>
    query.speedScale = s.speed
    const wav = await (await call(`/synthesis?speaker=${s.speaker}`, JSON.stringify(query))).arrayBuffer()
    return new Uint8Array(wav)
  }
}

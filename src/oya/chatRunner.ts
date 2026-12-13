/**
 * チャットのメッセージに、受付の Claude を 1 回だけ動かして答える（docs/oya.md の「チャット画面」）。
 *   koya run <プロファイル> -v '<mailbox>:/oya' -- claude -p <メッセージ> --output-format json
 *        --append-system-prompt <スレッドの id を知らせる文> --allowedTools <ファイルの読み書きだけ> [--resume <会話の id>]
 * 作業ディレクトリは desk/（端末の受付と同じコンテナに入る）。シェルを通さずに起動するので、メッセージはそのままの文字で渡る。
 * スレッドごとに 1 つずつ順に答える（同じ会話を同時に動かさない）。
 */
import { spawn as nodeSpawn } from 'node:child_process'
import { appendMessage, listThreads, readMessages, readThread, updateMessage, updateThread, type ChatMessage } from './chat'
import { readOyaConfig } from './config'
import { sessionShell } from './which'
import type { OyaPaths } from './files'

/** 1 通に答えるまでの上限 */
const RUN_TIMEOUT_MS = 10 * 60_000
/** 受付の Claude に使わせる道具（依頼ファイルを書き、返事と結果を読むだけ） */
export const CHAT_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash(mv:*)', 'Bash(ls:*)', 'Bash(cat:*)']

export interface RunOutput {
  code: number | null
  stdout: string
  stderr: string
}

/** プロセスを動かして、出力を集める（テストでは差し替える） */
export type ChatSpawn = (file: string, args: string[], cwd: string) => Promise<RunOutput>

export const realSpawn: ChatSpawn = (file, args, cwd) =>
  new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      // Linux・macOS は、セッションと同じログインシェルを通す（PATH をそろえる）。引数はシェルに解釈させずに渡す（"$@"）
      child =
        process.platform === 'win32'
          ? nodeSpawn(file, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
          : nodeSpawn(sessionShell(), ['-lc', 'exec "$0" "$@"', file, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: null, stdout: '', stderr: (e as Error).message })
      return
    }
    const timer = setTimeout(() => {
      stderr += `\n${RUN_TIMEOUT_MS / 60_000} 分たっても終わらないので止めました`
      child.kill()
    }, RUN_TIMEOUT_MS)
    child.stdout?.on('data', (d: Buffer) => (stdout += d.toString()))
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()))
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ code: null, stdout, stderr: `${stderr}${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, stdout, stderr })
    })
  })

/** claude -p --output-format json の出力から、返事と会話の id を取り出す */
export function parseClaudeOutput(stdout: string): { text: string; sessionId: string | null; isError: boolean } | null {
  const lines = stdout.trim().split(/\r?\n/).reverse()
  for (const line of lines) {
    try {
      const o = JSON.parse(line) as { type?: unknown; result?: unknown; session_id?: unknown; is_error?: unknown }
      if (typeof o.result === 'string' || o.type === 'result') {
        return { text: typeof o.result === 'string' ? o.result : '', sessionId: typeof o.session_id === 'string' ? o.session_id : null, isError: o.is_error === true }
      }
    } catch {
      // JSON でない行は飛ばす
    }
  }
  return null
}

function systemPrompt(thread: string): string {
  return (
    `あなたは、nagaya の大家の受付のチャット画面で話しています。このスレッドの id は ${thread} です。` +
    `依頼ファイル（/oya/requests/<id>.json）を書くときは、必ず "thread": "${thread}" を入れてください。` +
    '依頼の進み具合と結果は、大家がこのスレッドに知らせるので、待たずに返事を終えてかまいません。' +
    '返事は、チャットに出すので、短く書いてください。'
  )
}

export class ChatRunner {
  /** 今答えているスレッド */
  private readonly running = new Set<string>()
  /** 終わっていない実行（テストで待つため） */
  readonly pending = new Set<Promise<void>>()

  constructor(
    private readonly paths: OyaPaths,
    private readonly spawn: ChatSpawn = realSpawn,
    private readonly log: (line: string) => void = () => undefined,
    private readonly koya = 'koya',
  ) {}

  /** 大家デーモンが途中で終わったときに「答えている」のまま残ったメッセージを、答える前に戻す（起動したときに呼ぶ） */
  recover(): void {
    for (const t of listThreads(this.paths)) {
      for (const m of readMessages(this.paths, t.id)) if (m.status === 'running') updateMessage(this.paths, t.id, m.id, { status: 'pending' })
    }
  }

  /** 答えていないメッセージのあるスレッドで、受付の Claude を動かし始める */
  check(): void {
    for (const t of listThreads(this.paths)) {
      if (!t.busy || this.running.has(t.id)) continue
      const next = readMessages(this.paths, t.id).find((m) => m.from === 'user' && m.status === 'pending')
      if (!next) continue
      this.running.add(t.id)
      const run = this.answer(t.id, next).finally(() => {
        this.running.delete(t.id)
        this.pending.delete(run)
        // 待っているあいだに届いたものにも続けて答える
        this.check()
      })
      this.pending.add(run)
    }
  }

  private async answer(thread: string, m: ChatMessage): Promise<void> {
    const { desk } = readOyaConfig(this.paths).config
    updateMessage(this.paths, thread, m.id, { status: 'running' })
    if (!/^claude(\s|$)/.test(desk.command)) {
      this.fail(thread, m, `受付で起動するもの（${desk.command}）が Claude Code ではないので、チャットでは答えられません。端末の画面を使ってください`)
      return
    }
    const t = readThread(this.paths, thread)
    const args = [
      'run',
      desk.profile,
      '-v',
      `${this.paths.mailbox}:/oya`,
      '--',
      'claude',
      '-p',
      m.text,
      '--output-format',
      'json',
      '--append-system-prompt',
      systemPrompt(thread),
      '--allowedTools',
      CHAT_TOOLS.join(','),
      ...(t?.sessionId ? ['--resume', t.sessionId] : []),
    ]
    this.log(`チャットに答えます: ${thread}`)
    const out = await this.spawn(this.koya, args, this.paths.desk)
    const parsed = parseClaudeOutput(out.stdout)
    if (!parsed) {
      const tail = (out.stderr || out.stdout).trim().split('\n').slice(-5).join('\n')
      this.fail(thread, m, `受付の Claude が答えられませんでした（終了コード ${out.code ?? '?'}）${tail ? `\n${tail}` : ''}`)
      return
    }
    if (parsed.sessionId) updateThread(this.paths, thread, { sessionId: parsed.sessionId })
    appendMessage(this.paths, thread, { from: 'oya', text: parsed.text || '（返事がありませんでした）' })
    updateMessage(this.paths, thread, m.id, { status: parsed.isError ? 'error' : 'answered' })
  }

  private fail(thread: string, m: ChatMessage, text: string): void {
    this.log(`チャットに答えられなかった: ${thread}: ${text.split('\n')[0]}`)
    appendMessage(this.paths, thread, { from: 'oya', text })
    updateMessage(this.paths, thread, m.id, { status: 'error' })
  }
}

/**
 * 大家デーモンの本体（設計は docs/oya.md）。
 *   - mailbox/requests/ の依頼ファイルを確かめ、作業の依頼ならセッションを作り、案なら proposals/ に移す
 *   - 作業セッションの終わりを、結果のファイル（mailbox/reports/<id>/）と状態で判断し、返事を書く
 *   - jobs/ の時刻に、作業セッションを作る
 *   - mailbox/status.json に、今ある作業・ひな形・定期の作業・承認を待つ案の一覧を書く
 * 今ある作業は自分では覚えず、中継機のセッションの印（owner=oya）から組み立て直す（異常終了しても続きから動ける）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, watch, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { linkRequest } from './chat'
import { argEnvName, hostPreLogPath, realHostPreRunner, type HostPreRunner } from './hostPre'
import { hasFiles, listNames, writeJson, ensureDirs } from './files'
import { parseRequest, validId, type OyaRequest, type ProposeJobRequest, type ProposeTemplateRequest, type RunRequest } from './request'
import type { ChatRunner } from './chatRunner'
import { locate } from './which'
import type { OyaRemote } from './remote'
import { OyaStore, type Result } from './store'
import { cronMatches, minIntervalMinutes, parseCron, parseDuration } from './time'
import { buildLaunch, checkArgs, NAME_RE, OyaError, parseTemplate, type Template } from './template'

/** 大家デーモンが中継機に頼むこと（nagaya-cli の窓口の一部。テストでは差し替える） */
export interface OyaHub {
  list(labels: Record<string, string>): Promise<HubSession[]>
  createSession(p: {
    name: string
    group: string
    tab: { name: string; command: string; cwd: string; agent: string }
    labels: Record<string, string>
    /** 期限（秒）。なければ期限なし */
    ttlSec?: number
  }): Promise<HubSession>
  /** 今あるセッションにタブを足す */
  addTab(session: string, tab: { name: string; command: string; cwd: string; agent: string }): Promise<{ id: string }>
  removeTab(tab: string): Promise<void>
  removeSession(session: string): Promise<void>
  /** その状態になるまで待つ */
  wait(tab: string, states: string[], timeoutSec: number): Promise<void>
  send(tab: string, text: string): Promise<void>
  /** ブラウザに知らせる（中継機が対応していなければ失敗してよい） */
  notify?(title: string, body: string, session?: string): Promise<void>
}

export interface HubSession {
  id: string
  name: string
  labels: Record<string, string>
  tabs: { id: string; state: string; conn: string; exitCode?: number }[]
}

export interface OyaLimits {
  /** 定期の作業の最も短い間隔（分） */
  minJobIntervalMin: number
  maxJobs: number
  maxPending: number
  /** 自由文を送る前に、入力待ちになるのを待つ時間（秒） */
  messageWaitSec: number
}

export const DEFAULT_LIMITS: OyaLimits = { minJobIntervalMin: 15, maxJobs: 20, maxPending: 20, messageWaitSec: 600 }

const OWNER = { owner: 'oya' }

/**
 * 定期の作業の id（job-<名前>-<年月日時分>）の先頭。受付からの依頼には使わせない。
 * 依頼の id が定期の作業の id と同じになると、同じ reports/<id>・inputs/<id> を使い、前の作業の入力や結果を取り違えるため。
 * Windows ではファイル名の大文字と小文字を区別しないので、大文字と小文字を区別せずに見る
 */
const JOB_ID_RE = /^job-/i

/** 作業の id が、ほかの作業ですでに使われている（返事を上書きしないように、ほかの断り方と分ける） */
class IdInUseError extends OyaError {}

/** 承認を待つ案が届いたときの知らせの題名（nagaya-tray は、これを自分の見張りで出すので重ねない） */
export const PENDING_TITLE = '承認を待つ案があります'

export class OyaDaemon {
  readonly store: OyaStore
  private readonly limits: OyaLimits
  /** 処理中の依頼（同じファイルを二度読まない） */
  private readonly busy = new Set<string>()
  /** koya が見つからないことを知らせたか（見つかるまで、もう知らせない） */
  private koyaMissing = false
  /** koya の探し方（テストでは差し替える） */
  locateKoya: () => Promise<string | null> = () => locate('koya')
  /** 終わっていない自由文の送信（テストで待つため） */
  readonly pendingSends = new Set<Promise<void>>()
  /** ホストのコマンド（host_pre）の動かし方（テストでは差し替える） */
  runHostPre: HostPreRunner = realHostPreRunner
  /**
   * ホストのスクリプトを動かしていて、まだセッションを作っていない作業の数（キーは t:<ひな形>・j:<定期の作業>）。
   * そのあいだに、依頼と定期の作業が同じひな形で同時に始まり、同時に動かす数を超えないようにする
   */
  private readonly starting = new Map<string, number>()

  constructor(
    store: OyaStore,
    private readonly hub: OyaHub,
    private readonly now: () => Date = () => new Date(),
    limits: Partial<OyaLimits> = {},
    /** ほかの PC とのやり取り（なければ、to の付いた依頼は断る） */
    private readonly remote: OyaRemote | null = null,
    /** チャットのメッセージに答える（なければ答えない） */
    private readonly chat: ChatRunner | null = null,
  ) {
    this.store = store
    this.limits = { ...DEFAULT_LIMITS, ...limits }
  }

  private get p() {
    return this.store.paths
  }

  private log(line: string): void {
    this.store.log(line)
    console.log(line)
  }

  /** ブラウザに知らせる。失敗しても止めない */
  private notify(title: string, body: string, session?: string): void {
    this.hub.notify?.(title, body, session).catch((e: Error) => this.log(`知らせを出せなかった: ${e.message}`))
  }

  // ---- 依頼 ----

  /** requests/ にある依頼をすべて処理する */
  async processRequests(): Promise<void> {
    for (const fileId of listNames(this.p.requests, '.json')) {
      if (this.busy.has(fileId)) continue
      this.busy.add(fileId)
      try {
        await this.processFile(fileId)
      } finally {
        this.busy.delete(fileId)
      }
    }
  }

  private async processFile(fileId: string): Promise<void> {
    const src = join(this.p.requests, `${fileId}.json`)
    let text: string
    try {
      text = readFileSync(src, 'utf8')
    } catch {
      return
    }
    // 先に done/ に移して、同じ依頼を二度実行しないようにする
    const safe = validId(fileId)
    const dest = join(this.p.done, safe && !existsSync(join(this.p.done, `${fileId}.json`)) ? `${fileId}.json` : `${safe ? fileId : 'bad'}.${Date.now()}.json`)
    const duplicate = safe && existsSync(join(this.p.done, `${fileId}.json`))
    try {
      renameSync(src, dest)
    } catch {
      return
    }
    if (!safe) {
      this.log(`断った: ファイルの名前が使えない形です: ${fileId}`)
      return
    }
    if (JOB_ID_RE.test(fileId)) {
      // 同じ id の定期の作業があれば、その返事を上書きしないように、返事は書かずにログにだけ残す（チャットのスレッドにも結び付けない）
      this.rejectUnlessUsed(fileId, 'id の先頭の job- は、定期の作業のために取ってあります。別の id にしてください')
      return
    }
    if (duplicate) {
      this.reject(fileId, '同じ id の依頼を処理したことがあります')
      return
    }
    // チャットのスレッドから出た依頼なら、返事をそのスレッドに流せるように覚える（形を確かめる前に。断ったことも流す）
    try {
      const thread = (JSON.parse(text) as { thread?: unknown }).thread
      if (typeof thread === 'string') linkRequest(this.p, fileId, thread)
    } catch {
      // JSON でなければ、下で断る
    }
    let req: OyaRequest
    try {
      req = parseRequest(text, fileId)
    } catch (e) {
      this.reject(fileId, (e as Error).message)
      return
    }
    try {
      if (req.to) {
        if (!this.remote?.enabled()) throw new OyaError('ほかの PC への依頼（to）を送る設定がありません（大家の合言葉を決めてください）')
        const sent = await this.remote.send(req, JSON.parse(text) as Record<string, unknown>)
        if (sent !== 'local') {
          this.store.writeResult(req.id, 'sent', { pc: sent.pcName, kind: req.kind })
          return
        }
      }
      if (req.kind === 'run') await this.runRequest(req)
      else if (req.kind === 'propose-job') this.proposeJob(req)
      else this.proposeTemplate(req)
    } catch (e) {
      if (e instanceof IdInUseError) this.rejectUnlessUsed(req.id, e.message)
      else this.reject(req.id, (e as Error).message)
    }
  }

  /** 断る。ただし、同じ id の作業（返事か結果の置き場）がすでにあれば、その返事を上書きしないように、ログにだけ書く */
  private rejectUnlessUsed(id: string, reason: string): void {
    if (this.store.readResult(id) || existsSync(join(this.p.reports, id))) this.log(`断った（同じ id の作業があるので、返事は書かない）: ${id}: ${reason}`)
    else this.reject(id, reason)
  }

  private reject(id: string, reason: string): void {
    this.store.writeResult(id, 'rejected', { reason })
    this.log(`断った: ${id}: ${reason}`)
  }

  private template(name: string): Template {
    const { items, errors } = this.store.templates()
    const t = items.get(name)
    if (t) return t
    const err = errors.find((e) => e.name === name)
    throw new OyaError(err ? `ひな形 ${name} が読めません: ${err.error}` : `ひな形がありません: ${name}`)
  }

  private async runRequest(req: RunRequest): Promise<void> {
    const t = this.template(req.template)
    checkArgs(t, req.args)
    if (req.message && !t.message) throw new OyaError(`ひな形 ${t.name} には自由文（message）を送れません`)
    await this.start(req.id, t, req.args, { template: t.name }, t.ttlSec, req.message)
  }

  /** 作業セッションを作る */
  /** 動いている作業（返事が started のもの）の数。ひな形か、定期の作業の名前で絞る */
  private startedCount(f: (r: Result) => boolean): number {
    return this.store.results().filter((r) => r.status === 'started' && f(r)).length
  }

  /**
   * 作業セッションを作る。ひな形が as_tab なら、ひな形ごとの 1 つのセッション（印 owner=oya・template・mode=tabs）に
   * タブを足す（なければ、そのセッションを作る）。どちらも、返事にタブの id を書き、終わりはタブで判断する
   */
  private async start(id: string, t: Template, args: Record<string, string>, labels: Record<string, string>, ttlSec: number, message?: string): Promise<void> {
    // タブを入れるセッション（mode=tabs）は、依頼ごとのセッションの数に入れない
    const running =
      (t.asTab ? this.startedCount((r) => r.template === t.name) : (await this.hub.list({ ...OWNER, template: t.name })).filter((s) => s.labels.mode !== 'tabs').length) +
      this.startingCount(`t:${t.name}`)
    if (running >= t.maxRunning) throw new OyaError(`ひな形 ${t.name} の作業が、同時に動かせる数（${t.maxRunning}）に達しています`)
    const reportDir = join(this.p.reports, id)
    // 置き場がすでにあれば、ほかの作業のもの。使い回すと、その作業の入力や結果を取り違えるので始めない
    if (existsSync(reportDir) || existsSync(join(this.p.inputs, id))) throw new IdInUseError(`同じ id（${id}）の作業の置き場がすでにあります`)
    mkdirSync(reportDir, { recursive: true })
    let inputDir: string | undefined
    if (t.hostPre) {
      inputDir = join(this.p.inputs, id)
      mkdirSync(inputDir, { recursive: true })
      const keys = [`t:${t.name}`, ...(labels.job ? [`j:${labels.job}`] : [])]
      for (const k of keys) this.starting.set(k, this.startingCount(k) + 1)
      let ok: boolean
      try {
        ok = await this.hostPre(id, t, args, inputDir, labels.job)
      } finally {
        for (const k of keys) this.starting.set(k, this.startingCount(k) - 1)
      }
      if (!ok) return
    }
    const launch = buildLaunch(t, args, reportDir, id, process.platform, inputDir)
    let sessionName: string
    let tab: string | undefined
    if (t.asTab) {
      const tabSpec = { name: labels.job ? `${labels.job} ${id.slice(-4)}` : id.slice(-6), command: launch.command, cwd: launch.cwd, agent: 'claude' }
      const [shared] = await this.hub.list({ ...OWNER, template: t.name, mode: 'tabs' })
      if (shared) {
        tab = (await this.hub.addTab(shared.id, tabSpec)).id
        sessionName = shared.name
      } else {
        // タブを入れるセッションには期限を付けない（期限はタブごとに、大家デーモンが見る）
        const s = await this.hub.createSession({ name: t.name, group: t.group, tab: tabSpec, labels: { ...OWNER, template: t.name, mode: 'tabs' } })
        tab = s.tabs[0]?.id
        sessionName = s.name
      }
    } else {
      const s = await this.hub.createSession({
        name: `${t.name}-${id.slice(-6)}`,
        group: t.group,
        tab: { name: t.name, command: launch.command, cwd: launch.cwd, agent: 'claude' },
        labels: { ...OWNER, template: t.name, req: id, ...labels },
        ttlSec,
      })
      tab = s.tabs[0]?.id
      sessionName = s.name
    }
    this.store.writeResult(id, 'started', {
      session: sessionName,
      tab,
      template: t.name,
      ...(labels.job ? { job: labels.job } : {}),
      ...(t.asTab ? { mode: 'tab', startedAt: this.now().getTime(), ttlSec } : {}),
    })
    this.log(`作った: ${id}: ${sessionName}${t.asTab ? ' のタブ' : ''}（${launch.command}）`)
    if (message && tab) {
      const send = this.sendMessage(id, tab, message).finally(() => this.pendingSends.delete(send))
      this.pendingSends.add(send)
    }
  }

  private startingCount(key: string): number {
    return this.starting.get(key) ?? 0
  }

  /**
   * ひな形の host_pre のコマンドを、ホストで動かす。失敗したら返事に failed を書き、false を返す（セッションは作らない）。
   * コマンドの出力はホストのログにだけ書き、返事には理由（終了コードか時間切れ）だけを書く
   */
  private async hostPre(id: string, t: Template, args: Record<string, string>, inputDir: string, job?: string): Promise<boolean> {
    const env: Record<string, string> = { OYA_INPUT_DIR: inputDir, OYA_REQUEST_ID: id, ...(job ? { OYA_JOB: job } : {}) }
    for (const [k, v] of Object.entries(args)) env[argEnvName(k)] = v
    const logPath = hostPreLogPath(this.p.log, id)
    this.log(`ホストのコマンドを動かす: ${id}: ${JSON.stringify(t.hostPre)}`)
    const r = await this.runHostPre({ command: t.hostPre!, env, cwd: this.p.hostScripts, timeoutSec: t.hostPreTimeoutSec, logPath }).catch(
      (e: Error) => ({ ok: false as const, reason: `ホストのコマンドを動かせません: ${e.message}` }),
    )
    if (r.ok) {
      this.log(`ホストのコマンドが終わった: ${id}`)
      return true
    }
    this.store.writeResult(id, 'failed', { template: t.name, ...(job ? { job } : {}), reason: r.reason })
    this.log(`失敗した: ${id}: ${r.reason}（出力は ${logPath}）`)
    this.notify(`大家の作業が失敗しました: ${job ? `定期の作業 ${job}` : t.name}`, r.reason)
    return false
  }

  /** 入力待ちになってから、自由文を送る（コマンドには埋め込まない） */
  private async sendMessage(id: string, tab: string, message: string): Promise<void> {
    try {
      await this.hub.wait(tab, ['idle'], this.limits.messageWaitSec)
      await this.hub.send(tab, message)
      this.log(`自由文を送った: ${id}`)
    } catch (e) {
      this.log(`自由文を送れなかった: ${id}: ${(e as Error).message}`)
      const r = this.store.readResult(id)
      if (r?.status === 'started') this.store.writeResult(id, 'started', { note: `自由文を送れませんでした: ${(e as Error).message}` })
    }
  }

  // ---- 案 ----

  private checkPending(): void {
    if (this.store.proposalIds().length >= this.limits.maxPending) throw new OyaError(`承認を待つ案が多すぎます（${this.limits.maxPending} 件まで）`)
  }

  private proposeJob(req: ProposeJobRequest): void {
    if (!NAME_RE.test(req.name)) throw new OyaError('定期の作業の名前は、英小文字・数字・- で 40 文字までにしてください')
    this.checkPending()
    const jobs = this.store.jobs()
    if (req.remove) {
      if (!jobs.items.has(req.name) && !jobs.errors.some((e) => e.name === req.name)) throw new OyaError(`定期の作業がありません: ${req.name}`)
    } else {
      const b = req.body!
      const t = this.template(b.template)
      if (!t.schedulable) throw new OyaError(`ひな形 ${t.name} は、定期の作業に使えません（schedulable: false）`)
      checkArgs(t, b.args)
      let cron
      try {
        cron = parseCron(b.every)
      } catch (e) {
        throw new OyaError((e as Error).message)
      }
      if (minIntervalMinutes(cron) < this.limits.minJobIntervalMin) throw new OyaError(`間隔が短すぎます（${this.limits.minJobIntervalMin} 分以上にしてください）`)
      if (b.timeout !== undefined) {
        try {
          parseDuration(b.timeout)
        } catch {
          throw new OyaError(`timeout の書き方が違います: ${b.timeout}`)
        }
      }
      if (!jobs.items.has(req.name) && jobs.items.size >= this.limits.maxJobs) throw new OyaError(`定期の作業が多すぎます（${this.limits.maxJobs} 件まで）`)
    }
    this.store.writeProposal({
      id: req.id,
      kind: req.kind,
      name: req.name,
      ...(req.remove ? { remove: true } : { body: req.body }),
      reason: req.reason,
      created: this.now().toISOString(),
    })
    this.store.writeResult(req.id, 'pending', { kind: req.kind, name: req.name })
    this.log(`案を受け付けた: ${req.id}: 定期の作業 ${req.name}${req.remove ? '（消す）' : ''}`)
    this.notify(PENDING_TITLE, `定期の作業 ${req.name}${req.remove ? 'を消す' : ''}（${req.id}）${req.reason ? `: ${req.reason}` : ''}`)
  }

  private proposeTemplate(req: ProposeTemplateRequest): void {
    this.checkPending()
    // host_pre はホストで任意のコマンドを動かせるので、Claude の案には書かせない（人がひな形に手で書く）
    if (parseTemplate(req.name, req.body).hostPre) throw new OyaError('host_pre（ホストで動かすコマンド）は、ひな形の案には書けません。人がひな形のファイルに手で書きます')
    this.store.writeProposal({ id: req.id, kind: req.kind, name: req.name, body: req.body, reason: req.reason, created: this.now().toISOString() })
    this.store.writeResult(req.id, 'pending', { kind: req.kind, name: req.name })
    this.log(`案を受け付けた: ${req.id}: ひな形 ${req.name}`)
    this.notify(PENDING_TITLE, `ひな形 ${req.name}（${req.id}）${req.reason ? `: ${req.reason}` : ''}`)
  }

  // ---- 作業の終わり ----

  /** 動いている作業の返事を、セッションの状態と結果のファイルから書き直す */
  async reconcile(): Promise<HubSession[]> {
    let sessions = await this.hub.list(OWNER)
    const tabOf = (r: Result): { session: HubSession; tab: HubSession['tabs'][number] } | null => {
      for (const s of sessions) {
        const tab = r.tab ? s.tabs.find((x) => x.id === r.tab) : s.labels.req === r.id ? s.tabs[0] : undefined
        if (tab) return { session: s, tab }
      }
      return null
    }
    // タブで作った作業は、期限（ttl）を過ぎたらタブを閉じる（セッションの期限の代わり）
    let closed = false
    for (const r of this.store.results()) {
      if (r.mode !== 'tab' || typeof r.startedAt !== 'number' || typeof r.ttlSec !== 'number') continue
      if (this.now().getTime() - r.startedAt < r.ttlSec * 1000) continue
      const found = tabOf(r)
      if (!found) continue
      try {
        if (found.session.tabs.length > 1) await this.hub.removeTab(found.tab.id)
        else await this.hub.removeSession(found.session.id)
        closed = true
        this.log(`期限を過ぎたので、タブを閉じた: ${r.id}`)
      } catch (e) {
        this.log(`タブを閉じられなかった: ${r.id}: ${(e as Error).message}`)
      }
    }
    if (closed) sessions = await this.hub.list(OWNER)
    for (const r of this.store.results()) {
      if (r.status !== 'started') continue
      const found = tabOf(r)
      const tab = found?.tab
      const reported = hasFiles(join(this.p.reports, r.id))
      if (reported && (!tab || tab.state === 'idle' || tab.conn === 'exited')) {
        this.finish(r, 'done')
      } else if (!found) {
        this.finish(r, 'failed', r.mode === 'tab' ? 'タブが閉じられました（期限切れか、人が閉じた）' : 'セッションが消えました（期限切れか、人が消した）')
      } else if (tab?.conn === 'exited') {
        this.finish(r, 'failed', `プロセスが終わりました${tab.exitCode !== undefined ? `（終了コード ${tab.exitCode}）` : ''}`)
      }
    }
    return sessions
  }

  private finish(r: Result, status: 'done' | 'failed', reason?: string): void {
    this.store.writeResult(r.id, status, reason ? { reason } : {})
    this.log(`${status === 'done' ? '終わった' : '失敗した'}: ${r.id}${reason ? `: ${reason}` : ''}`)
    const what = r.job ? `定期の作業 ${r.job}` : (r.template ?? '作業')
    this.notify(status === 'done' ? `大家の作業が終わりました: ${what}` : `大家の作業が失敗しました: ${what}`, reason ?? `依頼 ${r.id}`, r.session)
  }

  // ---- 定期の作業 ----

  /** その分に動かす定期の作業を動かす（同じ分に何度呼んでも 1 回だけ） */
  async tick(): Promise<void> {
    const d = this.now()
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}${pad(d.getHours())}${pad(d.getMinutes())}`
    for (const job of this.store.jobs().items.values()) {
      let cron
      try {
        cron = parseCron(job.every)
      } catch (e) {
        this.log(`定期の作業 ${job.name} の時刻が読めません: ${(e as Error).message}`)
        continue
      }
      if (!cronMatches(cron, d)) continue
      const id = `job-${job.name}-${stamp}`
      if (this.store.readResult(id) || existsSync(join(this.p.reports, id))) continue
      try {
        const running =
          (await this.hub.list({ ...OWNER, job: job.name })).length + this.startedCount((r) => r.job === job.name && r.mode === 'tab') + this.startingCount(`j:${job.name}`)
        if (running > 0) {
          this.log(`定期の作業 ${job.name}: 前の回がまだ動いているので、この回は実行しない`)
          continue
        }
        const t = this.template(job.template)
        if (!t.schedulable) throw new OyaError(`ひな形 ${t.name} は、定期の作業に使えません（schedulable: false）`)
        await this.start(id, t, job.args, { template: t.name, job: job.name }, job.timeoutSec)
      } catch (e) {
        this.store.writeResult(id, 'failed', { job: job.name, reason: (e as Error).message })
        this.log(`定期の作業 ${job.name} を動かせなかった: ${(e as Error).message}`)
      }
    }
  }

  // ---- koya ----

  /**
   * koya がセッションと同じ PATH にあるかを確かめる。なければログに書き、ブラウザ（と nagaya-tray）に知らせる。
   * 受付・作業セッション・チャットは、どれも koya を起動するので、なければ動かない
   */
  async checkKoya(): Promise<boolean> {
    const found = await this.locateKoya().catch(() => null)
    if (!found) {
      if (!this.koyaMissing) {
        this.koyaMissing = true
        const where = process.platform === 'win32' ? 'nagaya-tray の PATH' : `ログインシェル（${process.env.SHELL ?? '/bin/bash'} -l）の PATH`
        this.log(`警告: koya が見つかりません（${where}）。受付・作業セッション・チャットは動きません`)
        this.notify('大家: koya が見つかりません', `${where} に koya がありません。koya を入れるか、PATH に koya の場所を足してから、nagaya を起動し直してください`)
      }
      return false
    }
    if (this.koyaMissing) this.log(`koya が見つかりました: ${found}`)
    this.koyaMissing = false
    return true
  }

  // ---- 一覧 ----

  /** ひな形と定期の作業の一覧（status.json と、ほかの PC に公開する一覧で共通） */
  catalog(): { templates: unknown[]; jobs: unknown[] } {
    return {
      templates: [...this.store.templates().items.values()].map((t) => ({
        name: t.name,
        skill: t.skill,
        args: t.args,
        message: t.message,
        schedulable: t.schedulable,
        maxRunning: t.maxRunning,
      })),
      jobs: [...this.store.jobs().items.values()].map((j) => ({ name: j.name, every: j.every, template: j.template, args: j.args })),
    }
  }

  writeStatus(sessions: HubSession[]): void {
    const templates = this.store.templates()
    const jobs = this.store.jobs()
    const proposals = this.store.proposalIds().flatMap((id) => {
      try {
        const p = this.store.readProposal(id)
        return [{ id, kind: p.kind, name: p.name, remove: p.remove === true }]
      } catch {
        return []
      }
    })
    writeJson(this.p.status, {
      updated: this.now().toISOString(),
      sessions: sessions.map((s) => ({
        name: s.name,
        template: s.labels.template,
        req: s.labels.req,
        job: s.labels.job,
        tabs: s.tabs.map((t) => ({ id: t.id, state: t.state, conn: t.conn })),
      })),
      ...this.catalog(),
      proposals,
      errors: [...templates.errors.map((e) => ({ file: `templates/${e.name}.yaml`, error: e.error })), ...jobs.errors.map((e) => ({ file: `jobs/${e.name}.yaml`, error: e.error }))],
      warnings: this.koyaMissing ? ['koya が見つかりません。受付・作業セッション・チャットは動きません'] : [],
      pcs: this.remote?.pcs() ?? [],
    })
  }

  // ---- 動かし続ける ----

  /** 監視を始める。止める関数を返す */
  serve(intervals = { requestsMs: 2000, reconcileMs: 10000, tickMs: 20000, remoteMs: 30000, chatMs: 1000 }): () => void {
    ensureDirs(this.p)
    this.chat?.recover()
    void this.checkKoya()
    let running = false
    let again = false
    const cycle = async (): Promise<void> => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        do {
          again = false
          await this.processRequests()
        } while (again)
      } catch (e) {
        this.log(`依頼の処理で失敗: ${(e as Error).message}`)
      } finally {
        running = false
      }
    }
    const status = async (): Promise<void> => {
      try {
        this.writeStatus(await this.reconcile())
      } catch (e) {
        this.log(`作業の確認で失敗: ${(e as Error).message}`)
      }
    }
    const tick = async (): Promise<void> => {
      try {
        await this.tick()
      } catch (e) {
        this.log(`定期の作業で失敗: ${(e as Error).message}`)
      }
    }
    // コンテナから書かれたファイルは、fs.watch で気づけないことがあるので、決まった間隔でも見る
    let watcher: FSWatcher | null = null
    try {
      watcher = watch(this.p.requests, () => void cycle())
    } catch {
      watcher = null
    }
    let syncing = false
    const remote = async (): Promise<void> => {
      if (!this.remote || syncing) return
      syncing = true
      try {
        await this.remote.sync()
        // 受け取った依頼は requests/ に置かれるので、すぐ処理する
        await cycle()
      } catch (e) {
        this.log(`ほかの PC とのやり取りで失敗: ${(e as Error).message}`)
      } finally {
        syncing = false
      }
    }
    const timers = [
      setInterval(() => void cycle(), intervals.requestsMs),
      setInterval(() => void status(), intervals.reconcileMs),
      setInterval(() => void tick(), intervals.tickMs),
      setInterval(() => void remote(), intervals.remoteMs),
      // koya を後から入れたときに気づけるように、ときどき確かめ直す
      setInterval(() => void this.checkKoya(), 5 * 60_000),
      setInterval(() => {
        try {
          this.chat?.check()
        } catch (e) {
          this.log(`チャットで失敗: ${(e as Error).message}`)
        }
      }, intervals.chatMs),
    ]
    void cycle().then(status).then(tick).then(remote)
    return () => {
      watcher?.close()
      for (const t of timers) clearInterval(t)
    }
  }

  /** 作業セッションの状態が変わったときに呼ぶ（入力待ちになったら、結果のファイルを見る） */
  onStateChange(): void {
    void this.reconcile()
      .then((s) => this.writeStatus(s))
      .catch((e: Error) => this.log(`作業の確認で失敗: ${e.message}`))
  }
}

const pad = (n: number): string => String(n).padStart(2, '0')

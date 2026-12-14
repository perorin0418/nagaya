/**
 * 操作の窓口で呼べる機能（同じ PC のプログラム・CLI から呼ぶ）。
 * ブラウザから呼ぶ機能（host/api.ts）と違い、セッション・タブ・グループを名前でも指定でき、
 * 状態の待ち合わせ・入力・画面の読み出しといった、bot を動かすための機能を持つ。
 * 引数は外から届くので、形を確かめてから使う。
 */
import type { DetectResult } from '@shared/detect'
import type { AgentState, Layout, NewTabInput, SessionConfig, SessionGroup, TabConfig } from '@shared/types'
import type { ConnInfo } from '../host/terminals'
import type { SessionStore } from '../store'
import { CONTROL_PROTOCOL, type ControlEvent } from './protocol'
import { findGroup, findSession, findTab, keyToData, matchLabels } from './resolve'

export interface ControlApiDeps {
  store: SessionStore
  terminals: {
    state(id: string): AgentState
    conn(id: string): ConnInfo
    input(id: string, data: string): void
    restart(id: string): Promise<void>
    explain(id: string): DetectResult | null
    text(id: string, lines?: number): Promise<string[] | null>
  }
  /** セッションを消す（タブの表示も忘れる） */
  removeSession(id: string, reason: 'request'): void
  /** タブを忘れる（タブを閉じたとき） */
  forgetTab(tabId: string): void
  /** 状態の変化などを受け取る（やめる関数を返す） */
  subscribe(cb: (e: ControlEvent) => void): () => void
  info(): { platform: string; version: string }
  /** ブラウザ（と PC のトレイ）に知らせる。なければ notify は使えない */
  notify?(n: { title: string; body: string; session: string | null }): void
  /** 宅配ボックスのバケットを読み書きする一時的な AWS の権限（大家のほかの PC とのやり取り。docs/oya.md）。なければ使えない */
  aws?(): Promise<AwsSession>
  now?: () => number
  /** 待つ（テストで差し替える） */
  sleep?: (ms: number) => Promise<void>
}

/** 宅配ボックスのバケットと、それを読み書きする一時的な権限（人のロール） */
export interface AwsSession {
  region: string
  bucket: string
  pcId: string
  pcName: string
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
  /** 期限（ミリ秒の時刻） */
  expiresAt: number
}

/** 理由の分かる失敗（CLI の終了コードにする） */
export class ControlError extends Error {
  constructor(
    message: string,
    readonly code: 'timeout' | 'exited' | 'removed' | 'bad-request',
  ) {
    super(message)
  }
}

export interface CallContext {
  /** つなぐ側がいなくなったら止める */
  signal?: AbortSignal
}

/** 待ち合わせで、プロセスが終わったことを表す名前 */
const EXITED = 'exited'
const WAIT_STATES = new Set<string>(['working', 'blocked', 'idle', 'unknown', EXITED])

/** Enter を送るまでの間（続けて送ると、Claude Code が貼り付けとみなして改行にすることがあるため） */
const ENTER_DELAY_MS = 200
/** キーを続けて送るときの間 */
const KEY_GAP_MS = 50

// ---- 引数の確かめ ----

type Params = Record<string, unknown>

function params(v: unknown): Params {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw new ControlError('引数の形が違います', 'bad-request')
  return v as Params
}
function reqStr(p: Params, k: string, label: string): string {
  const v = p[k]
  if (typeof v !== 'string' || !v) throw new ControlError(`${label}（${k}）を指定してください`, 'bad-request')
  return v
}
function optStr(p: Params, k: string): string | undefined {
  const v = p[k]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new ControlError(`${k} が文字列ではありません`, 'bad-request')
  return v
}
function optNum(p: Params, k: string): number | undefined {
  const v = p[k]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new ControlError(`${k} が 0 以上の数ではありません`, 'bad-request')
  return v
}
function optLabels(p: Params, k: string): Record<string, string> | undefined {
  const v = p[k]
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'object' || Array.isArray(v)) throw new ControlError(`${k} の形が違います`, 'bad-request')
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(v)) {
    if (typeof val !== 'string') throw new ControlError(`${k}.${key} が文字列ではありません`, 'bad-request')
    out[key] = val
  }
  return Object.keys(out).length > 0 ? out : undefined
}
function tabInput(v: unknown): NewTabInput {
  const o = params(v)
  const s = (k: string, def = ''): string => (typeof o[k] === 'string' ? (o[k] as string) : def)
  return {
    name: s('name'),
    host: s('host'),
    command: s('command'),
    cwd: s('cwd'),
    agent: s('agent', 'claude'),
    autoReconnect: o.autoReconnect === true,
    reconnectCommand: s('reconnectCommand'),
  }
}

/** 見つからないなどの失敗を、引数の誤りとして返す */
function lookup<T>(f: () => T): T {
  try {
    return f()
  } catch (e) {
    if (e instanceof ControlError) throw e
    throw new ControlError((e as Error).message, 'bad-request')
  }
}

// ---- 返す形 ----

export interface TabView {
  id: string
  /** 1 から数えた番号 */
  index: number
  name: string
  host: string
  command: string
  cwd: string
  agent: string
  state: AgentState
  conn: ConnInfo['status']
  exitCode?: number
}

export interface SessionView {
  id: string
  name: string
  group: { id: string; name: string } | null
  labels: Record<string, string>
  removeOnExit: boolean
  /** 自動で消す時刻（ISO 8601。なければ null） */
  expiresAt: string | null
  tabs: TabView[]
}

export class ControlApi {
  private readonly methods: Record<string, (p: Params, ctx: CallContext) => unknown>
  /** タブごとの、状態が変わった回数（「送ってから変わったか」を見るため） */
  private readonly seq = new Map<string, number>()
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>

  constructor(private readonly deps: ControlApiDeps) {
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    deps.subscribe((e) => {
      if (e.type === 'state' || e.type === 'conn') this.seq.set(e.tab, (this.seq.get(e.tab) ?? 0) + 1)
      else if (e.type === 'session-removed') this.prune()
    })
    const { store, terminals } = deps
    const layout = (): Layout => store.layout()

    this.methods = {
      info: () => ({ ...deps.info(), protocol: CONTROL_PROTOCOL }),

      /** ブラウザに知らせる（大家の作業が終わった・承認を待つ案がある、など） */
      notify: (p) => {
        if (!deps.notify) throw new ControlError('この中継機は知らせを出せません', 'bad-request')
        const title = reqStr(p, 'title', '題名').slice(0, 200)
        const body = (optStr(p, 'body') ?? '').slice(0, 2000)
        const ref = optStr(p, 'session')
        const session = ref ? (lookup(() => findSession(layout(), ref)).id) : null
        deps.notify({ title, body, session })
        return { notified: true }
      },

      /** 宅配ボックスのバケットを読み書きする一時的な権限（リモート接続にログインしていて、サイトに宅配ボックスがあるときだけ） */
      aws: async () => {
        if (!deps.aws) throw new ControlError('この中継機は AWS の権限を出せません', 'bad-request')
        return await deps.aws()
      },

      list: (p) => {
        const labels = optLabels(p, 'labels')
        const l = layout()
        return {
          groups: l.groups.map((g) => ({ id: g.id, name: g.name })),
          sessions: l.sessions.filter((s) => matchLabels(s, labels)).map((s) => this.sessionView(s, l.groups)),
        }
      },

      createSession: (p) => {
        const name = reqStr(p, 'name', 'セッションの名前')
        const labels = optLabels(p, 'labels')
        if (p.ifNotExists === true) {
          const same = layout().sessions.filter((s) => s.name === name && matchLabels(s, labels))
          if (same.length > 0) return { created: false, session: this.sessionView(same[0], layout().groups) }
        }
        const groupRef = optStr(p, 'group')
        let groupId: string | null = null
        if (groupRef) {
          // なければ、その名前で作る
          groupId = lookup(() => findGroup(layout(), groupRef))?.id ?? store.createGroup(groupRef).id
        }
        const ttlSec = optNum(p, 'ttlSec')
        const s = store.create({
          name,
          groupId,
          tab: tabInput(p.tab),
          labels,
          removeOnExit: p.removeOnExit === true,
          expiresAt: ttlSec !== undefined ? this.now() + ttlSec * 1000 : undefined,
        })
        return { created: true, session: this.sessionView(s, layout().groups) }
      },

      removeSession: (p) => {
        const s = lookup(() => findSession(layout(), reqStr(p, 'session', 'セッション')))
        deps.removeSession(s.id, 'request')
        return { removed: [s.id] }
      },

      /** 印の合うセッションをまとめて消す（印を 1 つ以上指定する。すべてを消さないように） */
      removeSessions: (p) => {
        const labels = optLabels(p, 'labels')
        if (!labels) throw new ControlError('まとめて消すときは、印（labels）を 1 つ以上指定してください', 'bad-request')
        const ids = layout()
          .sessions.filter((s) => matchLabels(s, labels))
          .map((s) => s.id)
        for (const id of ids) deps.removeSession(id, 'request')
        return { removed: ids }
      },

      addTab: (p) => {
        const s = lookup(() => findSession(layout(), reqStr(p, 'session', 'セッション')))
        const after = optStr(p, 'after')
        const afterId = after ? lookup(() => findTab(layout(), `${s.id}:${after}`)).tab.id : null
        const tab = store.addTab(s.id, tabInput(p.tab), afterId)
        const fresh = store.get(s.id)!
        return this.tabView(tab, fresh.tabs.findIndex((t) => t.id === tab.id))
      },

      removeTab: (p) => {
        const { session, tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        if (session.tabs.length <= 1) throw new ControlError('最後の 1 枚のタブは閉じられません（セッションごと消してください）', 'bad-request')
        deps.forgetTab(tab.id)
        store.removeTab(tab.id)
        return { removed: tab.id }
      },

      createGroup: (p) => {
        const name = reqStr(p, 'name', 'グループの名前')
        if (p.ifNotExists === true) {
          const g = lookup(() => findGroup(layout(), name))
          if (g) return { created: false, group: { id: g.id, name: g.name } }
        }
        const g = store.createGroup(name)
        return { created: true, group: { id: g.id, name: g.name } }
      },

      renameGroup: (p) => {
        const g = lookup(() => findGroup(layout(), reqStr(p, 'group', 'グループ')))
        if (!g) throw new ControlError(`グループが見つかりません: ${p.group}`, 'bad-request')
        store.renameGroup(g.id, reqStr(p, 'name', '新しい名前'))
        return { id: g.id, name: store.group(g.id)!.name }
      },

      /** グループを消す（中のセッションは消さず「グループなし」に移る） */
      removeGroup: (p) => {
        const g = lookup(() => findGroup(layout(), reqStr(p, 'group', 'グループ')))
        if (!g) throw new ControlError(`グループが見つかりません: ${p.group}`, 'bad-request')
        store.removeGroup(g.id)
        return { removed: g.id }
      },

      state: (p) => {
        const { session, tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        return { session: session.id, ...this.tabView(tab, session.tabs.indexOf(tab)), seq: this.seq.get(tab.id) ?? 0 }
      },

      restart: async (p) => {
        const { tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        await terminals.restart(tab.id)
        return { restarted: tab.id }
      },

      explain: (p) => {
        const { tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        return terminals.explain(tab.id)
      },

      /** 文字を送る（enter なら、少し間を置いて Enter も送る）。送る前の、状態が変わった回数を返す */
      send: async (p) => {
        const { tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        const text = optStr(p, 'text') ?? ''
        const seq = this.seq.get(tab.id) ?? 0
        if (text) terminals.input(tab.id, text)
        if (p.enter === true) {
          if (text) await this.sleep(ENTER_DELAY_MS)
          terminals.input(tab.id, '\r')
        }
        return { tab: tab.id, seq }
      },

      /** キーを送る（enter・esc・1 など。続けて送るときは少し間を置く） */
      key: async (p) => {
        const { tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        const keys = p.keys
        if (!Array.isArray(keys) || keys.length === 0 || !keys.every((k) => typeof k === 'string'))
          throw new ControlError('キー（keys）を 1 つ以上指定してください', 'bad-request')
        const data = lookup(() => (keys as string[]).map(keyToData))
        const seq = this.seq.get(tab.id) ?? 0
        for (let i = 0; i < data.length; i++) {
          if (i > 0) await this.sleep(KEY_GAP_MS)
          terminals.input(tab.id, data[i])
        }
        return { tab: tab.id, seq }
      },

      /** 画面の文字（lines を渡すと、さかのぼって最後の lines 行） */
      screen: async (p) => {
        const { tab } = lookup(() => findTab(layout(), reqStr(p, 'tab', 'タブ')))
        const lines = optNum(p, 'lines')
        return { tab: tab.id, lines: (await terminals.text(tab.id, lines)) ?? [] }
      },

      wait: (p, ctx) => this.wait(p, ctx),
    }
  }

  /** 機能を呼ぶ（知らない名前はエラー） */
  async call(method: string, p: unknown, ctx: CallContext = {}): Promise<unknown> {
    const f = Object.prototype.hasOwnProperty.call(this.methods, method) ? this.methods[method] : undefined
    if (!f) throw new ControlError(`知らない機能です: ${method}`, 'bad-request')
    return await f(params(p), ctx)
  }

  /**
   * タブの状態が states のどれかになるまで待つ（exited はプロセスが終わったこと）。
   * afterSeq を渡すと、状態がその回数より後に変わってからのものだけを見る（送った直後に、前の状態で返らないように）
   */
  private wait(p: Params, ctx: CallContext): Promise<unknown> {
    const { session, tab } = lookup(() => findTab(this.deps.store.layout(), reqStr(p, 'tab', 'タブ')))
    const raw = p.states
    if (!Array.isArray(raw) || raw.length === 0 || !raw.every((s) => typeof s === 'string' && WAIT_STATES.has(s)))
      throw new ControlError(`待つ状態（states）を指定してください: ${[...WAIT_STATES].join('・')}`, 'bad-request')
    const states = new Set(raw as string[])
    const timeoutSec = optNum(p, 'timeoutSec')
    const afterSeq = optNum(p, 'afterSeq')
    const tabId = tab.id

    const current = (): string | null => {
      if (afterSeq !== undefined && (this.seq.get(tabId) ?? 0) <= afterSeq) return null
      const conn = this.deps.terminals.conn(tabId)
      if (conn.status === 'exited') return states.has(EXITED) ? EXITED : null
      const st = this.deps.terminals.state(tabId)
      return states.has(st) ? st : null
    }
    const result = (state: string) => ({ session: session.id, ...this.tabView(tab, session.tabs.indexOf(tab)), reached: state, seq: this.seq.get(tabId) ?? 0 })

    const now = current()
    if (now) return Promise.resolve(result(now))

    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const done = (f: () => void): void => {
        unsubscribe()
        if (timer) clearTimeout(timer)
        ctx.signal?.removeEventListener('abort', onAbort)
        f()
      }
      const onAbort = (): void => done(() => reject(new ControlError('やめました', 'bad-request')))
      const unsubscribe = this.deps.subscribe((e) => {
        if (e.type === 'session-removed' && e.session === session.id) {
          done(() => reject(new ControlError(`セッションが消えました: ${session.name}`, 'removed')))
          return
        }
        if ((e.type !== 'state' && e.type !== 'conn') || e.tab !== tabId) return
        const st = current()
        if (st) {
          done(() => resolve(result(st)))
          return
        }
        if (e.type === 'conn' && e.conn === 'exited' && !states.has(EXITED)) {
          const code = this.deps.terminals.conn(tabId).exitCode
          done(() => reject(new ControlError(`待っているあいだにプロセスが終わりました${code !== undefined ? `（終了コード ${code}）` : ''}`, 'exited')))
        }
      })
      if (timeoutSec !== undefined) {
        timer = setTimeout(
          () => done(() => reject(new ControlError(`${timeoutSec} 秒待っても ${[...states].join('・')} になりませんでした（今は ${this.deps.terminals.state(tabId)}）`, 'timeout'))),
          timeoutSec * 1000,
        )
      }
      if (ctx.signal?.aborted) onAbort()
      else ctx.signal?.addEventListener('abort', onAbort)
    })
  }

  private tabView(t: TabConfig, i: number): TabView {
    const c = this.deps.terminals.conn(t.id)
    return {
      id: t.id,
      index: i + 1,
      name: t.name,
      host: t.host,
      command: t.command,
      cwd: t.cwd,
      agent: t.agent,
      state: this.deps.terminals.state(t.id),
      conn: c.status,
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    }
  }

  sessionView(s: SessionConfig, groups: SessionGroup[]): SessionView {
    const g = s.groupId ? groups.find((x) => x.id === s.groupId) : undefined
    return {
      id: s.id,
      name: s.name,
      group: g ? { id: g.id, name: g.name } : null,
      labels: { ...(s.labels ?? {}) },
      removeOnExit: s.removeOnExit === true,
      expiresAt: s.expiresAt !== undefined ? new Date(s.expiresAt).toISOString() : null,
      tabs: s.tabs.map((t, i) => this.tabView(t, i)),
    }
  }

  /** 消えたタブの数を忘れる */
  private prune(): void {
    const ids = this.deps.store.tabIds()
    for (const id of [...this.seq.keys()]) if (!ids.has(id)) this.seq.delete(id)
  }
}

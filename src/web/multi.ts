/**
 * ブラウザ版: つながっているすべての PC（中継機）を束ねる。
 * - ロビーで見つけた PC ごとに PcLink を持ち、セッション一覧をまとめる（グループ・セッションに pcId を付ける）
 * - タブ・セッション・グループの ID から、どの PC への操作かを振り分ける
 * - 一度見つけた PC は覚えておき、いまつながっていなくても「オフライン」として出す
 * 画面（DOM）には依存しない。
 */
import type { DetectResult } from '@shared/detect'
import type { StreamAction, TabStatus } from '@shared/remote/protocol'
import type { Layout, PcView, RulesPayload } from '@shared/types'
import { Lobby, PcLink, protoMatches, type PcInfo, type PubSub } from './link'

const KNOWN_KEY = 'nagaya.knownPcs'
const COLLAPSED_KEY = 'nagaya.collapsedPcs'

function readJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}

function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    // 覚えておけなくても動く
  }
}

interface PcEntry {
  id: string
  name: string
  version: string
  online: boolean
  incompatible: boolean
  link: PcLink | null
  layout: Layout
  rules: RulesPayload | null
  info: { platform: string; defaultShell: string; version: string } | null
}

export interface MultiEvents {
  /** PC の一覧・セッション一覧が変わった */
  changed?(): void
  status?(s: TabStatus): void
  stream?(tab: string, actions: StreamAction[]): void
  /** ルールが変わった（PC のどれか） */
  rules?(): void
  settings?(pcId: string, d: unknown): void
  clipboard?(text: string): void
  /** PC からの、利用者に見せる知らせ（更新に失敗したなど） */
  notice?(pcId: string, message: string, detail: string): void
}

export class MultiPc {
  private pcs = new Map<string, PcEntry>()
  private readonly lobby: Lobby
  private listeners: MultiEvents[] = []
  private connected = false
  /** タブ・セッション・グループの ID → PC の ID */
  private owner = new Map<string, string>()
  private watched: string[] = []
  /** ブラウザのタブが隠れているか（隠れているあいだは、画面と出力を送ってもらわない） */
  private paused = false

  constructor(
    private readonly client: PubSub,
    private readonly clientId: string,
  ) {
    this.lobby = new Lobby(client, clientId, () => this.onLobby())
    for (const k of readJson<{ id: string; name: string }[]>(KNOWN_KEY, [])) {
      if (typeof k?.id === 'string' && typeof k.name === 'string') this.pcs.set(k.id, this.empty(k.id, k.name, ''))
    }
  }

  on(l: MultiEvents): () => void {
    this.listeners.push(l)
    return () => {
      this.listeners = this.listeners.filter((x) => x !== l)
    }
  }

  private emit<K extends keyof MultiEvents>(k: K, ...a: Parameters<NonNullable<MultiEvents[K]>>): void {
    for (const l of this.listeners) (l[k] as ((...x: unknown[]) => void) | undefined)?.(...a)
  }

  private empty(id: string, name: string, version: string): PcEntry {
    return { id, name, version, online: false, incompatible: false, link: null, layout: { groups: [], sessions: [] }, rules: null, info: null }
  }

  start(): void {
    this.lobby.start()
  }

  /** つながった（つなぎ直した）とき */
  onConnected(): void {
    this.connected = true
    this.lobby.discover()
    for (const pc of this.pcs.values()) pc.link?.connected()
  }

  // ---- PC の一覧 ----

  private onLobby(): void {
    const found = this.lobby.pcs
    for (const info of found.values()) this.upsert(info)
    for (const pc of this.pcs.values()) {
      if (pc.online && !found.has(pc.id)) this.goOffline(pc)
    }
    this.saveKnown()
    this.emit('changed')
  }

  private upsert(info: PcInfo): void {
    let pc = this.pcs.get(info.pcId)
    if (!pc) {
      pc = this.empty(info.pcId, info.name, info.version)
      this.pcs.set(pc.id, pc)
    }
    pc.name = info.name
    pc.version = info.version
    pc.incompatible = !protoMatches(info)
    if (pc.online || pc.incompatible) return
    pc.online = true
    const link = new PcLink(this.client, pc.id, this.clientId)
    pc.link = link
    const id = pc.id
    link.on({
      layout: (l) => this.setLayout(id, l),
      status: (s) => this.emit('status', s),
      stream: (tab, a) => this.emit('stream', tab, a),
      event: (name, d) => {
        const p = this.pcs.get(id)
        if (name === 'rules' && p) {
          p.rules = d as RulesPayload
          this.emit('rules')
        } else if (name === 'settings') this.emit('settings', id, d)
        else if (name === 'clipboard' && typeof d === 'string') this.emit('clipboard', d)
        else if (name === 'notice') {
          const n = (d ?? {}) as { message?: unknown; detail?: unknown }
          this.emit('notice', id, String(n.message ?? ''), String(n.detail ?? ''))
        }
      },
    })
    link.start()
    if (this.connected) link.connected()
    // 一覧・ルール・PC の情報を取ってくる
    void link
      .rpc<Layout>('getLayout')
      .then((l) => this.setLayout(id, { groups: l.groups, sessions: l.sessions }))
      .catch(() => undefined)
    void link
      .rpc<RulesPayload>('getRules')
      .then((r) => {
        const p = this.pcs.get(id)
        if (p) p.rules = r
        this.emit('rules')
      })
      .catch(() => undefined)
    void link
      .rpc<PcEntry['info']>('info')
      .then((r) => {
        const p = this.pcs.get(id)
        if (p) p.info = r
      })
      .catch(() => undefined)
    // 見ているタブのうち、この PC のものを伝える
    link.setWatched(this.effectiveWatched().filter((t) => this.owner.get(t) === id))
  }

  private goOffline(pc: PcEntry): void {
    pc.online = false
    pc.link?.stop()
    pc.link = null
    pc.layout = { groups: [], sessions: [] }
    this.reindex()
  }

  private saveKnown(): void {
    writeJson(
      KNOWN_KEY,
      [...this.pcs.values()].map((p) => ({ id: p.id, name: p.name })),
    )
  }

  /** オフラインの PC を一覧から外す */
  forget(pcId: string): void {
    const pc = this.pcs.get(pcId)
    if (!pc || pc.online) return
    this.pcs.delete(pcId)
    this.saveKnown()
    this.emit('changed')
  }

  /** サイドバーに出す PC（名前の順） */
  list(): PcView[] {
    const collapsed = new Set(readJson<string[]>(COLLAPSED_KEY, []))
    return [...this.pcs.values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'))
      .map((p) => ({ id: p.id, name: p.name, version: p.version, online: p.online, incompatible: p.incompatible, collapsed: collapsed.has(p.id) }))
  }

  setCollapsed(pcId: string, collapsed: boolean): void {
    const set = new Set(readJson<string[]>(COLLAPSED_KEY, []))
    if (collapsed) set.add(pcId)
    else set.delete(pcId)
    writeJson(COLLAPSED_KEY, [...set])
    this.emit('changed')
  }

  // ---- セッション一覧 ----

  /** ある PC の一覧が変わった（pcId を付けて覚え、まとめ直す） */
  setLayout(pcId: string, l: Layout): Layout {
    const pc = this.pcs.get(pcId)
    if (pc) {
      pc.layout = {
        groups: l.groups.map((g) => ({ ...g, pcId })),
        sessions: l.sessions.map((s) => ({ ...s, pcId })),
      }
      this.reindex()
      // 持ち主が分かったタブがあれば、見ているタブを伝え直す
      this.setWatched(this.watched)
      this.emit('changed')
    }
    return this.layout()
  }

  private reindex(): void {
    this.owner.clear()
    for (const pc of this.pcs.values()) {
      for (const g of pc.layout.groups) this.owner.set(g.id, pc.id)
      for (const s of pc.layout.sessions) {
        this.owner.set(s.id, pc.id)
        for (const t of s.tabs) this.owner.set(t.id, pc.id)
      }
    }
  }

  /** すべての PC の一覧をまとめたもの（PC の名前の順） */
  layout(): Layout {
    const pcs = this.list()
      .map((v) => this.pcs.get(v.id)!)
      .filter((p) => p.online)
    return { groups: pcs.flatMap((p) => p.layout.groups), sessions: pcs.flatMap((p) => p.layout.sessions) }
  }

  /** ID（タブ・セッション・グループ）の持ち主の PC */
  pcOf(id: string | null | undefined): string | null {
    return id ? (this.owner.get(id) ?? null) : null
  }

  /** 何かを新しく作るときの PC（指定がなければ、つながっている最初の PC） */
  targetPc(pcId?: string | null): string {
    if (pcId && this.pcs.get(pcId)?.online) return pcId
    const first = this.list().find((p) => p.online && !p.incompatible)
    if (!first) throw new Error('つながっている PC がありません')
    return first.id
  }

  private linkOf(pcId: string | null): PcLink {
    const link = pcId ? this.pcs.get(pcId)?.link : null
    if (!link) throw new Error('その PC にはつながっていません')
    return link
  }

  /** PC の機能を呼ぶ */
  rpc<T = unknown>(pcId: string | null, method: string, ...args: unknown[]): Promise<T> {
    try {
      return this.linkOf(pcId).rpc<T>(method, ...args)
    } catch (e) {
      return Promise.reject(e)
    }
  }

  /** ID の持ち主の PC の機能を呼ぶ */
  rpcFor<T = unknown>(id: string, method: string, ...args: unknown[]): Promise<T> {
    return this.rpc<T>(this.pcOf(id), method, ...args)
  }

  /** 一覧を返す呼び出し（その PC の一覧を覚え、まとめたものを返す） */
  async rpcLayout(pcId: string | null, method: string, ...args: unknown[]): Promise<Layout> {
    const l = await this.rpc<Layout>(pcId, method, ...args)
    return this.setLayout(pcId!, l)
  }

  /** { …, layout } を返す呼び出し */
  async rpcWithLayout<T extends { layout: Layout }>(pcId: string, method: string, ...args: unknown[]): Promise<T> {
    const r = await this.rpc<T>(pcId, method, ...args)
    return { ...r, layout: this.setLayout(pcId, r.layout) }
  }

  // ---- ルール・情報 ----

  /** すべての PC のルールをまとめたもの（エラーには PC の名前を付ける） */
  rules(): RulesPayload {
    const ruleSets = new Map<string, RulesPayload['ruleSets'][number]>()
    const errors: string[] = []
    for (const pc of this.pcs.values()) {
      if (!pc.online || !pc.rules) continue
      for (const r of pc.rules.ruleSets) if (!ruleSets.has(r.agent)) ruleSets.set(r.agent, r)
      for (const e of pc.rules.errors) errors.push(`${pc.name}: ${e}`)
    }
    return { dir: '', ruleSets: [...ruleSets.values()], errors }
  }

  async reloadRules(): Promise<RulesPayload> {
    await Promise.all(
      [...this.pcs.values()]
        .filter((p) => p.link)
        .map((p) =>
          p
            .link!.rpc<RulesPayload>('reloadRules')
            .then((r) => (p.rules = r))
            .catch(() => undefined),
        ),
    )
    return this.rules()
  }

  info(pcId?: string | null): { platform: string; defaultShell: string; version: string } {
    const pc = (pcId ? this.pcs.get(pcId) : undefined) ?? [...this.pcs.values()].find((p) => p.info)
    return pc?.info ?? { platform: '', defaultShell: '', version: '' }
  }

  nameOf(pcId: string | null | undefined): string {
    return (pcId ? this.pcs.get(pcId)?.name : undefined) ?? ''
  }

  /** つながっているすべての PC */
  onlinePcs(): string[] {
    return [...this.pcs.values()].filter((p) => p.online && p.link).map((p) => p.id)
  }

  // ---- 端末（renderer/src/terminals.ts の TerminalLink） ----

  /** 見るタブ（隠れているあいだは無し） */
  private effectiveWatched(): string[] {
    return this.paused ? [] : this.watched
  }

  /**
   * ブラウザのタブが隠れた・戻った。隠れているあいだは画面と出力を止める（料金を抑えるため。状態は届き続ける）。
   * 戻ったら、見ているタブの画面を送り直してもらう
   */
  setPaused(paused: boolean): void {
    if (this.paused === paused) return
    this.paused = paused
    this.setWatched(this.watched)
  }

  setWatched(tabs: string[]): void {
    this.watched = tabs
    const eff = this.effectiveWatched()
    for (const pc of this.pcs.values()) pc.link?.setWatched(eff.filter((t) => this.owner.get(t) === pc.id))
  }

  input(tab: string, d: string): void {
    this.linkOrNull(tab)?.input(tab, d)
  }

  requestSize(tab: string, cols: number, rows: number): void {
    this.linkOrNull(tab)?.requestSize(tab, cols, rows)
  }

  forgetSize(tab: string): void {
    this.linkOrNull(tab)?.forgetSize(tab)
  }

  statusOf(tab: string): TabStatus | undefined {
    return this.linkOrNull(tab)?.statusOf(tab)
  }

  restart(tab: string): Promise<void> {
    return this.rpcFor(tab, 'restartTab', tab)
  }

  explain(tab: string): Promise<DetectResult | null> {
    return this.rpcFor(tab, 'explain', tab)
  }

  private linkOrNull(tab: string): PcLink | null {
    const pc = this.pcOf(tab)
    return pc ? (this.pcs.get(pc)?.link ?? null) : null
  }
}

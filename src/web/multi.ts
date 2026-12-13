/**
 * ブラウザ版: つながっているすべての PC（中継機）を束ねる。
 * - ロビーで見つけた PC ごとに PcLink を持ち、セッション一覧をまとめる（グループ・セッションに pcId を付ける）
 * - タブ・セッション・グループの ID から、どの PC への操作かを振り分ける
 * - 一度見つけた PC は覚えておき、いまつながっていなくても「オフライン」として出す
 * - 主導権（操作できるブラウザ）: つないでいる PC のどれか 1 つでも、このブラウザが主導権を持っていなければ
 *   ロックする（入力・大きさの求めを送らない）。主導権を取るときは、つないでいるすべての PC に求める
 * 画面（DOM）には依存しない。
 */
import type { DetectResult } from '@shared/detect'
import { deriveKey, KDF_ITERATIONS, securePubSub, verifyCheck, type Envelope } from '@shared/remote/e2e'
import { isPcChannel } from '@shared/remote/protocol'
import type { StreamAction, TabStatus } from '@shared/remote/protocol'
import type { Layout, PcView, RulesPayload } from '@shared/types'
import type { KeyStore } from './keystore'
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
  /** ロビーで名乗っているか（鍵がなくてつないでいないときも true） */
  present: boolean
  /** 鍵がなく（合言葉が要り）、つないでいない */
  locked: boolean
  salt: string | null
  check: Envelope | null
  /** 鍵を探している最中 */
  opening: boolean
  /** 最後に知った、主導権を持つブラウザ（誰かが持っていたとき。まだ知らなければ undefined） */
  lastController: string | undefined
}

/**
 * 主導権の状態。
 * - free: ロックしない（このブラウザが主導権を持っている、またはまだ分からない）
 * - other: ほかのブラウザが主導権を持っている PC がある
 * - none: 主導権を持つブラウザがいない PC がある（前に持っていたブラウザがいなくなった）
 */
export type ControlState = 'free' | 'other' | 'none'

export interface MultiEvents {
  /** PC の一覧・セッション一覧が変わった */
  changed?(): void
  /** 合言葉が要る PC が出てきた */
  locked?(): void
  status?(s: TabStatus): void
  stream?(tab: string, actions: StreamAction[]): void
  /** ルールが変わった（PC のどれか） */
  rules?(): void
  settings?(pcId: string, d: unknown): void
  clipboard?(text: string): void
  /**
   * PC からの、利用者に見せる知らせ（更新に失敗したなど）。
   * notify なら、窓ではなくブラウザの通知で出す知らせ（大家の作業が終わったなど。session はクリックで開くセッション）
   */
  notice?(pcId: string, message: string, detail: string, opts?: { notify: boolean; session: string | null }): void
  /** 大家のチャットが変わった */
  oyaChat?(pcId: string): void
  /** 主導権の状態が変わったかもしれない（controlState() で確かめる） */
  control?(): void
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
    private readonly keys: KeyStore,
    private readonly kdfIterations = KDF_ITERATIONS,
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
    return {
      id,
      name,
      version,
      online: false,
      incompatible: false,
      link: null,
      layout: { groups: [], sessions: [] },
      rules: null,
      info: null,
      present: false,
      locked: false,
      salt: null,
      check: null,
      opening: false,
      lastController: undefined,
    }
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
      if (found.has(pc.id)) continue
      if (pc.online) this.goOffline(pc)
      pc.present = false
      pc.locked = false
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
    pc.present = true
    pc.incompatible = !protoMatches(info) || !info.salt || !info.check
    if (pc.incompatible) return
    // PC で合言葉を変えると、ソルトが変わる: 今の鍵では開けないので、つなぎ直す
    if (pc.salt !== info.salt) {
      if (pc.online) this.goOffline(pc)
      pc.salt = info.salt!
      pc.check = info.check!
      pc.locked = false
    }
    if (pc.online || pc.opening || pc.locked) return
    void this.openWithStoredKey(pc)
  }

  private keyId(pc: PcEntry): string {
    return `${pc.id}:${pc.salt}`
  }

  /** 覚えている鍵で開けるか確かめ、開ければつなぐ。なければ合言葉を求める */
  private async openWithStoredKey(pc: PcEntry): Promise<void> {
    pc.opening = true
    try {
      const key = await this.keys.get(this.keyId(pc))
      if (key && pc.check && (await verifyCheck(key, pc.id, pc.check))) {
        this.connect(pc, key)
      } else {
        pc.locked = true
        this.emit('locked')
      }
    } finally {
      pc.opening = false
      this.emit('changed')
    }
  }

  /** 合言葉を求めている PC */
  lockedPcs(): string[] {
    return [...this.pcs.values()].filter((p) => p.present && p.locked).map((p) => p.name)
  }

  /**
   * 合言葉で、鍵が要る PC を開ける（合言葉が同じ PC はまとめて開く）。開けた PC の名前を返す。
   * 鍵は覚えておく（次から聞かない）
   */
  async unlock(passphrase: string): Promise<string[]> {
    const opened: string[] = []
    for (const pc of [...this.pcs.values()].filter((p) => p.present && p.locked && p.salt && p.check)) {
      const key = await deriveKey(passphrase, pc.salt!, this.kdfIterations)
      if (!(await verifyCheck(key, pc.id, pc.check!))) continue
      await this.keys.set(this.keyId(pc), key)
      pc.locked = false
      this.connect(pc, key)
      opened.push(pc.name)
    }
    this.emit('changed')
    return opened
  }

  /** 覚えている鍵を消す（ログアウトするとき） */
  forgetKeys(): Promise<void> {
    return this.keys.clear()
  }

  private connect(pc: PcEntry, key: CryptoKey): void {
    if (pc.online) return
    pc.online = true
    // PC ごとのチャンネル（up・down）は暗号化する。開けないもの（鍵が違う・改ざん）は捨てる
    const secure = securePubSub(this.client, key, {
      secure: isPcChannel,
      onReject: (ch, reason) => console.warn(`[nagaya] 捨てました（${ch}）: ${reason}`),
    })
    const link = new PcLink(secure, pc.id, this.clientId)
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
        else if (name === 'oya') this.emit('oyaChat', id)
        else if (name === 'notice') {
          const n = (d ?? {}) as { message?: unknown; detail?: unknown; notify?: unknown; session?: unknown }
          this.emit('notice', id, String(n.message ?? ''), String(n.detail ?? ''), { notify: n.notify === true, session: typeof n.session === 'string' ? n.session : null })
        }
      },
      control: (c) => this.onControl(id, c),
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
    this.emit('control')
  }

  // ---- 主導権 ----

  /** ある PC で、主導権を持つブラウザが分かった・変わった */
  private onControl(pcId: string, c: string | null): void {
    const pc = this.pcs.get(pcId)
    if (!pc?.link) return
    if (c === null) {
      // 誰も持っていない: このブラウザが持っていた（PC が起動し直した）か、初めてつないだ PC で、
      // ほかの PC でロックされていなければ、そのまま取る。ほかのブラウザが持っていたなら、ボタンで取るのを待つ
      const mine = pc.lastController === undefined || pc.lastController === this.clientId
      if (mine && !this.lockedByOthers(pcId)) pc.link.claim()
    } else {
      pc.lastController = c
    }
    this.emit('control')
  }

  /** except 以外の PC に、ロックの理由になる PC があるか */
  private lockedByOthers(except: string): boolean {
    return this.onlineLinks().some(([id, link]) => id !== except && this.locks(link))
  }

  /**
   * この PC がロックの理由になるか。ほかのブラウザが持っている、または誰も持っていない（自分から求めている最中を除く）とき。
   * まだ分からないときは、ロックしない
   */
  private locks(link: PcLink): boolean {
    const c = link.controller
    if (c === undefined || c === this.clientId) return false
    return c !== null || !link.claimPending
  }

  private onlineLinks(): [string, PcLink][] {
    return [...this.pcs.values()].filter((p) => p.online && p.link).map((p) => [p.id, p.link!])
  }

  /** 主導権の状態 */
  controlState(): ControlState {
    let state: ControlState = 'free'
    for (const [, link] of this.onlineLinks()) {
      if (!this.locks(link)) continue
      if (link.controller !== null) return 'other'
      state = 'none'
    }
    return state
  }

  /** 主導権を求めて、まだ取れたと知らせが来ていない PC があるか */
  claimPending(): boolean {
    return this.onlineLinks().some(([, link]) => link.claimPending)
  }

  /** つないでいるすべての PC に、このブラウザに主導権を移してもらう */
  claimAll(): void {
    for (const [, link] of this.onlineLinks()) link.claim()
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
      .map((p) => ({
        id: p.id,
        name: p.name,
        version: p.version,
        online: p.online,
        incompatible: p.incompatible,
        locked: p.present && p.locked,
        collapsed: collapsed.has(p.id),
      }))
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

  /** ロックしているあいだは送らない（PC も受け付けないが、送り直しが続かないように） */
  input(tab: string, d: string): void {
    if (this.controlState() !== 'free') return
    this.linkOrNull(tab)?.input(tab, d)
  }

  requestSize(tab: string, cols: number, rows: number): void {
    if (this.controlState() !== 'free') return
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

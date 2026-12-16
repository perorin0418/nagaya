/**
 * ブラウザから呼べる、PC の nagaya の機能（AppSync Events の rpc で届く）。
 * 以前は PC の画面（renderer）から IPC で呼んでいたものと同じ。
 * 引数はブラウザから届くので、形を確かめてから使う。
 */
import type { DetectResult } from '@shared/detect'
import type { SpeakersResult, SpeechJobStatus } from '@shared/speech'
import type { Layout, NewSessionInput, NewTabInput, PaneNode, SessionMeta, SplitDir, TabConfig } from '@shared/types'
import type { SessionStore } from '../store'
import type { RulesLoader } from '../rules'
import type { HostTerminals } from './terminals'
import type { DeskConfig } from '../../oya/config'

export interface HostApiDeps {
  store: SessionStore
  rules: RulesLoader
  terminals: HostTerminals
  /** タブを忘れる（保存した表示を消すなど） */
  forgetTab(tabId: string): void
  info(): { platform: string; defaultShell: string; version: string }
  /** 終了したときの表示を残すかを変えた */
  setKeepScreen(keep: boolean): void
  /** 更新できるか（新しい版・できない理由・ダウンロードの進み具合） */
  updateStatus(): Promise<UpdateStatus>
  /** 新しい版に更新して起動し直す（ダウンロードを始めたら返す。できなければエラー） */
  updateAndRestart(): Promise<{ version: string }>
  /** 大家の受付セッション（docs/oya.md）。available: 大家が動いているか、exists: 受付セッションがあるか */
  oyaDeskStatus(): OyaDeskStatus
  /** 大家の受付セッションを作る（あれば作らない） */
  createOyaDesk(): Promise<{ created: boolean; session: string; tab: string | null }>
  /** 大家の受付セッションの設定（oya/config.yaml の desk）。set は書いて、今ある受付セッションに当てて起動し直す */
  oyaDesk: {
    get(): { desk: DeskConfig; error: string | null }
    set(d: DeskConfig): Promise<{ desk: DeskConfig; restarted: boolean }>
  }
  /** 大家のチャット（docs/oya.md の「チャット画面」） */
  oyaChat: {
    threads(): unknown[]
    messages(thread: string): unknown[]
    post(thread: string | null, text: string): { thread: string }
    removeThread(thread: string): void
  }
  /** 選択範囲の読み上げ（src/main/speech.ts） */
  speech: {
    start(selection: string): { id: string }
    status(id: string): SpeechJobStatus
    part(id: string, i: number): string
    speakers(url?: unknown): Promise<SpeakersResult>
  }
}

export interface OyaDeskStatus {
  available: boolean
  exists: boolean
}

export interface UpdateStatus {
  current: string
  latest: string | null
  /** 更新できない理由（できるなら null） */
  blocker: string | null
  /** ダウンロードの進み具合（0〜1。していなければ null） */
  progress: number | null
}

const str = (v: unknown, name: string): string => {
  if (typeof v !== 'string') throw new Error(`${name} が文字列ではありません`)
  return v
}
const strOrNull = (v: unknown, name: string): string | null => (v === null || v === undefined ? null : str(v, name))
const obj = <T>(v: unknown, name: string): T => {
  if (typeof v !== 'object' || v === null) throw new Error(`${name} の形が違います`)
  return v as T
}

function tabInput(v: unknown): NewTabInput {
  const o = obj<Record<string, unknown>>(v, 'タブの設定')
  return {
    name: typeof o.name === 'string' ? o.name : '',
    host: typeof o.host === 'string' ? o.host : '',
    command: typeof o.command === 'string' ? o.command : '',
    cwd: typeof o.cwd === 'string' ? o.cwd : '',
    agent: typeof o.agent === 'string' ? o.agent : 'claude',
    autoReconnect: o.autoReconnect === true,
    reconnectCommand: typeof o.reconnectCommand === 'string' ? o.reconnectCommand : '',
  }
}

function meta(v: unknown): SessionMeta {
  const o = obj<Record<string, unknown>>(v, 'セッションの設定')
  return { name: str(o.name, '名前'), groupId: strOrNull(o.groupId, 'グループ') }
}

export class HostApi {
  private readonly methods: Record<string, (...a: unknown[]) => unknown>

  constructor(private readonly deps: HostApiDeps) {
    const { store, rules, terminals } = deps
    const withLayout = <T extends object>(r: T): T & { layout: Layout } => ({ ...r, layout: store.layout() })
    this.methods = {
      info: () => deps.info(),
      getLayout: () => ({ ...store.layout(), selectedId: store.selectedId }),
      setSelected: (id) => store.setSelected(strOrNull(id, 'セッション')),

      createSession: (input) => {
        const o = obj<Record<string, unknown>>(input, '新しいセッション')
        const v: NewSessionInput = { name: str(o.name, '名前'), groupId: strOrNull(o.groupId, 'グループ'), tab: tabInput(o.tab) }
        return withLayout({ session: store.create(v) })
      },
      updateSession: (id, m) => store.update(str(id, 'セッション'), meta(m)),
      duplicateSession: (id, m) => withLayout({ session: store.duplicate(str(id, 'セッション'), meta(m)) }),
      removeSession: (id) => {
        const sid = str(id, 'セッション')
        for (const t of store.get(sid)?.tabs ?? []) deps.forgetTab(t.id)
        store.remove(sid)
        return store.layout()
      },
      moveSession: (id, groupId, beforeId) =>
        store.moveSession(str(id, 'セッション'), strOrNull(groupId, 'グループ'), strOrNull(beforeId, '前のセッション')),

      addTab: (sessionId, input, afterId) =>
        withLayout({ tab: store.addTab(str(sessionId, 'セッション'), tabInput(input), strOrNull(afterId, '前のタブ')) }),
      updateTab: (cfg) => {
        const o = obj<Record<string, unknown>>(cfg, 'タブの設定')
        const t: TabConfig = { ...tabInput(o), id: str(o.id, 'タブ') }
        return store.updateTab(t)
      },
      removeTab: (id) => {
        const tid = str(id, 'タブ')
        if ((store.tab(tid)?.session.tabs.length ?? 0) > 1) deps.forgetTab(tid)
        return store.removeTab(tid)
      },
      splitTab: (sessionId, input, targetId, dir) =>
        withLayout({
          tab: store.splitTab(
            str(sessionId, 'セッション'),
            tabInput(input),
            str(targetId, 'タブ'),
            (dir === 'column' ? 'column' : 'row') as SplitDir,
          ),
        }),
      unsplitTab: (id) => store.unsplitTab(str(id, 'タブ')),
      setSplits: (sessionId, splits) => store.setSplits(str(sessionId, 'セッション'), (Array.isArray(splits) ? splits : []) as PaneNode[]),

      createGroup: (name) => withLayout({ group: store.createGroup(str(name, '名前')) }),
      renameGroup: (id, name) => store.renameGroup(str(id, 'グループ'), str(name, '名前')),
      removeGroup: (id) => store.removeGroup(str(id, 'グループ')),
      setGroupCollapsed: (id, collapsed) => store.setGroupCollapsed(str(id, 'グループ'), collapsed === true),
      moveGroup: (id, beforeId) => store.moveGroup(str(id, 'グループ'), strOrNull(beforeId, '前のグループ')),

      restartTab: (id) => terminals.restart(str(id, 'タブ')),
      explain: (id): DetectResult | null => terminals.explain(str(id, 'タブ')),

      getRules: () => rules.get(),
      reloadRules: () => rules.reload(),

      getSettings: () => ({ keepScreen: store.settings.keepScreen }),
      setKeepScreen: (keep) => deps.setKeepScreen(keep === true),
      getSpeechSettings: () => store.speech,
      setSpeechSettings: (v) => store.setSpeech(obj(v, '読み上げの設定')),
      speechSpeakers: (url) => deps.speech.speakers(url),
      speakStart: (text) => deps.speech.start(str(text, '選択した文字')),
      speakStatus: (id) => deps.speech.status(str(id, '読み上げ')),
      speakPart: (id, i) => {
        if (!Number.isInteger(i)) throw new Error('音声の番号が数ではありません')
        return deps.speech.part(str(id, '読み上げ'), i as number)
      },
      updateStatus: () => deps.updateStatus(),
      updateAndRestart: () => deps.updateAndRestart(),
      oyaDeskStatus: () => deps.oyaDeskStatus(),
      createOyaDesk: () => deps.createOyaDesk(),
      getOyaDesk: () => deps.oyaDesk.get(),
      setOyaDesk: (v) => {
        const d = obj<Record<string, unknown>>(v, '受付の設定')
        return deps.oyaDesk.set({ profile: str(d.profile, 'プロファイル'), command: str(d.command, '起動するもの'), agent: str(d.agent, '判定ルール') })
      },
      oyaChatThreads: () => deps.oyaChat.threads(),
      oyaChatMessages: (thread) => deps.oyaChat.messages(str(thread, 'スレッド')),
      oyaChatPost: (thread, text) => deps.oyaChat.post(strOrNull(thread, 'スレッド'), str(text, 'メッセージ')),
      oyaChatRemoveThread: (thread) => deps.oyaChat.removeThread(str(thread, 'スレッド')),
    }
  }

  /** 機能を呼ぶ（知らない名前はエラー） */
  async call(method: string, args: unknown[]): Promise<unknown> {
    const f = Object.prototype.hasOwnProperty.call(this.methods, method) ? this.methods[method] : undefined
    if (!f) throw new Error(`知らない機能です: ${method}`)
    return await f(...args)
  }
}

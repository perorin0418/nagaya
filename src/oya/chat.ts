/**
 * 受付のチャット画面のスレッドとメッセージ（docs/oya.md の「チャット画面」）。
 *   oya/chat/<スレッド>/thread.json             題名・作った日時・受付の Claude の会話の id
 *   oya/chat/<スレッド>/<メッセージ>.json       1 通ずつ（中継機と大家デーモンが別々に書くので、1 通 1 ファイル）
 *   oya/chat/links/<依頼の id>                  依頼を出したスレッド
 *   oya/chat/.stamp                             書くたびに更新する（中継機が、これを見てブラウザに知らせる）
 * Electron にも node-pty にも依存しない（中継機・大家デーモン・nagaya-oya で共通）。
 */
import { randomBytes } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, writeJson, type OyaPaths } from './files'
import type { Result } from './store'

export type MessageFrom = 'user' | 'oya'
export type MessageStatus = 'pending' | 'running' | 'answered' | 'error'

export interface ChatMessage {
  id: string
  from: MessageFrom
  text: string
  /** ミリ秒の時刻 */
  at: number
  /** 人のメッセージの、受付の Claude の返事の状態 */
  status?: MessageStatus
  /** 大家からの知らせなら、その依頼の id */
  req?: string
}

export interface ChatThread {
  id: string
  title: string
  created: number
  /** 受付の Claude の会話の id（claude --resume に渡す） */
  sessionId?: string
}

export interface ThreadView extends ChatThread {
  updated: number
  last: string
  /** 返事を待っているメッセージがあるか */
  busy: boolean
}

const ID_RE = /^[a-z0-9-]{1,40}$/
/** 1 通の長さの上限 */
export const MAX_MESSAGE = 8000

let seq = 0

/** 時刻の順に並ぶ id（同じミリ秒に作っても、このプロセスの中では作った順に並ぶ） */
function newId(prefix: string): string {
  seq = (seq + 1) % 1296
  return `${prefix}${Date.now().toString(36).padStart(9, '0')}${seq.toString(36).padStart(2, '0')}-${randomBytes(3).toString('hex')}`
}

export function chatDir(p: OyaPaths): string {
  return join(p.root, 'chat')
}

function threadDir(p: OyaPaths, id: string): string {
  if (!ID_RE.test(id)) throw new Error(`スレッドの id の形が違います: ${id}`)
  return join(chatDir(p), id)
}

function touch(p: OyaPaths): void {
  mkdirSync(chatDir(p), { recursive: true })
  writeFileSync(join(chatDir(p), '.stamp'), String(Date.now()))
}

/** 最後に書いた時刻（ブラウザに知らせるかを決める。なければ 0） */
export function chatStamp(p: OyaPaths): number {
  try {
    return statSync(join(chatDir(p), '.stamp')).mtimeMs
  } catch {
    return 0
  }
}

export function readThread(p: OyaPaths, id: string): ChatThread | null {
  try {
    return readJson<ChatThread>(join(threadDir(p, id), 'thread.json'))
  } catch {
    return null
  }
}

export function createThread(p: OyaPaths, title: string): ChatThread {
  const t: ChatThread = { id: newId('t'), title: title.trim().slice(0, 60) || '新しい話題', created: Date.now() }
  mkdirSync(threadDir(p, t.id), { recursive: true })
  writeJson(join(threadDir(p, t.id), 'thread.json'), t)
  touch(p)
  return t
}

export function updateThread(p: OyaPaths, id: string, patch: Partial<Omit<ChatThread, 'id'>>): void {
  const t = readThread(p, id)
  if (!t) return
  writeJson(join(threadDir(p, id), 'thread.json'), { ...t, ...patch, id })
  touch(p)
}

export function removeThread(p: OyaPaths, id: string): void {
  rmSync(threadDir(p, id), { recursive: true, force: true })
  touch(p)
}

export function readMessages(p: OyaPaths, id: string): ChatMessage[] {
  let names: string[] = []
  try {
    names = readdirSync(threadDir(p, id))
  } catch {
    return []
  }
  return names
    .filter((n) => n.startsWith('m') && n.endsWith('.json'))
    .sort()
    .map((n) => readJson<ChatMessage>(join(threadDir(p, id), n)))
    .filter((m): m is ChatMessage => m !== null)
}

export function listThreads(p: OyaPaths): ThreadView[] {
  let ids: string[] = []
  try {
    ids = readdirSync(chatDir(p)).filter((n) => ID_RE.test(n) && n.startsWith('t'))
  } catch {
    return []
  }
  return ids
    .flatMap((id) => {
      const t = readThread(p, id)
      if (!t) return []
      const ms = readMessages(p, id)
      const lastMsg = ms.at(-1)
      return [{ ...t, updated: lastMsg?.at ?? t.created, last: lastMsg ? lastMsg.text.slice(0, 80) : '', busy: ms.some((m) => m.status === 'pending' || m.status === 'running') }]
    })
    .sort((a, b) => b.updated - a.updated)
}

export function appendMessage(p: OyaPaths, thread: string, m: Omit<ChatMessage, 'id' | 'at'>): ChatMessage | null {
  if (!readThread(p, thread)) return null
  const msg: ChatMessage = { ...m, id: newId('m'), at: Date.now(), text: m.text.slice(0, 20000) }
  writeJson(join(threadDir(p, thread), `${msg.id}.json`), msg)
  touch(p)
  return msg
}

export function updateMessage(p: OyaPaths, thread: string, id: string, patch: Partial<Omit<ChatMessage, 'id'>>): void {
  if (!/^m[a-z0-9-]{1,40}$/.test(id)) return
  const path = join(threadDir(p, thread), `${id}.json`)
  const m = readJson<ChatMessage>(path)
  if (!m) return
  writeJson(path, { ...m, ...patch, id })
  touch(p)
}

/** 人のメッセージを書く。thread がなければ、新しいスレッドを作る（題名はメッセージの初め） */
export function postUserMessage(p: OyaPaths, thread: string | null, text: string): { thread: ChatThread; message: ChatMessage } {
  const body = text.trim()
  if (!body) throw new Error('メッセージが空です')
  if (body.length > MAX_MESSAGE) throw new Error(`メッセージが長すぎます（${MAX_MESSAGE} 文字まで）`)
  const t = thread ? readThread(p, thread) : createThread(p, body.split('\n')[0])
  if (!t) throw new Error('スレッドが見つかりません')
  const message = appendMessage(p, t.id, { from: 'user', text: body, status: 'pending' })!
  return { thread: t, message }
}

// ---- 依頼とスレッドのつながり ----

function linkPath(p: OyaPaths, req: string): string {
  return join(chatDir(p), 'links', req)
}

/** 依頼を出したスレッドを覚える */
export function linkRequest(p: OyaPaths, req: string, thread: string): void {
  if (!ID_RE.test(thread) || !/^[A-Za-z0-9_-]{1,64}$/.test(req)) return
  mkdirSync(join(chatDir(p), 'links'), { recursive: true })
  writeFileSync(linkPath(p, req), thread)
}

export function threadOfRequest(p: OyaPaths, req: string): string | null {
  try {
    const t = readFileSync(linkPath(p, req), 'utf8').trim()
    return ID_RE.test(t) ? t : null
  } catch {
    return null
  }
}

/** 知らせに載せる、結果の文字のファイルの長さの上限（合わせて） */
const MAX_REPORT_TEXT = 4000

/** 依頼の返事を、スレッドに載せる文にする */
export function resultText(p: OyaPaths, r: Result): string {
  const where = r.pc ? `（${String(r.pc)}）` : ''
  const name = r.template ? `ひな形 ${r.template}` : r.name ? `${r.kind === 'propose-job' ? '定期の作業' : 'ひな形'} ${String(r.name)}` : '依頼'
  // 英字の名前で終わるときは、続く「の」とのあいだを空ける
  const what = /[A-Za-z0-9_-]$/.test(name) ? `${name} ` : name
  switch (r.status) {
    case 'started':
      return `${what}の作業を始めました${where}。セッション: ${r.session ?? '?'}`
    case 'done': {
      const lines = [`${what}の作業が終わりました${where}。`]
      const dir = join(p.reports, r.id)
      let names: string[] = []
      try {
        names = readdirSync(dir).sort()
      } catch {
        names = []
      }
      if (names.length) lines.push(`結果のファイル: ${names.join('、')}`)
      let budget = MAX_REPORT_TEXT
      for (const n of names) {
        if (budget <= 0 || !/\.(md|txt|json|log)$/i.test(n)) continue
        try {
          const text = readFileSync(join(dir, n), 'utf8')
          const part = text.length > budget ? `${text.slice(0, budget)}\n…（続きは reports/${r.id}/${n}）` : text
          lines.push('', `---- ${n} ----`, part.trimEnd())
          budget -= part.length
        } catch {
          // 読めないものは名前だけ
        }
      }
      return lines.join('\n')
    }
    case 'failed':
      return `${what}の作業が失敗しました${where}: ${r.reason ?? '理由は分かりません'}`
    case 'pending':
      return `${what}の案を受け付けました${where}。承認を待っています（Windows はトレイの「大家の案を確かめる」、Linux は nagaya-oya approve ${r.id}）`
    case 'approved':
      return `${what}の案が承認されました${where}`
    case 'declined':
      return `${what}の案は断られました${where}: ${r.reason ?? ''}`
    case 'rejected':
      return `依頼を受け付けられませんでした${where}: ${r.reason ?? ''}`
    case 'sent':
      return `ほかの PC（${String(r.pc ?? '?')}）に送りました。受け取られるのを待っています`
    case 'expired':
      return `ほかの PC（${String(r.pc ?? '?')}）が期限までに受け取りませんでした`
    default:
      return `依頼 ${r.id}: ${r.status}`
  }
}

/** 依頼の返事が変わったら、依頼を出したスレッドに知らせを書く（スレッドがなければ何もしない） */
export function postResult(p: OyaPaths, r: Result): void {
  const thread = threadOfRequest(p, r.id)
  if (!thread) return
  appendMessage(p, thread, { from: 'oya', text: resultText(p, r), req: r.id })
}

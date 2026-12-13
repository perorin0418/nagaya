/**
 * 依頼ファイル（mailbox/requests/<id>.json）の形を確かめる。中身が外から届く（受付の Claude が書く）ので、
 * 知らない項目・知らない種類・形の違う値はすべて断る（docs/oya.md の「依頼の確かめ方」）。
 */
import { OyaError } from './template'

/** 依頼ファイルの大きさの上限 */
export const MAX_REQUEST_BYTES = 64 * 1024
/** 自由文の長さの上限 */
const MAX_MESSAGE = 8000
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface RunRequest {
  kind: 'run'
  id: string
  to?: string
  template: string
  args: Record<string, string>
  message?: string
}

export interface ProposeJobRequest {
  kind: 'propose-job'
  id: string
  to?: string
  name: string
  remove: boolean
  /** 定期の作業の中身（jobs/<名前>.yaml に書くもの）。remove のときはない */
  body?: { every: string; template: string; args: Record<string, string>; timeout?: string }
  reason: string
}

export interface ProposeTemplateRequest {
  kind: 'propose-template'
  id: string
  to?: string
  name: string
  /** ひな形の中身（templates/<名前>.yaml に書くもの） */
  body: unknown
  reason: string
}

export type OyaRequest = RunRequest | ProposeJobRequest | ProposeTemplateRequest

const KEYS: Record<OyaRequest['kind'], Set<string>> = {
  run: new Set(['id', 'kind', 'to', 'thread', 'template', 'args', 'message']),
  'propose-job': new Set(['id', 'kind', 'to', 'thread', 'name', 'template', 'args', 'every', 'timeout', 'remove', 'reason']),
  'propose-template': new Set(['id', 'kind', 'to', 'thread', 'name', 'template_body', 'reason']),
}

function s(o: Record<string, unknown>, k: string, required: boolean, max = 200): string | undefined {
  const v = o[k]
  if (v === undefined || v === null) {
    if (required) throw new OyaError(`${k} がありません`)
    return undefined
  }
  if (typeof v !== 'string') throw new OyaError(`${k} が文字列ではありません`)
  if (v.length > max) throw new OyaError(`${k} が長すぎます（${max} 文字まで）`)
  return v
}

function strMap(v: unknown, k: string): Record<string, string> {
  if (v === undefined || v === null) return {}
  if (typeof v !== 'object' || Array.isArray(v)) throw new OyaError(`${k} の形が違います`)
  const out: Record<string, string> = {}
  for (const [key, val] of Object.entries(v)) {
    if (typeof val !== 'string') throw new OyaError(`${k}.${key} が文字列ではありません`)
    out[key] = val
  }
  return out
}

/** 依頼の id として使えるか（ファイルの名前にするので形を絞る） */
export function validId(id: string): boolean {
  return ID_RE.test(id)
}

/** 依頼ファイルの中身を読む。fileId はファイルの名前（拡張子を除く）で、中の id と同じでなければ断る */
export function parseRequest(text: string, fileId: string): OyaRequest {
  if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) throw new OyaError(`依頼ファイルが大きすぎます（${MAX_REQUEST_BYTES / 1024} KB まで）`)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new OyaError('JSON として読めません')
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new OyaError('依頼の形が違います')
  const o = raw as Record<string, unknown>
  const kind = (o.kind ?? 'run') as string
  if (!(kind in KEYS)) throw new OyaError(`知らない種類の依頼です: ${kind}`)
  const extra = Object.keys(o).filter((k) => !KEYS[kind as OyaRequest['kind']].has(k))
  if (extra.length) throw new OyaError(`知らない項目があります: ${extra.join(', ')}`)
  const id = s(o, 'id', true)!
  if (!validId(id)) throw new OyaError('id は英数字・_・- で 64 文字までにしてください')
  if (id !== fileId) throw new OyaError(`ファイルの名前（${fileId}）と id（${id}）が違います`)
  const to = s(o, 'to', false, 100)

  switch (kind) {
    case 'run': {
      return { kind, id, to, template: s(o, 'template', true, 40)!, args: strMap(o.args, 'args'), message: s(o, 'message', false, MAX_MESSAGE) }
    }
    case 'propose-job': {
      const remove = o.remove === true
      if (o.remove !== undefined && typeof o.remove !== 'boolean') throw new OyaError('remove は true か false にしてください')
      const reason = s(o, 'reason', false, 2000) ?? ''
      const name = s(o, 'name', true, 40)!
      if (remove) return { kind, id, to, name, remove, reason }
      return {
        kind,
        id,
        to,
        name,
        remove,
        reason,
        body: { every: s(o, 'every', true, 100)!, template: s(o, 'template', true, 40)!, args: strMap(o.args, 'args'), timeout: s(o, 'timeout', false, 20) },
      }
    }
    default: {
      if (o.template_body === undefined) throw new OyaError('template_body がありません')
      return { kind: 'propose-template', id, to, name: s(o, 'name', true, 40)!, body: o.template_body, reason: s(o, 'reason', false, 2000) ?? '' }
    }
  }
}

/**
 * koya 用の設定の 1 行（infra/box-setup.sh が出す。koya がコンテナに環境変数 NAGAYA_BOX で渡す）。
 * 形: `nb1.<JSON を base64url にしたもの>`
 */
import { fromB64, toB64 } from '../remote/e2e'

export interface BoxSetup {
  region: string
  /** koya 用のユーザープール */
  userPoolId: string
  clientId: string
  identityPoolId: string
  bucket: string
  username: string
  password: string
}

const PREFIX = 'nb1.'
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/

export function formatBoxSetup(s: BoxSetup): string {
  return PREFIX + toB64(new TextEncoder().encode(JSON.stringify(s)))
}

/** 設定の 1 行を読む（前後の空白は気にしない）。形が違えば null */
export function parseBoxSetup(text: string): BoxSetup | null {
  const t = text.trim()
  if (!t.startsWith(PREFIX)) return null
  let o: Record<string, unknown>
  try {
    o = JSON.parse(new TextDecoder().decode(fromB64(t.slice(PREFIX.length)))) as Record<string, unknown>
  } catch {
    return null
  }
  const keys = ['region', 'userPoolId', 'clientId', 'identityPoolId', 'bucket', 'username', 'password'] as const
  if (!o || keys.some((k) => typeof o[k] !== 'string' || !o[k])) return null
  const s = Object.fromEntries(keys.map((k) => [k, o[k] as string])) as unknown as BoxSetup
  return REGION.test(s.region) && /^[a-z0-9.-]+$/.test(s.bucket) ? s : null
}

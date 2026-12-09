/**
 * 操作の窓口で使う、名前の解決などの決めごと（画面や端末に依存しない）。
 */
import type { Layout, SessionConfig, SessionGroup, TabConfig } from '@shared/types'

/** セッションを id か名前で探す（名前が重なっていればエラー） */
export function findSession(layout: Layout, ref: string): SessionConfig {
  const byId = layout.sessions.find((s) => s.id === ref)
  if (byId) return byId
  const byName = layout.sessions.filter((s) => s.name === ref)
  if (byName.length === 1) return byName[0]
  if (byName.length > 1) throw new Error(`同じ名前のセッションが ${byName.length} つあります。id で指定してください: ${ref}`)
  throw new Error(`セッションが見つかりません: ${ref}`)
}

/** グループを id か名前で探す（なければ null。名前が重なっていればエラー） */
export function findGroup(layout: Layout, ref: string): SessionGroup | null {
  const byId = layout.groups.find((g) => g.id === ref)
  if (byId) return byId
  const byName = layout.groups.filter((g) => g.name === ref)
  if (byName.length > 1) throw new Error(`同じ名前のグループが ${byName.length} つあります。id で指定してください: ${ref}`)
  return byName[0] ?? null
}

/**
 * タブを探す。書き方は次のどれか:
 *   <タブの id>
 *   <セッション>            … そのセッションの最初のタブ
 *   <セッション>:<タブ>     … タブは 1 から数えた番号・タブの id・タブの名前
 * セッションは id か名前
 */
export function findTab(layout: Layout, ref: string): { session: SessionConfig; tab: TabConfig } {
  for (const session of layout.sessions) {
    const tab = session.tabs.find((t) => t.id === ref)
    if (tab) return { session, tab }
  }
  let sessionError: Error | null = null
  try {
    const session = findSession(layout, ref)
    return { session, tab: session.tabs[0] }
  } catch (e) {
    sessionError = e as Error
  }
  const i = ref.lastIndexOf(':')
  if (i <= 0) throw sessionError
  const session = findSession(layout, ref.slice(0, i))
  const t = ref.slice(i + 1)
  if (/^\d+$/.test(t)) {
    const tab = session.tabs[Number(t) - 1]
    if (!tab) throw new Error(`タブの番号が範囲の外です（1〜${session.tabs.length}）: ${ref}`)
    return { session, tab }
  }
  const byId = session.tabs.find((x) => x.id === t)
  if (byId) return { session, tab: byId }
  const byName = session.tabs.filter((x) => x.name === t)
  if (byName.length === 1) return { session, tab: byName[0] }
  if (byName.length > 1) throw new Error(`同じ名前のタブが ${byName.length} 枚あります。番号か id で指定してください: ${ref}`)
  throw new Error(`タブが見つかりません: ${ref}`)
}

/** 印がすべて合っているか（labels が空ならどれでも合う） */
export function matchLabels(s: Pick<SessionConfig, 'labels'>, want: Record<string, string> | undefined): boolean {
  if (!want) return true
  return Object.entries(want).every(([k, v]) => s.labels?.[k] === v)
}

/** キーの名前と、端末に送る文字 */
const KEYS: Record<string, string> = {
  enter: '\r',
  return: '\r',
  esc: '\x1b',
  escape: '\x1b',
  tab: '\t',
  'shift-tab': '\x1b[Z',
  backspace: '\x7f',
  delete: '\x1b[3~',
  space: ' ',
  up: '\x1b[A',
  down: '\x1b[B',
  right: '\x1b[C',
  left: '\x1b[D',
  home: '\x1b[H',
  end: '\x1b[F',
  pageup: '\x1b[5~',
  pagedown: '\x1b[6~',
}

/** キーの名前を、端末に送る文字にする（enter・esc・up・ctrl-c などと、1 文字ならそのまま） */
export function keyToData(name: string): string {
  const k = name.toLowerCase()
  if (KEYS[k] !== undefined) return KEYS[k]
  const ctrl = /^(?:ctrl|c)-([a-z])$/.exec(k)
  if (ctrl) return String.fromCharCode(ctrl[1].charCodeAt(0) - 96)
  if ([...name].length === 1) return name
  throw new Error(`知らないキーです: ${name}（enter・esc・tab・shift-tab・up・down・left・right・backspace・space・ctrl-<英字>・1 文字）`)
}

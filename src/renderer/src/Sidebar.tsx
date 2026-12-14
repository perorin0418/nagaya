import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import type { SidebarSection } from '@shared/layout'
import {
  hostsLabel,
  STATE_LABEL,
  tabLabel,
  worstState,
  type AgentState,
  type PcView,
  type SessionConfig,
  type SessionGroup,
} from '@shared/types'
import type { ConnEvent } from './terminals'

const SESSION_MIME = 'application/x-nagaya-session'
const GROUP_MIME = 'application/x-nagaya-group'

/** PC（中継機）1 台分（サイドバーのいちばん上の階層） */
export interface PcSection {
  pc: PcView
  sections: SidebarSection[]
  /** グループが1つ以上あるか（「グループなし」の見出しを出すか） */
  hasGroups: boolean
}

interface Props {
  pcs: PcSection[]
  onPcMenu(pcId: string): void
  onTogglePc(pc: PcView): void
  /** タブごとの状態・未読・接続（キーはタブの id） */
  states: Record<string, AgentState>
  unread: Record<string, true>
  conns: Record<string, ConnEvent>
  selectedId: string | null
  onSelect(id: string): void
  onNewSession(): void
  onSessionMenu(id: string): void
  onGroupMenu(id: string): void
  onToggleGroup(g: SessionGroup): void
  onMoveSession(id: string, groupId: string | null, beforeId: string | null): void
  onMoveGroup(id: string, beforeId: string | null): void
  ruleErrors: string[]
  onOpenRules(): void
  /** ダッシュボードを出しているか */
  dashboard: boolean
  onToggleDashboard(): void
  /** ≡ のメニュー */
  onAppMenu(): void
  /** ボードを出しているか */
  board: boolean
  onToggleBoard(): void
  /** 宅配ボックスの窓を出す（ブラウザ版で、サイトに宅配ボックスがあるときだけ） */
  onOpenBox?: () => void
  onToggleVoice?: () => void
}

/** ドロップ先の目印（どの行の上・下か） */
type DropMark = { kind: 'session' | 'group' | 'section'; id: string; pos: 'before' | 'after' | 'into' } | null

/** ツールチップを出すまでの時間 */
const HOVER_DELAY_MS = 350

/** セッションの行に出す、タブをまとめた状態 */
function summarize(s: SessionConfig, p: Pick<Props, 'states' | 'unread' | 'conns'>) {
  const state = worstState(s.tabs.map((t) => p.states[t.id] ?? 'unknown'))
  const unread = s.tabs.some((t) => p.unread[t.id])
  const conns = s.tabs.map((t) => p.conns[t.id]?.status)
  const conn = conns.includes('reconnecting')
    ? 'reconnecting'
    : conns.length > 0 && conns.every((c) => c === 'exited')
      ? 'exited'
      : null
  return { state, unread, conn }
}

function tabStatus(state: AgentState, conn: ConnEvent | undefined): string {
  if (conn?.status === 'reconnecting') return `再接続中（${conn.attempt ?? 1} 回目）`
  if (conn?.status === 'exited') return '終了'
  return state === 'unknown' ? '—' : STATE_LABEL[state]
}

function half(e: DragEvent): 'before' | 'after' {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  return e.clientY < r.top + r.height / 2 ? 'before' : 'after'
}

export function Sidebar(p: Props) {
  // セッションにマウスを合わせたときの、タブごとの状態の一覧
  const [hover, setHover] = useState<{ id: string; top: number; left: number } | null>(null)
  const hoverTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(hoverTimer.current), [])
  function hoverIn(id: string, el: HTMLElement) {
    window.clearTimeout(hoverTimer.current)
    hoverTimer.current = window.setTimeout(() => {
      const r = el.getBoundingClientRect()
      setHover({ id, top: r.top, left: r.right + 6 })
    }, HOVER_DELAY_MS)
  }
  function hoverOut() {
    window.clearTimeout(hoverTimer.current)
    setHover(null)
  }
  const allSections = p.pcs.flatMap((x) => x.sections)
  const hovered = hover ? allSections.flatMap((x) => x.sessions).find((s) => s.id === hover.id) : undefined
  const [mark, setMark] = useState<DropMark>(null)
  const dragging = (e: DragEvent, mime: string) => e.dataTransfer.types.includes(mime)

  /** セッションの行に落としたとき: その行の前か後ろへ */
  function dropOnSession(e: DragEvent, sec: SidebarSection, index: number) {
    const id = e.dataTransfer.getData(SESSION_MIME)
    setMark(null)
    if (!id) return
    e.preventDefault()
    e.stopPropagation()
    const target = sec.sessions[index]
    let beforeId: string | null = target.id
    if (half(e) === 'after') {
      // 後ろへ: 次のセッション（自分自身は飛ばす）の前。なければグループの最後
      const next = sec.sessions.slice(index + 1).find((s) => s.id !== id)
      beforeId = next?.id ?? null
    }
    if (beforeId === id) return
    p.onMoveSession(id, sec.group?.id ?? null, beforeId)
  }

  /** グループの見出しに落としたとき: セッションならそのグループの最後へ、グループなら並べ替え */
  function dropOnHeader(e: DragEvent, sec: SidebarSection, pcSections: SidebarSection[]) {
    setMark(null)
    const sid = e.dataTransfer.getData(SESSION_MIME)
    const gid = e.dataTransfer.getData(GROUP_MIME)
    e.preventDefault()
    e.stopPropagation()
    if (sid) {
      p.onMoveSession(sid, sec.group?.id ?? null, null)
    } else if (gid && sec.group && gid !== sec.group.id) {
      const groups = pcSections.flatMap((s) => (s.group ? [s.group] : []))
      const i = groups.findIndex((g) => g.id === sec.group!.id)
      const beforeId = half(e) === 'before' ? sec.group.id : (groups.slice(i + 1).find((g) => g.id !== gid)?.id ?? null)
      if (beforeId !== gid) p.onMoveGroup(gid, beforeId)
    }
  }

  return (
    <nav className="side">
      <div className="side-nav">
        <button
          className={`nav-item${p.dashboard ? ' on' : ''}`}
          onClick={p.onToggleDashboard}
          title="すべてのタブの端末を並べて見る"
          aria-pressed={p.dashboard}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2 2.5h5v5h-5z M9 2.5h5v5h-5z M2 9.5h5v4h-5z M9 9.5h5v4h-5z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
          </svg>
          <span>ダッシュボード</span>
          <kbd>Ctrl+Shift+O</kbd>
        </button>
        <button
          className={`nav-item${p.board ? ' on' : ''}`}
          onClick={p.onToggleBoard}
          title="状態ごとの列にカードを並べる"
          aria-pressed={p.board}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M2 2.5h3.5v11h-3.5z M6.25 2.5h3.5v7h-3.5z M10.5 2.5h3.5v9h-3.5z"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.3"
              strokeLinejoin="round"
            />
          </svg>
          <span>ボード</span>
          <kbd>Ctrl+Shift+K</kbd>
        </button>
        {p.onOpenBox ? (
          <button className="nav-item" onClick={p.onOpenBox} title="koya とファイルをやり取りする（別の窓で開く）">
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M2.5 5.5 8 2.5l5.5 3v6L8 14.5l-5.5-3z M2.5 5.5 8 8.5l5.5-3 M8 8.5v6"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
            <span>宅配ボックス</span>
          </button>
        ) : null}
        {p.onToggleVoice ? (
          <button className="nav-item" onClick={p.onToggleVoice} title="話した言葉を、最後に操作した端末へ貼り付ける（音声はこのブラウザの中で認識し、外へ送らない）">
            <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
              <path
                d="M8 2a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0V4a2 2 0 0 1 2-2z M4 7.5a4 4 0 0 0 8 0 M8 11.5V14 M5.5 14h5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
            <span>音声入力</span>
          </button>
        ) : null}
        <button className="nav-item" onClick={p.onNewSession}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M8 3v10 M3 8h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
          <span>新しいセッション</span>
        </button>
        <button className="nav-item" onClick={p.onAppMenu}>
          <svg width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M3 4.5h10 M3 8h10 M3 11.5h10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
          </svg>
          <span>メニュー</span>
        </button>
      </div>
      <div className="side-head">
        <span>セッション</span>
      </div>
      <div
        className="side-list"
        onDragOver={(e) => {
          if (dragging(e, SESSION_MIME)) e.preventDefault()
        }}
        onDrop={(e) => {
          // 何もない所に落としたら「グループなし」の最後へ
          const id = e.dataTransfer.getData(SESSION_MIME)
          setMark(null)
          if (id) p.onMoveSession(id, null, null)
        }}
      >
        {p.pcs.map((pcSec) => {
          const { pc } = pcSec
          const sessions = pcSec.sections.flatMap((x) => x.sessions)
          const sums = sessions.map((x) => summarize(x, p))
          const worst = worstState(sums.map((x) => x.state))
          const blocked = sums.filter((x) => x.state === 'blocked').length
          return (
            <div key={pc.id} className={`pc${pc.online ? '' : ' offline'}`}>
              <div
                className="pc-head"
                onClick={() => (pc.locked ? p.onPcMenu(pc.id) : p.onTogglePc(pc))}
                onContextMenu={(e) => {
                  e.preventDefault()
                  p.onPcMenu(pc.id)
                }}
                title={pc.online ? `nagaya ${pc.version}（クリックで開閉・右クリックでメニュー）` : 'つながっていません（右クリックでメニュー）'}
              >
                <svg className={`chev${pc.collapsed ? '' : ' open'}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                <svg className="pc-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M2 3h12v8H2z M6 14h4 M8 11v3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
                </svg>
                <span className="pc-name">{pc.name}</span>
                {pc.locked ? (
                  <span className="pc-state warn">合言葉が必要です</span>
                ) : !pc.online ? (
                  <span className="pc-state">オフライン</span>
                ) : pc.incompatible ? (
                  <span className="pc-state warn">版が違います</span>
                ) : pc.collapsed ? (
                  <span className="group-sum">
                    {worst !== 'unknown' ? <span className={`dot ${worst}`} /> : null}
                    {blocked > 0 ? `確認待ち ${blocked}` : sessions.length}
                  </span>
                ) : null}
              </div>
              {pc.collapsed || !pc.online ? null : (
                <div className="pc-body">
        {pcSec.sections.map((sec) => {
          const key = sec.group?.id ?? '__none__'
          const collapsed = sec.group?.collapsed ?? false
          const showHeader = sec.group !== null || pcSec.hasGroups
          const sums = sec.sessions.map((s) => summarize(s, p))
          const worst = worstState(sums.map((x) => x.state))
          const blocked = sums.filter((x) => x.state === 'blocked').length
          const unread = sums.filter((x) => x.unread).length
          const sum = [blocked > 0 ? `確認待ち ${blocked}` : '', unread > 0 ? `未読 ${unread}` : '']
            .filter(Boolean)
            .join('・')
          const headerMark = mark?.kind === 'group' && mark.id === key ? mark.pos : null
          return (
            <div key={key} className="group">
              {showHeader ? (
                <div
                  className={`group-head${headerMark ? ` drop-${headerMark}` : ''}${sec.group ? '' : ' loose'}`}
                  draggable={sec.group !== null}
                  onDragStart={(e) => {
                    if (!sec.group) return
                    e.dataTransfer.setData(GROUP_MIME, sec.group.id)
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={(e) => {
                    if (dragging(e, SESSION_MIME)) {
                      e.preventDefault()
                      e.stopPropagation()
                      setMark({ kind: 'group', id: key, pos: 'into' })
                    } else if (dragging(e, GROUP_MIME) && sec.group) {
                      e.preventDefault()
                      e.stopPropagation()
                      setMark({ kind: 'group', id: key, pos: half(e) })
                    }
                  }}
                  onDragLeave={() => setMark(null)}
                  onDrop={(e) => dropOnHeader(e, sec, pcSec.sections)}
                  onClick={() => sec.group && p.onToggleGroup(sec.group)}
                  onContextMenu={(e) => {
                    e.preventDefault()
                    if (sec.group) p.onGroupMenu(sec.group.id)
                  }}
                  title={sec.group ? 'クリックで開閉・ドラッグで並べ替え・右クリックでメニュー' : undefined}
                >
                  {sec.group ? (
                    <svg className={`chev${collapsed ? '' : ' open'}`} width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                      <path d="M3 1.5 6.5 5 3 8.5" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  ) : null}
                  <span className="group-name">{sec.group?.name ?? 'グループなし'}</span>
                  {collapsed ? (
                    <span className="group-sum">
                      {worst !== 'unknown' ? <span className={`dot ${worst}`} /> : null}
                      {sum || sec.sessions.length}
                    </span>
                  ) : null}
                </div>
              ) : null}
              {!collapsed &&
                sec.sessions.map((s, i) => {
                  const { state: st, unread: isUnread, conn } = summarize(s, p)
                  const hosts = hostsLabel(s.tabs)
                  const m = mark?.kind === 'session' && mark.id === s.id ? mark.pos : null
                  let status: ReactNode = st !== 'unknown' ? <span className="st">{st}</span> : null
                  if (conn === 'reconnecting') status = <span className="st warn">再接続中</span>
                  else if (conn === 'exited') status = <span className="st">終了</span>
                  return (
                    <div
                      key={s.id}
                      className={`sess${s.id === p.selectedId && !p.dashboard ? ' sel' : ''}${isUnread ? ' unread' : ''}${m ? ` drop-${m}` : ''}`}
                      draggable
                      onDragStart={(e) => {
                        hoverOut()
                        e.dataTransfer.setData(SESSION_MIME, s.id)
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      onDragOver={(e) => {
                        if (!dragging(e, SESSION_MIME)) return
                        e.preventDefault()
                        e.stopPropagation()
                        setMark({ kind: 'session', id: s.id, pos: half(e) })
                      }}
                      onDragLeave={() => setMark(null)}
                      onDrop={(e) => dropOnSession(e, sec, i)}
                      onDragEnd={() => setMark(null)}
                      onClick={() => p.onSelect(s.id)}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        hoverOut()
                        p.onSessionMenu(s.id)
                      }}
                      onMouseEnter={(e) => hoverIn(s.id, e.currentTarget)}
                      onMouseLeave={hoverOut}
                    >
                      <span className={`dot ${st}`} />
                      <span className="name">{s.name}</span>
                      {hosts ? <span className="host-tag">{hosts}</span> : null}
                      {s.tabs.length > 1 ? <span className="tab-count">{s.tabs.length}</span> : null}
                      {isUnread ? <span className="unread-tag">未読</span> : null}
                      {status}
                    </div>
                  )
                })}
              {!collapsed && sec.group && sec.sessions.length === 0 ? (
                <div className="group-empty">セッションをここへドラッグ</div>
              ) : null}
            </div>
          )
        })}
                  {sessions.length === 0 && !pcSec.hasGroups ? <div className="group-empty">セッションはまだありません</div> : null}
                </div>
              )}
            </div>
          )
        })}
        {p.pcs.length === 0 ? (
          <div className="pc-searching">
            <div className="auth-spinner" aria-hidden="true">
              <span />
              <span />
              <span />
            </div>
            つながっている PC を探しています…
            <small>PC の nagaya がタスクトレイで動いていて、「ブラウザからの接続を受け付ける」がオンになっているか確かめてください</small>
          </div>
        ) : null}
      </div>
      {p.ruleErrors.length > 0 ? (
        <div className="rule-errors" title={p.ruleErrors.join('\n')}>
          ルールの読み込みでエラーがあります（{p.ruleErrors.length} 件）
          <button className="link" onClick={p.onOpenRules}>
            フォルダーを開く
          </button>
          <ul>
            {p.ruleErrors.map((e, i) => (
              <li key={i}>{e}</li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="side-foot">
        <div>ドラッグで並べ替え</div>
      </div>
      {hover && hovered ? (
        <div className="tab-tip" style={{ top: hover.top, left: hover.left }} role="tooltip">
          {hovered.tabs.map((t) => {
            const st = p.states[t.id] ?? 'unknown'
            return (
              <div key={t.id} className="tab-tip-row">
                <span className={`dot ${st}`} />
                <span className="tab-tip-name">{tabLabel(t)}</span>
                <span className="tab-tip-host">{t.name && t.host ? t.host : ''}</span>
                <span className={`tab-tip-state ${st}`}>{tabStatus(st, p.conns[t.id])}</span>
                {p.unread[t.id] ? <span className="unread-tag">未読</span> : <span />}
              </div>
            )
          })}
        </div>
      ) : null}
    </nav>
  )
}

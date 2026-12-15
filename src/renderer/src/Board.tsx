import { useEffect, useState } from 'react'
import type { SidebarSection } from '@shared/layout'
import { isOyaDesk, tabLabel, type AgentState, type PcView, type SessionConfig, type TabConfig } from '@shared/types'
import type { ConnEvent } from './terminals'

/**
 * ボード: タブ 1 枚をカード 1 枚にして、状態ごとの列（確認待ち・完了（未読）・作業中・入力待ち）に並べる。
 * 入力待ちのうち未読のもの（作業が終わって、まだ見ていないもの）は「完了（未読）」に分ける。
 * ツールの無いタブ（状態が分からず、端末は動いているもの）は出さない。
 * 終了・再接続中のタブは「入力待ち」に置き、カードに状態を出す。
 * 端末の中身は出さない（状態だけで動くので、出力を流さずに済む）。
 * カードをクリックすると、そのタブの端末を出す（端末の上の「ボードに戻る」で戻れる）
 */

type ColumnKey = 'blocked' | 'done' | 'working' | 'idle'

const COLUMNS: { key: ColumnKey; label: string; note: string }[] = [
  { key: 'blocked', label: '確認待ち', note: '許可・回答を待っている' },
  { key: 'done', label: '完了（未読）', note: '作業が終わって、まだ見ていない' },
  { key: 'working', label: '作業中', note: '' },
  { key: 'idle', label: '入力待ち', note: '' },
]

interface Card {
  session: SessionConfig
  tab: TabConfig
  column: ColumnKey
  pcName: string
  conn: ConnEvent | undefined
}

interface Props {
  visible: boolean
  pcs: { pc: PcView; sections: SidebarSection[] }[]
  states: Record<string, AgentState>
  unread: Record<string, true>
  conns: Record<string, ConnEvent>
  /** タブごとの、今の状態になった時刻 */
  since: Record<string, number>
  onOpen(sessionId: string, tabId: string): void
  onClose(): void
}

/** 置く列。ボードに出さないタブ（ツールなし）は null */
function columnOf(state: AgentState, conn: ConnEvent | undefined, unread: boolean): ColumnKey | null {
  // 終了・再接続中は状態が unknown になるので、ツールなしより先に見る
  if (conn && conn.status !== 'running') return 'idle'
  if (state === 'unknown') return null
  if (state === 'idle' && unread) return 'done'
  return state
}

/** 「3 分」「2 時間」など */
function elapsed(ms: number): string {
  const m = Math.floor(ms / 60_000)
  if (m < 1) return '1 分未満'
  if (m < 60) return `${m} 分`
  const h = Math.floor(m / 60)
  if (h < 24) return `${h} 時間`
  return `${Math.floor(h / 24)} 日`
}

export function Board({ visible, pcs, states, unread, conns, since, onOpen, onClose }: Props) {
  // 経った時間の表示を、ときどき書き直す
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!visible) return
    setNow(Date.now())
    const t = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(t)
  }, [visible])

  const showPc = pcs.filter((p) => p.pc.online).length > 1
  const cards: Card[] = pcs.flatMap(({ pc, sections }) =>
    sections.flatMap((sec) =>
      // 大家の受付セッションは出さない
      sec.sessions.filter((session) => !isOyaDesk(session)).flatMap((session) =>
        session.tabs.flatMap((tab) => {
          const column = columnOf(states[tab.id] ?? 'unknown', conns[tab.id], !!unread[tab.id])
          return column ? [{ session, tab, column, pcName: pc.name, conn: conns[tab.id] }] : []
        }),
      ),
    ),
  )

  return (
    <div
      className="board"
      hidden={!visible}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onClose()
      }}
    >
      <div className="board-head">
        <strong>ボード</strong>
        <span className="board-hint">カードをクリックすると、そのタブの端末を出します（端末の上の「ボードに戻る」で戻れます）</span>
        <button className="tool" onClick={onClose}>
          閉じる
        </button>
      </div>
      <div className="board-cols">
        {COLUMNS.map((col) => {
          const list = cards.filter((c) => c.column === col.key)
          return (
            <section key={col.key} className={`board-col ${col.key}`}>
              <header>
                <span className={`dot ${col.key}`} />
                <span className="board-col-name">{col.label}</span>
                <span className="board-count">{list.length}</span>
              </header>
              {col.note ? <div className="board-col-note">{col.note}</div> : null}
              <div className="board-cards">
                {list.map((c) => {
                  const at = since[c.tab.id]
                  const multi = c.session.tabs.length > 1
                  const sub = [c.tab.host, showPc ? c.pcName : ''].filter(Boolean).join(' · ')
                  const status =
                    c.conn?.status === 'reconnecting'
                      ? `再接続中（${c.conn.attempt ?? 1} 回目）`
                      : c.conn?.status === 'exited'
                        ? '終了'
                        : ''
                  return (
                    <button
                      key={c.tab.id}
                      className={`board-card ${col.key}${unread[c.tab.id] ? ' unread' : ''}`}
                      onClick={() => onOpen(c.session.id, c.tab.id)}
                      title="クリックでこのタブの端末を出す"
                    >
                      <span className="board-card-title">
                        {c.session.name}
                        {multi ? <span className="board-card-tab"> / {tabLabel(c.tab)}</span> : null}
                      </span>
                      {sub ? <span className="board-card-sub">{sub}</span> : null}
                      <span className="board-card-foot">
                        {unread[c.tab.id] ? <span className="unread-tag">未読</span> : null}
                        {status ? <span className="board-card-status">{status}</span> : null}
                        {at ? <span className="board-card-since">{elapsed(now - at)}</span> : null}
                      </span>
                    </button>
                  )
                })}
                {list.length === 0 ? <div className="board-empty">なし</div> : null}
              </div>
            </section>
          )
        })}
      </div>
    </div>
  )
}

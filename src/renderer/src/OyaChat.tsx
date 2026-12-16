/**
 * 大家の受付のチャット画面（docs/oya.md の「チャット画面」）。受付セッションを開いたときに、端末の画面と切り替えて出す。
 * 左に話題（スレッド）の一覧、右にメッセージと入力欄。受付の Claude の返事と、依頼の進み具合の知らせが、同じスレッドに流れる。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { OyaMessage, OyaThread } from '@shared/api'
import { Markdown } from './Markdown'
import { claimTextTarget, releaseTextTarget, VOICE_TARGET_ATTR, type TextTarget } from './textTarget'

const api = window.nagaya

interface Props {
  /** 受付セッションのある PC */
  pcId: string
  visible: boolean
}

/** 書いた行数に合わせて伸ばす（8 行ほどまで） */
function fitInput(el: HTMLTextAreaElement): void {
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`
}

function time(at: number): string {
  const d = new Date(at)
  const today = new Date().toDateString() === d.toDateString()
  return today
    ? d.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}

export function OyaChat(p: Props) {
  const [threads, setThreads] = useState<OyaThread[]>([])
  /** 選んでいるスレッド（null は「新しい話題」） */
  const [current, setCurrent] = useState<string | null>(null)
  /** 人がスレッドを選んだか（選ぶまでは、いちばん新しいスレッドを開く） */
  const picked = useRef(false)
  const [messages, setMessages] = useState<OyaMessage[]>([])
  const [draft, setDraft] = useState('')
  /** 音声入力が入れるときに、今の文を読む（state は描き直すまで古いため） */
  const draftRef = useRef('')
  const sendRef = useRef<() => Promise<void>>(async () => {})
  const updateDraft = (v: string): void => {
    draftRef.current = v
    setDraft(v)
  }
  const [error, setError] = useState('')
  const [sending, setSending] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const supported = !!api.oyaChatThreads

  const load = useCallback(async () => {
    if (!supported || !p.visible) return
    try {
      const ts = await api.oyaChatThreads!(p.pcId)
      setThreads(ts)
      setCurrent((c) => {
        if (!picked.current) return ts[0]?.id ?? null
        return c === null || ts.some((t) => t.id === c) ? c : (ts[0]?.id ?? null)
      })
      setError('')
    } catch (e) {
      setError((e as Error).message)
    }
  }, [p.pcId, p.visible, supported])

  const loadMessages = useCallback(async () => {
    if (!supported || !p.visible || current === null) {
      setMessages([])
      return
    }
    try {
      setMessages(await api.oyaChatMessages!(p.pcId, current))
    } catch (e) {
      setError((e as Error).message)
    }
  }, [p.pcId, p.visible, current, supported])

  // 開いたとき・PC からチャットが変わったと知らされたときに読み直す
  useEffect(() => {
    void load()
    if (!api.onOyaChat) return
    return api.onOyaChat((pc) => {
      if (pc !== p.pcId) return
      void load()
      void loadMessages()
    })
  }, [load, loadMessages, p.pcId])

  useEffect(() => {
    void loadMessages()
  }, [loadMessages])

  // 新しいメッセージが来たら、いちばん下まで送る
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages])

  // 開いたら、端末からキーボードの入力を外して、入力欄に移す
  useEffect(() => {
    if (!p.visible) return
    const active = document.activeElement as HTMLElement | null
    if (active && !rootRef.current?.contains(active)) active.blur()
    inputRef.current?.focus()
  }, [p.visible, current])

  async function send(): Promise<void> {
    const text = draftRef.current.trim()
    if (!text || sending || !api.oyaChatPost) return
    setSending(true)
    try {
      const r = await api.oyaChatPost(p.pcId, current, text)
      updateDraft('')
      if (inputRef.current) inputRef.current.style.height = 'auto'
      picked.current = true
      setCurrent(r.thread)
      await load()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setSending(false)
    }
  }

  async function remove(t: OyaThread): Promise<void> {
    if (!api.oyaChatRemoveThread || !window.confirm(`話題「${t.title}」を消しますか？（受付の Claude の会話も、この画面からは見えなくなります）`)) return
    await api.oyaChatRemoveThread(p.pcId, t.id)
    if (current === t.id) setCurrent(null)
    await load()
  }

  const thread = threads.find((t) => t.id === current) ?? null
  const waiting = messages.some((m) => m.from === 'user' && (m.status === 'pending' || m.status === 'running'))

  // 音声入力の送り先にする（入力欄にフォーカスが来たら）。最新の send を呼べるよう、ref に入れ直す
  sendRef.current = send
  const target = useRef<TextTarget>({
    insert: (text) => {
      const el = inputRef.current
      const cur = draftRef.current
      const start = el ? el.selectionStart : cur.length
      const end = el ? el.selectionEnd : cur.length
      // カーソルの位置に入れる（選んでいる文字があれば置き換える）
      const next = cur.slice(0, start) + text + cur.slice(end)
      updateDraft(next)
      const caret = start + text.length
      requestAnimationFrame(() => {
        const t = inputRef.current
        if (!t) return
        t.setSelectionRange(caret, caret)
        fitInput(t)
      })
    },
    submit: () => void sendRef.current(),
  }).current
  useEffect(() => {
    if (!p.visible) releaseTextTarget(target)
    return () => releaseTextTarget(target)
  }, [p.visible, target])

  return (
    <div className="oya-chat" hidden={!p.visible} ref={rootRef}>
      {!supported ? (
        <div className="oya-chat-empty">この画面では、大家のチャットを使えません。</div>
      ) : (
        <>
          <aside className="oya-threads">
            <button
              className={`oya-thread new${current === null ? ' on' : ''}`}
              onClick={() => {
                picked.current = true
                setCurrent(null)
              }}
            >
              ＋ 新しい話題
            </button>
            {threads.map((t) => (
              <div
                key={t.id}
                className={`oya-thread${t.id === current ? ' on' : ''}`}
                onClick={() => {
                  picked.current = true
                  setCurrent(t.id)
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  void remove(t)
                }}
                title="右クリックで消す"
              >
                <div className="oya-thread-title">
                  {t.busy ? <span className="oya-dot" title="返事を待っています" /> : null}
                  {t.title}
                </div>
                <div className="oya-thread-last">{t.last}</div>
                <div className="oya-thread-time">{time(t.updated)}</div>
              </div>
            ))}
          </aside>
          <section className="oya-talk">
            <header className="oya-talk-head">{thread ? thread.title : '新しい話題'}</header>
            <div className="oya-messages" ref={listRef}>
              {current === null ? (
                <div className="oya-chat-empty">大家に頼みたいことを書いてください。話題ごとに、受付の Claude の会話が分かれます。</div>
              ) : null}
              {messages.map((m) => (
                <div key={m.id} className={`oya-msg ${m.from}${m.req ? ' notice' : ''}${m.status === 'error' ? ' error' : ''}`}>
                  {m.from === 'oya' ? (
                    <div className="oya-bubble md-bubble">
                      <Markdown text={m.text} />
                    </div>
                  ) : (
                    <div className="oya-bubble">{m.text}</div>
                  )}
                  <div className="oya-meta">
                    {m.from === 'oya' ? (m.req ? `大家（依頼 ${m.req}）` : '大家') : 'あなた'} ・ {time(m.at)}
                  </div>
                </div>
              ))}
              {waiting ? (
                <div className="oya-msg oya thinking">
                  <div className="oya-bubble">考え中…</div>
                </div>
              ) : null}
            </div>
            {error ? <div className="oya-error">{error}</div> : null}
            <div className="oya-input">
              <div className="oya-compose">
                <textarea
                  ref={inputRef}
                  value={draft}
                  {...{ [VOICE_TARGET_ATTR]: '' }}
                  onFocus={() => claimTextTarget(target)}
                  placeholder="メッセージ（Shift+Enter で送る、Enter で改行）"
                  onChange={(e) => {
                    updateDraft(e.target.value)
                    fitInput(e.target)
                  }}
                  onKeyDown={(e) => {
                    // Shift+Enter で送る（Enter は改行）。日本語の変換中は送らない
                    if (e.key === 'Enter' && e.shiftKey && !e.nativeEvent.isComposing) {
                      e.preventDefault()
                      void send()
                    }
                  }}
                  rows={1}
                />
                <button className="oya-send" disabled={sending || !draft.trim()} onClick={() => void send()} title="送る（Shift+Enter）" aria-label="送る">
                  <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
                    <path d="M3.4 20.4 21 12 3.4 3.6 3.4 10.2 15 12 3.4 13.8z" fill="currentColor" />
                  </svg>
                </button>
              </div>
            </div>
          </section>
        </>
      )}
    </div>
  )
}

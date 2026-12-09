import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { NewTabInput, PcView, SessionGroup } from '@shared/types'

export const NEW_GROUP = '__new__'

/**
 * new: 新しいセッション（名前・グループと、最初のタブ）
 * edit / duplicate: セッションの名前とグループ（複製はタブごと写す）
 * tab-new / tab-edit / tab-duplicate: タブ1枚の設定
 */
export type SessionDialogMode = 'new' | 'edit' | 'duplicate' | 'tab-new' | 'tab-edit' | 'tab-duplicate' | 'tab-split'

export interface SessionDialogResult {
  name: string
  groupId: string | null
  /** 「新しいグループ」を選んだときのグループ名 */
  newGroupName: string | null
  tab: NewTabInput
  /** 作る PC（新しいセッションのとき。ブラウザ版） */
  pcId: string | null
}

export interface SessionDialogInitial {
  name?: string
  groupId?: string | null
  /** PC（中継機）。新しいセッションでは選べる。ほかではそのセッションの PC */
  pcId?: string | null
  tab?: Partial<NewTabInput>
}

interface Props {
  mode: SessionDialogMode
  initial: SessionDialogInitial
  groups: SessionGroup[]
  /** 選べる PC（つながっているもの） */
  pcs: PcView[]
  agents: string[]
  defaultShell: string
  onCancel(): void
  onSubmit(result: SessionDialogResult): Promise<void>
}

/** SSH が切れたことに気づけるよう、生存確認を付ける（付けないと、切れても ssh が終わらないことがある） */
const sshCommand = (host: string, extra = '') =>
  `ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -t ${host} koya run claude -- claude${extra}`

const TITLE: Record<SessionDialogMode, string> = {
  new: '新しいセッション',
  edit: 'セッションを編集',
  duplicate: 'セッションを複製',
  'tab-new': '新しいタブ',
  'tab-edit': 'タブを編集',
  'tab-duplicate': 'タブを複製',
  'tab-split': '分割して新しいタブを開く',
}
const SUBMIT: Record<SessionDialogMode, string> = {
  new: '作成',
  edit: '保存',
  duplicate: '作成',
  'tab-new': '作成',
  'tab-edit': '保存',
  'tab-duplicate': '作成',
  'tab-split': '分割',
}

export function SessionDialog({ mode, initial, groups: allGroups, pcs, agents, defaultShell, onCancel, onSubmit }: Props) {
  const showSession = mode === 'new' || mode === 'edit' || mode === 'duplicate'
  const showTab = mode === 'new' || mode.startsWith('tab-')
  const t = initial.tab ?? {}
  const [name, setName] = useState(initial.name ?? '')
  const [groupId, setGroupId] = useState<string>(initial.groupId ?? '')
  const [pcId, setPcId] = useState<string>(initial.pcId ?? pcs[0]?.id ?? '')
  // グループは、その PC のものだけ（PC の区別がなければすべて）
  const groups = allGroups.filter((g) => !g.pcId || !pcId || g.pcId === pcId)
  const [newGroupName, setNewGroupName] = useState('')
  const [tabName, setTabName] = useState(t.name ?? '')
  const [host, setHost] = useState(t.host ?? '')
  const [command, setCommand] = useState(t.command ?? '')
  const [cwd, setCwd] = useState(t.cwd ?? '')
  const [agent, setAgent] = useState(t.agent ?? (agents.includes('claude') ? 'claude' : (agents[0] ?? '')))
  const [autoReconnect, setAutoReconnect] = useState(t.autoReconnect ?? true)
  const [reconnectCommand, setReconnectCommand] = useState(t.reconnectCommand ?? '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const first = useRef<HTMLInputElement>(null)

  useEffect(() => first.current?.focus(), [])

  async function submit(e: FormEvent) {
    e.preventDefault()
    if (showSession && !name.trim()) {
      setError('名前を入れてください')
      return
    }
    if (showSession && groupId === NEW_GROUP && !newGroupName.trim()) {
      setError('新しいグループの名前を入れてください')
      return
    }
    setBusy(true)
    try {
      await onSubmit({
        name: name.trim(),
        groupId: groupId && groupId !== NEW_GROUP ? groupId : null,
        newGroupName: groupId === NEW_GROUP ? newGroupName.trim() : null,
        pcId: pcId || null,
        tab: {
          name: tabName.trim(),
          host: host.trim(),
          command: command.trim(),
          cwd: cwd.trim(),
          agent,
          autoReconnect,
          reconnectCommand: reconnectCommand.trim(),
        },
      })
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }

  // ホストを入れたら、コマンド・再接続のコマンドのホスト部分も一緒に変える（ひな形のままなら）
  function changeHost(next: string) {
    const h = host.trim()
    if (h && command === sshCommand(h)) setCommand(next.trim() ? sshCommand(next.trim()) : '')
    if (h && reconnectCommand === sshCommand(h, ' --continue'))
      setReconnectCommand(next.trim() ? sshCommand(next.trim(), ' --continue') : '')
    setHost(next)
  }

  const agentOptions = agent && !agents.includes(agent) ? [...agents, agent] : agents
  const h = host.trim()

  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel()
      }}
    >
      <form className={`dialog${showTab ? '' : ' small'}`} onSubmit={submit}>
        <h2>{TITLE[mode]}</h2>
        {showSession ? (
          <>
            <label>
              <span>名前</span>
              <input ref={first} value={name} onChange={(e) => setName(e.target.value)} placeholder="myapp" />
            </label>
            {mode === 'new' && pcs.length > 1 ? (
              <label>
                <span>PC</span>
                <select
                  value={pcId}
                  onChange={(e) => {
                    setPcId(e.target.value)
                    // グループは PC ごとなので選び直してもらう
                    if (groupId !== NEW_GROUP) setGroupId('')
                  }}
                >
                  {pcs.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
            <label>
              <span>グループ</span>
              <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">（グループなし）</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
                <option value={NEW_GROUP}>新しいグループ…</option>
              </select>
            </label>
            {groupId === NEW_GROUP ? (
              <label>
                <span>グループの名前</span>
                <input value={newGroupName} onChange={(e) => setNewGroupName(e.target.value)} placeholder="認証の作り直し" />
              </label>
            ) : null}
            {mode === 'duplicate' ? <div className="hint">タブはすべてそのまま写します。</div> : null}
          </>
        ) : null}
        {mode === 'new' ? <div className="section-note">最初のタブ（あとからタブを足せます）</div> : null}
        {showTab ? (
          <>
            {mode !== 'new' ? (
              <label>
                <span>タブの名前</span>
                <input
                  ref={first}
                  value={tabName}
                  onChange={(e) => setTabName(e.target.value)}
                  placeholder="空欄ならホスト名"
                />
              </label>
            ) : null}
            <label>
              <span>ホスト</span>
              <input
                value={host}
                onChange={(e) => changeHost(e.target.value)}
                placeholder="linux-a（表示とコマンドのひな形に使う。空ならローカル）"
              />
            </label>
            <label>
              <span>コマンド</span>
              <input
                className="mono"
                value={command}
                onChange={(e) => setCommand(e.target.value)}
                placeholder={`空欄ならシェル（${defaultShell}）`}
              />
            </label>
            {h && command.trim() !== sshCommand(h) ? (
              <button type="button" className="link hint" onClick={() => setCommand(sshCommand(h))}>
                「{sshCommand(h)}」を入れる
              </button>
            ) : null}
            <label>
              <span>作業ディレクトリ</span>
              <input className="mono" value={cwd} onChange={(e) => setCwd(e.target.value)} placeholder="空欄ならホーム" />
            </label>
            <label>
              <span>判定ルール</span>
              <select value={agent} onChange={(e) => setAgent(e.target.value)}>
                {agentOptions.map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
                <option value="">判定しない</option>
              </select>
            </label>
            <label className="check">
              <span>自動再接続</span>
              <span className="check-body">
                <input type="checkbox" checked={autoReconnect} onChange={(e) => setAutoReconnect(e.target.checked)} />
                SSH が切れたら（終了コード 255）自動で再接続する
              </span>
            </label>
            {autoReconnect ? (
              <>
                <label>
                  <span>再接続のコマンド</span>
                  <input
                    className="mono"
                    value={reconnectCommand}
                    onChange={(e) => setReconnectCommand(e.target.value)}
                    placeholder="空欄ならコマンドと同じ"
                  />
                </label>
                {h && reconnectCommand.trim() !== sshCommand(h, ' --continue') ? (
                  <button
                    type="button"
                    className="link hint"
                    onClick={() => setReconnectCommand(sshCommand(h, ' --continue'))}
                  >
                    前の会話の続きから始める（claude --continue）
                  </button>
                ) : null}
              </>
            ) : null}
          </>
        ) : null}
        {error ? <div className="error">{error}</div> : null}
        <div className="buttons">
          <button type="button" onClick={onCancel}>
            キャンセル
          </button>
          <button type="submit" className="primary" disabled={busy}>
            {SUBMIT[mode]}
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * キーの置き換えの設定の窓（≡ の「キーの置き換え…」）。置き換えの中身は @shared/keyRemap
 */
import { ALL_STATES, MAX_REMAP_KEYS, MAX_REMAP_RULES, type KeyRemapRule } from '@shared/keyRemap'
import type { AgentState } from '@shared/types'
import { keyStrokeBytes, keyStrokeLabel, type KeyStroke } from '@shared/voice'
import { getKeyRemap, setKeyRemap } from '../renderer/src/keyRemapSetting'
import { terminals } from '../renderer/src/terminals'
import { h } from './dom'
import { recordKey, shortcutProblem } from './voice'

const STATE_LABELS: Record<AgentState, string> = {
  idle: '入力待ち',
  working: '作業中',
  blocked: '確認待ち',
  unknown: '不明（シェルなど）',
}

/** 押すキーに使えないなら、その理由 */
function fromProblem(k: KeyStroke): string | null {
  const s = shortcutProblem(k)
  if (s) return s
  // Ctrl+C（選択のコピー）・Ctrl+V（貼り付け）は端末が先に受け持つ
  if ((k.ctrl || k.meta) && !k.alt && /^Key[CV]$/.test(k.code)) return `${keyStrokeLabel(k)} はコピー・貼り付けに使っているので、置き換えられません。`
  return null
}

let close: (() => void) | null = null

export function openKeyRemapSettings(): void {
  if (close) return
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null
  const overlay = h('div', { class: 'overlay' })
  const dialog = h('div', { class: 'dialog voice-settings key-remap', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'キーの置き換え' })
  overlay.append(dialog)
  let recording = false
  const finish = (): void => {
    if (recording) return
    overlay.remove()
    close = null
    back?.focus()
  }
  close = finish
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) finish()
  })
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finish()
  })

  const note = h('div', { class: 'hint voice-key-note' })
  const list = h('div', { class: 'remap-rules' })

  const update = (rules: KeyRemapRule[]): void => {
    setKeyRemap({ rules })
    fill()
  }

  /** キーを 1 つ受け取る（受け取っているあいだは Esc で窓を閉じない） */
  const record = async (button: HTMLButtonElement): Promise<KeyStroke | null> => {
    button.textContent = 'キーを押してください（Esc でやめる）'
    note.textContent = ''
    recording = true
    try {
      return await recordKey(false)
    } finally {
      // Esc の keydown が窓に届いてから戻す
      setTimeout(() => (recording = false), 0)
    }
  }

  const ruleRow = (r: KeyRemapRule, i: number): HTMLElement => {
    const rules = (): KeyRemapRule[] => getKeyRemap().rules
    const change = (patch: Partial<KeyRemapRule>): void => update(rules().map((x, j) => (j === i ? { ...x, ...patch } : x)))

    const fromKey = h('span', { class: 'voice-key' }, keyStrokeLabel(r.from))
    const fromChange = h('button', { type: 'button' }, '変える')
    fromChange.addEventListener('click', () => {
      void (async () => {
        const k = await record(fromChange)
        const problem = k && fromProblem(k)
        if (problem) note.textContent = problem
        else if (k) return change({ from: k })
        fill()
      })()
    })

    const toKeys = r.to.map((k, j) => {
      const remove = h('button', { type: 'button', class: 'voice-key-remove', 'aria-label': `${keyStrokeLabel(k)} を外す`, title: '外す' }, '×')
      remove.addEventListener('click', () => change({ to: r.to.filter((_, n) => n !== j) }))
      return h('span', { class: 'voice-key' }, h('span', {}, keyStrokeLabel(k)), remove)
    })
    const addTo = h('button', { type: 'button' }, '＋ キー')
    addTo.disabled = r.to.length >= MAX_REMAP_KEYS
    addTo.addEventListener('click', () => {
      void (async () => {
        const k = await record(addTo)
        if (k && keyStrokeBytes(k) === null) note.textContent = `${keyStrokeLabel(k)} は端末に送れません。`
        else if (k) return change({ to: [...r.to, k] })
        fill()
      })()
    })

    // 判定ルール（読み込めたものと、今の値）
    const agents = [...new Set([...terminals.agents, ...(r.agent ? [r.agent] : [])])]
    const agent = h('select', {}, h('option', { value: '' }, 'すべてのタブ'), ...agents.map((a) => h('option', { value: a }, `判定ルール ${a}`)))
    agent.value = r.agent
    agent.addEventListener('change', () => change({ agent: agent.value }))

    const states = ALL_STATES.map((s) => {
      const c = h('input', { type: 'checkbox' })
      c.checked = r.states.includes(s)
      c.addEventListener('change', () => change({ states: ALL_STATES.filter((x) => (x === s ? c.checked : r.states.includes(x))) }))
      return h('label', { class: 'voice-check' }, c, STATE_LABELS[s])
    })

    const remove = h('button', { type: 'button' }, '削除')
    remove.addEventListener('click', () => update(rules().filter((_, j) => j !== i)))

    const warn =
      r.to.length === 0 ? '送るキーが無いので、置き換えません。' : r.states.length === 0 ? '状態を選んでいないので、置き換えません。' : ''
    return h(
      'section',
      { class: 'voice-section remap-rule' },
      h(
        'div',
        { class: 'voice-key-row' },
        fromKey,
        fromChange,
        h('span', { class: 'remap-arrow' }, '→'),
        ...(toKeys.length ? toKeys : [h('span', { class: 'voice-key none' }, 'なし')]),
        addTo,
        h('span', { class: 'remap-spacer' }),
        remove,
      ),
      h('div', { class: 'voice-key-row' }, agent, ...states),
      warn ? h('div', { class: 'hint voice-key-note' }, warn) : null,
    )
  }

  const add = h('button', { type: 'button' }, '＋ 置き換えを追加')
  add.addEventListener('click', () => {
    void (async () => {
      const k = await record(add)
      const problem = k && fromProblem(k)
      if (problem) note.textContent = problem
      else if (k) return update([...getKeyRemap().rules, { from: k, to: [], agent: '', states: [...ALL_STATES] }])
      fill()
    })()
  })

  const fill = (): void => {
    const rules = getKeyRemap().rules
    list.replaceChildren(...rules.map(ruleRow), ...(rules.length === 0 ? [h('div', { class: 'hint' }, '置き換えはありません。')] : []))
    add.textContent = '＋ 置き換えを追加'
    add.disabled = rules.length >= MAX_REMAP_RULES
  }
  fill()

  const done = h('button', { type: 'button', class: 'primary' }, '閉じる')
  done.addEventListener('click', finish)

  dialog.append(
    h('h2', {}, 'キーの置き換え'),
    h(
      'div',
      { class: 'hint voice-hint' },
      '端末で左のキーを押したら、代わりに右のキーを順に送ります。判定ルールと状態で、置き換えるタブを絞れます（上にあるものを先に見ます）。日本語の変換中は置き換えません。音声入力の「離したあとに送るキー」にも効きます。このブラウザだけの設定です。',
    ),
    h(
      'div',
      { class: 'hint voice-hint' },
      '例: Claude Code で Enter を改行・Ctrl+S を送信にするなら、判定ルール claude・入力待ちと作業中で「Enter → Alt+Enter」「Ctrl+S → Enter」。',
    ),
    list,
    h('div', { class: 'voice-key-row' }, add),
    note,
    h('div', { class: 'buttons' }, done),
  )
  document.body.append(overlay)
  done.focus()
}

/**
 * 大家の受付の設定の窓（docs/oya.md）。サイドバーの PC の行の右クリックの「大家の受付の設定…」で出す。
 * 受付セッションの koya のプロファイル・起動するもの・判定ルールを、その PC の oya/config.yaml に書く。
 * 書くと、PC は今ある受付セッションに当てて起動し直す（nagaya-tray の設定の窓・nagaya-oya desk と同じ）。
 */
import { h } from './dom'
import type { MultiPc } from './multi'

export interface DeskConfig {
  profile: string
  command: string
  agent: string
}

type OyaDeskRpc = Pick<MultiPc, 'rpc' | 'nameOf'>

export async function openOyaDeskSettings(multi: OyaDeskRpc, pcId: string): Promise<void> {
  const overlay = h('div', { class: 'overlay' })
  const form = h('form', { class: 'dialog speak-settings' })
  overlay.append(form)
  const finish = (): void => overlay.remove()
  overlay.addEventListener('mousedown', (e) => {
    if (e.target === overlay) finish()
  })
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') finish()
  })

  const profile = h('input', { class: 'mono', spellcheck: 'false', placeholder: 'claude' })
  const command = h('input', { class: 'mono', spellcheck: 'false', placeholder: 'claude' })
  const agent = h('input', { class: 'mono', spellcheck: 'false', placeholder: 'claude' })
  const error = h('div', { class: 'error' })
  const cancel = h('button', { type: 'button' }, 'キャンセル')
  const save = h('button', { type: 'submit', class: 'primary' }, '変える')
  save.disabled = true
  const field = (label: string, el: HTMLElement): HTMLElement => h('label', {}, h('span', {}, label), el)

  form.append(
    h('h2', {}, `大家の受付の設定（${multi.nameOf(pcId) || pcId}）`),
    h(
      'div',
      { class: 'hint intro' },
      '受付セッションは、koya のコンテナの中で、ここで決めたものを起動します（Claude Code でなくてもよい）。変えると、今ある受付セッションを起動し直します。',
    ),
    field('koya のプロファイル', profile),
    h('div', { class: 'hint' }, '英数字・_・.・- だけ。例: claude'),
    field('起動するもの', command),
    h('div', { class: 'hint' }, 'コンテナの中で実行するコマンド。例: claude、codex。チャット画面は claude で始まるときだけ使えます'),
    field('判定ルール', agent),
    h('div', { class: 'hint' }, '状態の判定に使うルールの名前。ふつうは claude'),
    error,
    h('div', { class: 'buttons' }, cancel, save),
  )
  cancel.addEventListener('click', finish)
  document.body.append(overlay)

  try {
    const r = await multi.rpc<{ desk: DeskConfig; error: string | null }>(pcId, 'getOyaDesk')
    profile.value = r.desk.profile
    command.value = r.desk.command
    agent.value = r.desk.agent
    // 設定のファイルが読めなかったときは、既定値を出したうえで理由を見せる（変えると書き直す）
    if (r.error) error.textContent = r.error
    save.disabled = false
  } catch (e) {
    error.textContent = `設定を読めませんでした: ${(e as Error).message}（PC の nagaya が古いときは、更新すると使えます）`
    return
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (save.disabled) return
    error.textContent = ''
    save.disabled = true
    save.textContent = '変えています…'
    multi
      .rpc<{ desk: DeskConfig; restarted: boolean }>(pcId, 'setOyaDesk', { profile: profile.value, command: command.value, agent: agent.value })
      .then(finish)
      .catch((err: unknown) => {
        error.textContent = `変えられませんでした: ${(err as Error).message}`
        save.disabled = false
        save.textContent = '変える'
      })
  })
  profile.focus()
}

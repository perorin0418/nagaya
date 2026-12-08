/**
 * リモート接続の設定の窓（PC の nagaya のトレイから開く）。
 * サイトの URL・ユーザー名・パスワード・この PC の名前を入れてログインし、つなぐ・やめるを切り替える
 */
import './settings.css'
import type { SettingsApi } from '@shared/api'
import type { RemoteStatus } from '@shared/types'

declare global {
  interface Window {
    nagayaSettings: SettingsApi
  }
}

const api = window.nagayaSettings
const root = document.getElementById('root')!

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
  el.append(...children)
  return el
}

function statusText(s: RemoteStatus): string {
  if (!s.loggedIn) return 'ログインしていません'
  if (!s.enabled) return 'つないでいません'
  switch (s.connection) {
    case 'connected':
      return s.watching > 0 ? `つながっています（ブラウザで見られているタブ ${s.watching} 枚）` : 'つながっています'
    case 'connecting':
      return 'つないでいます…'
    case 'disconnected':
      return s.detail || '切れています'
    default:
      return s.detail || 'つないでいません'
  }
}

let status: RemoteStatus
let editing = false
let error = ''
let busy = false

function render(): void {
  if (editing || !status.loggedIn) return renderForm()
  const statusBox = h('div', { class: `status ${status.enabled && status.connection === 'connected' ? 'ok' : ''}` }, statusText(status))
  const info = h(
    'dl',
    {},
    h('dt', {}, 'サイト'),
    h('dd', { class: 'mono' }, status.siteUrl),
    h('dt', {}, 'ユーザー名'),
    h('dd', {}, status.username),
    h('dt', {}, 'この PC の名前'),
    h('dd', {}, status.pcName),
  )
  const open = h('button', {}, 'ブラウザで開く')
  open.addEventListener('click', () => api.openSite())
  const toggle = h('button', { class: 'primary' }, status.enabled ? 'つなぐのをやめる' : 'つなぐ')
  toggle.addEventListener('click', () => void run(() => api.setRemoteEnabled(!status.enabled)))
  const edit = h('button', {}, '設定を変える…')
  edit.addEventListener('click', () => {
    editing = true
    render()
  })
  const logout = h('button', { class: 'danger' }, 'ログアウト')
  logout.addEventListener('click', () => void run(() => api.remoteLogout()))
  root.replaceChildren(
    h('h1', {}, 'リモート接続'),
    statusBox,
    info,
    h('p', { class: 'note' }, 'nagaya はタスクトレイに常駐します。セッションはブラウザで開いて操作します。'),
    h('p', { class: 'note' }, 'つないでいるあいだは、ブラウザで見ているタブの画面と、打った文字が AWS（AppSync Events）を通ります。'),
    ...(error ? [h('div', { class: 'error' }, error)] : []),
    h('div', { class: 'buttons' }, logout, edit, open, toggle),
  )
}

function field(label: string, input: HTMLInputElement, note?: string): HTMLElement {
  return h('label', {}, h('span', {}, label), input, ...(note ? [h('small', {}, note)] : []))
}

function renderForm(): void {
  const site = h('input', { class: 'mono', placeholder: 'https://xxxx.cloudfront.net' })
  site.value = status.siteUrl
  const user = h('input', { autocomplete: 'username' })
  user.value = status.username
  const pass = h('input', { type: 'password', autocomplete: 'current-password' })
  const pc = h('input', {})
  pc.value = status.pcName
  const submit = h('button', { type: 'submit', class: 'primary' }, busy ? 'ログインしています…' : 'ログインしてつなぐ')
  const back = h('button', { type: 'button' }, '戻る')
  back.addEventListener('click', () => {
    editing = false
    error = ''
    render()
  })
  const form = h(
    'form',
    {},
    h('h1', {}, 'リモート接続'),
    h('p', { class: 'note' }, 'ブラウザ（スマホを含む）から、この PC のセッションを見て操作できるようにします。サイトとユーザーは、infra/deploy.sh と infra/add-user.sh で作ったものを使います。'),
    field('サイトの URL', site),
    field('ユーザー名', user),
    field('パスワード', pass, 'パスワードは保存しません（ログインで受け取った更新のトークンを暗号化して保存します）'),
    field('この PC の名前', pc, 'ブラウザの一覧に出す名前'),
    ...(error ? [h('div', { class: 'error' }, error)] : []),
    h('div', { class: 'buttons' }, ...(status.loggedIn ? [back] : []), submit),
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (busy) return
    busy = true
    error = ''
    render()
    void api
      .remoteLogin({ siteUrl: site.value, username: user.value, password: pass.value, pcName: pc.value })
      .then((r) => {
        status = r.status
        error = r.error ?? ''
        if (!r.error) editing = false
      })
      .finally(() => {
        busy = false
        render()
      })
  })
  root.replaceChildren(form)
  ;(site.value ? (user.value ? pass : user) : site).focus()
}

async function run(f: () => Promise<RemoteStatus>): Promise<void> {
  if (busy) return
  busy = true
  error = ''
  try {
    status = await f()
  } catch (e) {
    error = (e as Error).message
  } finally {
    busy = false
    render()
  }
}

void api.getRemoteStatus().then((s) => {
  status = s
  render()
})
api.onRemoteStatus((s) => {
  status = s
  // 入力中は書き換えない（入れたものが消えないように）
  if (!editing && status.loggedIn) render()
})

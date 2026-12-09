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
/** 合言葉を変える窓を出しているか */
let changingPassphrase = false
let error = ''
let busy = false

function render(): void {
  if (changingPassphrase) return renderPassphrase()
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
    h('dt', {}, '通信の暗号化'),
    h('dd', {}, status.hasPassphrase ? '合言葉を決めてあります' : 'まだ合言葉を決めていません（つなげません）'),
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
  const pass = h('button', {}, status.hasPassphrase ? '合言葉を変える…' : '合言葉を決める…')
  pass.addEventListener('click', () => {
    changingPassphrase = true
    error = ''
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
    h('div', { class: 'buttons' }, logout, pass, edit, open, toggle),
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
  const pp1 = h('input', { type: 'password', autocomplete: 'new-password' })
  const pp2 = h('input', { type: 'password', autocomplete: 'new-password' })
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
    field(
      '通信の暗号化の合言葉',
      pp1,
      status.hasPassphrase
        ? '変えるときだけ入れる（空なら今のまま）'
        : '12 文字以上。ブラウザでも同じものを 1 回入れる。忘れたら決め直し（ブラウザ側はすべて入れ直し）',
    ),
    field('合言葉（もう一度）', pp2),
    ...(error ? [h('div', { class: 'error' }, error)] : []),
    h('div', { class: 'buttons' }, ...(status.loggedIn ? [back] : []), submit),
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (busy) return
    if (pp1.value !== pp2.value) {
      error = '2 つの合言葉が違います'
      return render()
    }
    busy = true
    error = ''
    render()
    void api
      .remoteLogin({ siteUrl: site.value, username: user.value, password: pass.value, pcName: pc.value, passphrase: pp1.value })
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

/** 合言葉を決める・変える */
function renderPassphrase(): void {
  const pp1 = h('input', { type: 'password', autocomplete: 'new-password' })
  const pp2 = h('input', { type: 'password', autocomplete: 'new-password' })
  const submit = h('button', { type: 'submit', class: 'primary' }, busy ? '鍵を作っています…' : '決める')
  const back = h('button', { type: 'button' }, '戻る')
  back.addEventListener('click', () => {
    changingPassphrase = false
    error = ''
    render()
  })
  const form = h(
    'form',
    {},
    h('h1', {}, status.hasPassphrase ? '合言葉を変える' : '合言葉を決める'),
    h(
      'p',
      { class: 'note' },
      'ブラウザとのあいだの通信を、この合言葉から作った鍵で暗号化します（AWS の中でも中身を読まれず、キー入力を偽装されません）。' +
        '変えると、ブラウザ側はすべて新しい合言葉の入れ直しになります。12 文字以上で、単語を 4〜5 個つなげる程度の長さにしてください。',
    ),
    field('合言葉', pp1),
    field('合言葉（もう一度）', pp2),
    ...(error ? [h('div', { class: 'error' }, error)] : []),
    h('div', { class: 'buttons' }, back, submit),
  )
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (busy) return
    if (pp1.value !== pp2.value) {
      error = '2 つの合言葉が違います'
      return render()
    }
    busy = true
    error = ''
    render()
    void api
      .setPassphrase(pp1.value)
      .then((r) => {
        status = r.status
        error = r.error ?? ''
        if (!r.error) changingPassphrase = false
      })
      .finally(() => {
        busy = false
        render()
      })
  })
  root.replaceChildren(form)
  pp1.focus()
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
  if (!editing && !changingPassphrase && status.loggedIn) render()
})

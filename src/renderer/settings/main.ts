/**
 * リモート接続の設定の窓（PC の nagaya のトレイから開く）。
 * サイトの URL・ユーザー名・パスワード・この PC の名前を入れてログインし、つなぐ・やめるを切り替える。
 * ローカル接続（LAN から AWS を通さずにつなぐ口）の開く・閉じる・ポートもここで決める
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
  if (editing) return renderForm()
  const pass = h('button', {}, status.hasPassphrase ? '合言葉を変える…' : '合言葉を決める…')
  pass.addEventListener('click', () => {
    changingPassphrase = true
    error = ''
    render()
  })
  root.replaceChildren(
    h('h1', {}, 'リモート接続'),
    h('p', { class: 'note' }, 'nagaya はタスクトレイに常駐します。セッションはブラウザで開いて操作します。'),
    h(
      'dl',
      {},
      h('dt', {}, 'この PC の名前'),
      h('dd', {}, status.pcName),
      h('dt', {}, '通信の暗号化'),
      h('dd', {}, status.hasPassphrase ? '合言葉を決めてあります' : 'まだ合言葉を決めていません（つなげません）'),
    ),
    h('div', { class: 'buttons' }, pass),
    ...(error ? [h('div', { class: 'error' }, error)] : []),
    ...awsSection(),
    ...localSection(),
  )
}

/** AWS（AppSync Events）を通してつなぐ */
function awsSection(): HTMLElement[] {
  const head = h('h2', {}, 'インターネット経由（AWS）')
  if (!status.loggedIn) {
    const login = h('button', { class: 'primary' }, 'ログインする…')
    login.addEventListener('click', () => {
      editing = true
      error = ''
      render()
    })
    return [
      head,
      h('div', { class: 'status' }, statusText(status)),
      h('p', { class: 'note' }, 'どこからでもブラウザで使えるようにします。サイトとユーザーは、infra/deploy.sh と infra/add-user.sh で作ったものを使います。'),
      h('div', { class: 'buttons' }, login),
    ]
  }
  const statusBox = h('div', { class: `status ${status.enabled && status.connection === 'connected' ? 'ok' : ''}` }, statusText(status))
  const info = h(
    'dl',
    {},
    h('dt', {}, 'サイト'),
    h('dd', { class: 'mono' }, status.siteUrl),
    h('dt', {}, 'ユーザー名'),
    h('dd', {}, status.username),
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
  return [
    head,
    statusBox,
    info,
    h('p', { class: 'note' }, 'つないでいるあいだは、ブラウザで見ているタブの画面と、打った文字が AWS（AppSync Events）を通ります（中身は暗号化しています）。'),
    h('div', { class: 'buttons' }, logout, edit, open, toggle),
  ]
}

/** 入れかけのポート（状態が届いて描き直しても消えないように） */
let portDraft: string | null = null

function localText(): string {
  const l = status.local
  if (!l.enabled) return '閉じています'
  if (!l.running) return l.detail || '開いています…'
  return l.clients > 0 ? `開いています（つながっているブラウザ ${l.clients}）` : '開いています'
}

/** ローカル接続（LAN から AWS を通さずにつなぐ） */
function localSection(): HTMLElement[] {
  const l = status.local
  const port = h('input', { class: 'mono port', inputmode: 'numeric', id: 'local-port' })
  port.value = portDraft ?? String(l.port)
  port.addEventListener('input', () => (portDraft = port.value))
  const portValue = (): number | undefined => {
    const v = port.value.trim()
    return v === '' || v === String(l.port) ? undefined : Number(v)
  }
  const toggle = h('button', { class: 'primary' }, l.enabled ? '閉じる' : '開く')
  if (!status.hasPassphrase) toggle.setAttribute('disabled', '')
  toggle.addEventListener('click', () => {
    void runResult(() => api.setLocal({ enabled: !l.enabled, port: portValue() })).then(() => (portDraft = null))
  })
  const apply = h('button', {}, 'ポートを変える')
  apply.addEventListener('click', () => {
    const p = portValue()
    if (p === undefined) return
    void runResult(() => api.setLocal({ enabled: l.enabled, port: p })).then(() => (portDraft = null))
  })
  const urls = l.urls.map((u) => {
    const a = h('a', { href: '#', class: 'mono' }, u)
    a.addEventListener('click', (e) => {
      e.preventDefault()
      api.openLocal(u)
    })
    return h('li', {}, a)
  })
  return [
    h('h2', {}, 'ローカル接続（LAN）'),
    h('div', { class: `status ${l.running ? 'ok' : ''}` }, localText()),
    h(
      'p',
      { class: 'note' },
      '同じ LAN（家や会社のネットワーク）の PC・スマホのブラウザから、AWS を通さずに直接つなぎます。回線が遅いときに使います。' +
        'ログインしていなくても使えます（合言葉は要ります）。',
    ),
    h('label', {}, h('span', {}, 'ポート'), port, h('small', {}, '1024〜65535。ファイアウォールの確認が出たら、プライベートネットワークで許可してください')),
    ...(l.running
      ? [
          h('p', { class: 'note' }, 'ブラウザで次のどれかを開きます（この PC で開くならクリック）。'),
          h('ul', { class: 'urls' }, ...urls),
          h(
            'p',
            { class: 'note' },
            '証明書は自分で作ったもの（自己署名）なので、初めて開くときにブラウザが警告を出します。' +
              '警告の画面で証明書の指紋が次と同じことを確かめてから、先へ進んでください。',
          ),
          h('div', { class: 'mono fingerprint' }, l.fingerprint),
        ]
      : []),
    h('div', { class: 'buttons' }, ...(l.enabled ? [apply] : []), toggle),
  ]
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

/** { status, error } を返す呼び出し */
async function runResult(f: () => Promise<{ status: RemoteStatus; error?: string }>): Promise<void> {
  await run(async () => {
    const r = await f()
    if (r.error) {
      status = r.status
      throw new Error(r.error)
    }
    return r.status
  })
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
  if (!editing && !changingPassphrase && !busy && document.activeElement?.id !== 'local-port') render()
})

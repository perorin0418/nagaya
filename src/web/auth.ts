/**
 * ブラウザのログイン（Cognito）。更新のトークンは localStorage に置き、次に開いたときはログインを省く
 */
import { login, NewPasswordRequired, setNewPassword, TokenKeeper, type FetchLike, type Tokens } from '@shared/remote/cognito'
import type { SiteConfig } from '@shared/remote/site'
import { h } from './dom'

const STORAGE_KEY = 'nagaya.remote.refreshToken'

const fetchFn: FetchLike = (url, init) => fetch(url, init)

function loadRefreshToken(): string | null {
  try {
    return localStorage.getItem(STORAGE_KEY)
  } catch {
    return null
  }
}

function saveRefreshToken(token: string | null): void {
  try {
    if (token) localStorage.setItem(STORAGE_KEY, token)
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    // 保存できなければ、次に開いたときにログインし直してもらう
  }
}

export function forgetLogin(): void {
  saveRefreshToken(null)
}

function keeper(site: SiteConfig, tokens: Tokens, remember: boolean): TokenKeeper {
  if (remember && tokens.refreshToken) saveRefreshToken(tokens.refreshToken)
  return new TokenKeeper(site, fetchFn, tokens, (rt) => {
    if (remember) saveRefreshToken(rt)
  })
}

/** 保存してある更新のトークンでログインする（なければ・期限切れなら null） */
export async function resume(site: SiteConfig): Promise<TokenKeeper | null> {
  const rt = loadRefreshToken()
  if (!rt) return null
  const k = new TokenKeeper(site, fetchFn, { idToken: '', expiresAt: 0, refreshToken: rt }, (next) => saveRefreshToken(next))
  try {
    await k.getToken()
    return k
  } catch {
    saveRefreshToken(null)
    return null
  }
}

/**
 * ログイン・PC の選択などの画面の枠（ロゴと名前を上に出したカード）。
 * title はカードの見出し、children はその下に並べるもの
 */
export function authCard(title: string, lead: string | null, ...children: Node[]): HTMLElement {
  return h(
    'div',
    { class: 'auth' },
    h(
      'div',
      { class: 'auth-inner' },
      h(
        'div',
        { class: 'auth-brand' },
        h('img', { class: 'auth-logo', src: './favicon.svg', alt: '' }),
        h('div', { class: 'auth-name' }, 'nagaya'),
        h('div', { class: 'auth-tagline' }, 'Claude Code のセッションを、どこからでも'),
        h('div', { class: 'auth-dots', 'aria-hidden': 'true' }, h('span', { class: 'blocked' }), h('span', { class: 'working' }), h('span', { class: 'idle' })),
      ),
      h('div', { class: 'auth-card' }, h('h1', {}, title), ...(lead ? [h('p', { class: 'auth-lead' }, lead)] : []), ...children),
      h('div', { class: 'auth-foot' }, 'PC の nagaya とは AWS（AppSync Events）を通してつながります'),
    ),
  )
}

/** 入力欄（見出し付き）。パスワードなら「表示」ボタンを付ける */
function field(label: string, input: HTMLInputElement): HTMLElement {
  const box = h('div', { class: 'auth-input' }, input)
  if (input.type === 'password') {
    const toggle = h('button', { type: 'button', class: 'auth-reveal', tabindex: '-1', 'aria-label': 'パスワードを表示' }, '表示')
    toggle.addEventListener('click', () => {
      const show = input.type === 'password'
      input.type = show ? 'text' : 'password'
      toggle.textContent = show ? '隠す' : '表示'
      input.focus()
    })
    box.append(toggle)
  }
  return h('label', { class: 'auth-field' }, h('span', {}, label), box)
}

function busy(button: HTMLButtonElement, on: boolean, label: string): void {
  button.disabled = on
  button.classList.toggle('busy', on)
  button.textContent = label
}

/** ログインの画面を出し、ログインできたら TokenKeeper を返す */
export function showLogin(root: HTMLElement, site: SiteConfig): Promise<TokenKeeper> {
  return new Promise((resolve) => {
    const error = h('div', { class: 'auth-error', role: 'alert' })
    const user = h('input', { autocomplete: 'username', autocapitalize: 'off', spellcheck: 'false', required: '' })
    const pass = h('input', { type: 'password', autocomplete: 'current-password', required: '' })
    const remember = h('input', { type: 'checkbox', checked: '' })
    const submit = h('button', { type: 'submit', class: 'auth-submit' }, 'ログイン')
    const form = h(
      'form',
      { class: 'auth-form' },
      field('ユーザー名', user),
      field('パスワード', pass),
      h('label', { class: 'auth-check' }, remember, h('span', {}, 'この端末でログインしたままにする')),
      error,
      submit,
    )
    root.replaceChildren(authCard('ログイン', null, form))
    user.focus()

    form.addEventListener('submit', (e) => {
      e.preventDefault()
      error.textContent = ''
      busy(submit, true, 'ログインしています…')
      login(site, fetchFn, user.value.trim(), pass.value)
        .then((t) => resolve(keeper(site, t, remember.checked)))
        .catch((err: unknown) => {
          if (err instanceof NewPasswordRequired) {
            void showNewPassword(root, site, err).then((t) => resolve(keeper(site, t, remember.checked)))
          } else {
            error.textContent = (err as Error).message
            pass.select()
          }
        })
        .finally(() => busy(submit, false, 'ログイン'))
    })
  })
}

/** 初回のログイン: 新しいパスワードを決めてもらう */
function showNewPassword(root: HTMLElement, site: SiteConfig, challenge: NewPasswordRequired): Promise<Tokens> {
  return new Promise((resolve) => {
    const error = h('div', { class: 'auth-error', role: 'alert' })
    const p1 = h('input', { type: 'password', autocomplete: 'new-password', required: '' })
    const p2 = h('input', { type: 'password', autocomplete: 'new-password', required: '' })
    const submit = h('button', { type: 'submit', class: 'auth-submit' }, '決めてログイン')
    const form = h('form', { class: 'auth-form' }, field('新しいパスワード', p1), field('もう一度', p2), error, submit)
    root.replaceChildren(
      authCard('新しいパスワード', '最初のログインです。これから使うパスワードを決めてください（8 文字以上で、英大文字・英小文字・数字を含める）。', form),
    )
    p1.focus()
    form.addEventListener('submit', (e) => {
      e.preventDefault()
      error.textContent = ''
      if (p1.value !== p2.value) {
        error.textContent = '2 つのパスワードが違います'
        return
      }
      busy(submit, true, '決めています…')
      setNewPassword(site, fetchFn, challenge, p1.value)
        .then(resolve)
        .catch((err: unknown) => (error.textContent = (err as Error).message))
        .finally(() => busy(submit, false, '決めてログイン'))
    })
  })
}

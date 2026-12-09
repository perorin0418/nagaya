/**
 * 通信の暗号化の合言葉を入れてもらう窓（ブラウザ）。
 * PC で決めた合言葉と同じものを入れると、その PC の鍵を作って覚える（次からは聞かない）
 */
import type { MultiPc } from './multi'

let opened = false

/** 合言葉の窓を出す（出していれば何もしない） */
export function showUnlock(multi: MultiPc): void {
  if (opened) return
  const names = multi.lockedPcs()
  if (names.length === 0) return
  opened = true

  const overlay = document.createElement('div')
  overlay.className = 'overlay'
  const form = document.createElement('form')
  form.className = 'dialog small'
  const h = document.createElement('h2')
  h.textContent = '通信の暗号化の合言葉'
  const note = document.createElement('div')
  note.className = 'confirm-detail'
  note.textContent =
    `PC（${names.join('、')}）とのやり取りは暗号化しています。PC の nagaya で決めた合言葉を入れてください。` +
    'このブラウザに鍵を覚えるので、次からは聞きません。'
  const input = document.createElement('input')
  input.type = 'password'
  input.autocomplete = 'current-password'
  input.className = 'unlock-input'
  input.setAttribute('aria-label', '合言葉')
  const error = document.createElement('div')
  error.className = 'error'
  const buttons = document.createElement('div')
  buttons.className = 'buttons'
  const later = document.createElement('button')
  later.type = 'button'
  later.textContent = 'あとで'
  const ok = document.createElement('button')
  ok.type = 'submit'
  ok.className = 'primary'
  ok.textContent = '開く'
  buttons.append(later, ok)
  form.append(h, note, input, error, buttons)
  overlay.append(form)

  const close = (): void => {
    overlay.remove()
    opened = false
  }
  later.addEventListener('click', close)
  overlay.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close()
  })
  form.addEventListener('submit', (e) => {
    e.preventDefault()
    if (!input.value || ok.disabled) return
    ok.disabled = true
    ok.textContent = '鍵を作っています…'
    error.textContent = ''
    void multi
      .unlock(input.value)
      .then((done) => {
        if (done.length === 0) {
          error.textContent = '合言葉が違います'
          input.select()
          return
        }
        const rest = multi.lockedPcs()
        if (rest.length === 0) return close()
        // 合言葉が違う PC が残っていれば、続けて聞く
        note.textContent = `${done.join('、')} を開きました。残りの PC（${rest.join('、')}）の合言葉を入れてください。`
        input.value = ''
        input.focus()
      })
      .catch((err: Error) => (error.textContent = err.message))
      .finally(() => {
        ok.disabled = false
        ok.textContent = '開く'
      })
  })
  document.body.append(overlay)
  input.focus()
}

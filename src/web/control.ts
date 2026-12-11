/**
 * 主導権のロック（ブラウザ）。
 * つないでいる PC のどれかで、ほかのブラウザが主導権を持っていれば、ウィンドウ全体を覆って操作を止める。
 * 「クリックして制御取得」で、つないでいるすべての PC に、このブラウザへ主導権を移してもらう。
 * 覆っているあいだも、端末の画面は後ろに見えたまま（見るだけ）。
 */
import type { ControlState, MultiPc } from './multi'

export interface ControlLockOptions {
  multi: MultiPc
  /** 主導権を取れたとき（端末の大きさを、この画面に合わせ直してもらう） */
  onAcquired: () => void
}

const MESSAGES: Record<Exclude<ControlState, 'free'>, string> = {
  other: 'ほかの場所（別の PC やブラウザのタブ）で nagaya を操作しています。このブラウザでは見るだけです。',
  none: '操作していたブラウザがいなくなりました。このブラウザで操作するには、主導権を取ってください。',
}

/** 主導権の状態に合わせて、ロックの画面を出し入れする */
export function startControlLock(o: ControlLockOptions): () => void {
  let overlay: HTMLDivElement | null = null
  let note: HTMLDivElement | null = null
  let button: HTMLButtonElement | null = null
  let last: ControlState = 'free'

  // 覆っているあいだは、キー入力・貼り付けを端末に届けない（フォーカスが端末に残っていても）
  const block = (e: Event): void => {
    if (!overlay || (e.target instanceof Node && overlay.contains(e.target))) return
    e.preventDefault()
    e.stopImmediatePropagation()
  }
  const blocked = ['keydown', 'keypress', 'keyup', 'paste', 'beforeinput', 'compositionstart'] as const

  const show = (state: Exclude<ControlState, 'free'>): void => {
    if (!overlay) {
      overlay = document.createElement('div')
      overlay.className = 'overlay control-lock'
      const box = document.createElement('div')
      box.className = 'dialog small'
      box.setAttribute('role', 'alertdialog')
      box.setAttribute('aria-modal', 'true')
      const h = document.createElement('h2')
      h.textContent = 'ほかの場所で操作しています'
      note = document.createElement('div')
      note.className = 'confirm-detail'
      const buttons = document.createElement('div')
      buttons.className = 'buttons'
      button = document.createElement('button')
      button.type = 'button'
      button.className = 'primary'
      button.addEventListener('click', () => {
        if (!button || button.disabled) return
        button.disabled = true
        button.textContent = '取得しています…'
        o.multi.claimAll()
      })
      buttons.append(button)
      box.append(h, note, buttons)
      overlay.append(box)
      document.body.append(overlay)
      // 端末にフォーカスが残っていると、打った文字が端末に入ってしまうので外す
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
      for (const t of blocked) window.addEventListener(t, block, true)
    }
    note!.textContent = MESSAGES[state]
    button!.disabled = false
    button!.textContent = 'クリックして制御取得'
    button!.focus()
  }

  const hide = (): void => {
    if (!overlay) return
    overlay.remove()
    overlay = note = button = null
    for (const t of blocked) window.removeEventListener(t, block, true)
  }

  const update = (): void => {
    const state = o.multi.controlState()
    if (state === last) {
      // 取得を求めたが取れなかった（あきらめた）: ボタンを押せるように戻す
      if (state !== 'free' && button?.disabled && !o.multi.claimPending()) show(state)
      return
    }
    const wasLocked = last !== 'free'
    last = state
    if (state === 'free') {
      hide()
      if (wasLocked) o.onAcquired()
    } else {
      show(state)
    }
  }

  const off = o.multi.on({ control: update, changed: update })
  update()
  return () => {
    off()
    hide()
  }
}

/**
 * ブラウザで出すメニュー（右クリック・≡ のメニュー）と確認の窓。
 * 以前は Electron のネイティブのメニューとダイアログで出していたもの。
 * React の外で DOM を直接作る（どこからでも Promise で呼べるように）
 */

export interface MenuItem<T> {
  label?: string
  /** 選んだときに返す値 */
  value?: T
  enabled?: boolean
  /** 印を付ける（チェックやラジオ） */
  checked?: boolean
  submenu?: MenuItem<T>[]
  separator?: boolean
  /** 右に小さく出す（ショートカットなど） */
  hint?: string
}

/** 最後にマウス・タッチを押した位置（メニューを出す場所） */
let lastPoint = { x: 0, y: 0 }
for (const type of ['pointerdown', 'contextmenu'] as const) {
  window.addEventListener(type, (e) => (lastPoint = { x: e.clientX, y: e.clientY }), true)
}

let closeOpen: (() => void) | null = null

/** メニューを出し、選ばれた値を返す（何も選ばれなければ null） */
export function showMenu<T>(items: MenuItem<T>[], at: { x: number; y: number } = lastPoint): Promise<T | null> {
  closeOpen?.()
  return new Promise((resolve) => {
    const layer = document.createElement('div')
    layer.className = 'menu-layer'
    let done = false
    const finish = (v: T | null): void => {
      if (done) return
      done = true
      closeOpen = null
      layer.remove()
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('blur', onBlur)
      resolve(v)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        e.stopPropagation()
        finish(null)
      }
    }
    const onBlur = (): void => finish(null)
    closeOpen = () => finish(null)
    layer.addEventListener('pointerdown', (e) => {
      if (e.target === layer) finish(null)
    })
    layer.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      if (e.target === layer) finish(null)
    })
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('blur', onBlur)

    /** 深さ d より深いメニュー（開いているサブメニュー）を閉じる */
    const closeDeeper = (d: number): void => {
      for (const m of layer.querySelectorAll<HTMLElement>('.menu')) if (Number(m.dataset.depth) > d) m.remove()
      for (const r of layer.querySelectorAll<HTMLElement>(`.menu[data-depth="${d}"] .menu-item.open`)) r.classList.remove('open')
    }

    const build = (list: MenuItem<T>[], x: number, y: number, d: number): HTMLElement => {
      const menu = document.createElement('div')
      menu.className = 'menu'
      menu.dataset.depth = String(d)
      menu.setAttribute('role', 'menu')
      for (const it of list) {
        if (it.separator) {
          menu.append(Object.assign(document.createElement('div'), { className: 'menu-sep' }))
          continue
        }
        const row = document.createElement('button')
        row.type = 'button'
        row.className = `menu-item${it.submenu ? ' has-sub' : ''}`
        row.setAttribute('role', 'menuitem')
        row.disabled = it.enabled === false
        const mark = document.createElement('span')
        mark.className = 'menu-check'
        mark.textContent = it.checked ? '✓' : ''
        const label = document.createElement('span')
        label.className = 'menu-label'
        label.textContent = it.label ?? ''
        const hint = document.createElement('span')
        hint.className = 'menu-hint'
        hint.textContent = it.submenu ? '›' : (it.hint ?? '')
        row.append(mark, label, hint)
        const openSub = (): void => {
          if (row.classList.contains('open')) return
          closeDeeper(d)
          if (!it.submenu || row.disabled) return
          row.classList.add('open')
          const r = row.getBoundingClientRect()
          build(it.submenu, r.right - 4, r.top - 4, d + 1)
        }
        row.addEventListener('pointerenter', openSub)
        row.addEventListener('click', (e) => {
          e.stopPropagation()
          if (it.submenu) return openSub()
          if (!row.disabled) finish(it.value ?? null)
        })
        menu.append(row)
      }
      layer.append(menu)
      // 画面からはみ出さないように置く
      const w = menu.offsetWidth
      const h = menu.offsetHeight
      const left = Math.max(4, Math.min(x, window.innerWidth - w - 4))
      const top = Math.max(4, Math.min(y, window.innerHeight - h - 4))
      menu.style.left = `${left}px`
      menu.style.top = `${top}px`
      return menu
    }
    document.body.append(layer)
    const first = build(items, at.x, at.y, 0)
    first.querySelector<HTMLButtonElement>('.menu-item:not(:disabled)')?.focus({ preventScroll: true })
  })
}

/** 確認の窓。OK なら true（doc は出す先。別の窓に出すとき） */
export function confirmDialog(message: string, detail: string, ok: string, doc: Document = document): Promise<boolean> {
  return new Promise((resolve) => {
    const overlay = doc.createElement('div')
    overlay.className = 'overlay'
    const box = doc.createElement('div')
    box.className = 'dialog small'
    const h = doc.createElement('h2')
    h.textContent = message
    const p = doc.createElement('div')
    p.className = 'confirm-detail'
    p.textContent = detail
    const buttons = doc.createElement('div')
    buttons.className = 'buttons'
    const cancel = doc.createElement('button')
    cancel.type = 'button'
    cancel.textContent = 'キャンセル'
    const okBtn = doc.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'primary danger'
    okBtn.textContent = ok
    buttons.append(cancel, okBtn)
    box.append(h, p, buttons)
    overlay.append(box)
    const finish = (v: boolean): void => {
      overlay.remove()
      resolve(v)
    }
    cancel.addEventListener('click', () => finish(false))
    okBtn.addEventListener('click', () => finish(true))
    overlay.addEventListener('mousedown', (e) => {
      if (e.target === overlay) finish(false)
    })
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') finish(false)
    })
    doc.body.append(overlay)
    cancel.focus()
  })
}

/** 知らせの窓（OK だけ） */
export function alertDialog(message: string, detail: string): Promise<void> {
  return new Promise((resolve) => {
    const overlay = document.createElement('div')
    overlay.className = 'overlay'
    const box = document.createElement('div')
    box.className = 'dialog small'
    const h = document.createElement('h2')
    h.textContent = message
    const p = document.createElement('div')
    p.className = 'confirm-detail'
    p.textContent = detail
    const buttons = document.createElement('div')
    buttons.className = 'buttons'
    const okBtn = document.createElement('button')
    okBtn.type = 'button'
    okBtn.className = 'primary'
    okBtn.textContent = 'OK'
    buttons.append(okBtn)
    box.append(h, p, buttons)
    overlay.append(box)
    const finish = (): void => {
      overlay.remove()
      resolve()
    }
    okBtn.addEventListener('click', finish)
    overlay.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' || e.key === 'Enter') finish()
    })
    document.body.append(overlay)
    okBtn.focus()
  })
}

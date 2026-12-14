/**
 * キーボードの入力先を端末だけにする。
 *
 * タブ・サイドバー・ツールのボタンなどがフォーカスを取ると、端末に打ったつもりのキーが
 * そちらへ行く（Enter や Space でボタンが押されてしまう）。そこで、
 * - ボタンなどを押しても、フォーカスを動かさない（mousedown の既定の動作を止める。click は届く）
 * - それでも端末以外に移ったら（Tab キー・ドラッグできる要素など）、端末に戻す
 * ただし、入力欄・ダイアログ・メニュー・ダッシュボードとボードの画面は、これまでどおりフォーカスを取る。
 */

/** フォーカスを取ってよい場所 */
const KEEP = '.xterm, .overlay, .menu-layer, input, textarea, select, [contenteditable=""], [contenteditable="true"]'
/** フォーカスを自分で受け持つ画面（キーで操作する） */
const VIEW_ROOT = '.dash, .board'
/** フォーカスを取りうる要素 */
const FOCUSABLE = 'button, a[href], summary, [tabindex], [role="tab"], [role="button"]'

/** refocus: 端末にフォーカスを戻す（戻す先が無ければ何もしない）。返り値で外す */
export function installFocusGuard(refocus: () => void): () => void {
  const onMouseDown = (e: MouseEvent): void => {
    const el = e.target instanceof Element ? e.target : null
    if (!el || el.closest(KEEP)) return
    const target = el.closest(FOCUSABLE)
    if (!target || target.matches(VIEW_ROOT)) return
    // ドラッグで並べ替える要素は、既定の動作を止めるとドラッグが始まらない（focusin の側で戻す）
    if (el.closest('[draggable="true"]')) return
    e.preventDefault()
  }
  const onFocusIn = (e: FocusEvent): void => {
    const el = e.target instanceof HTMLElement ? e.target : null
    if (!el || el.closest(KEEP)) return
    const root = el.closest<HTMLElement>(VIEW_ROOT)
    if (root) {
      if (el !== root) root.focus({ preventScroll: true })
      return
    }
    el.blur()
    refocus()
  }
  document.addEventListener('mousedown', onMouseDown, true)
  document.addEventListener('focusin', onFocusIn, true)
  return () => {
    document.removeEventListener('mousedown', onMouseDown, true)
    document.removeEventListener('focusin', onFocusIn, true)
  }
}

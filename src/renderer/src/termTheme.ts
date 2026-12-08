/**
 * テーマ（システム・ライト・ダーク）と、端末（xterm.js）の色。
 * テーマはブラウザごとに覚える（localStorage）。<html data-theme="light|dark"> で CSS の色を切り替える
 */
import type { ITheme } from '@xterm/xterm'
import type { ThemeSetting } from '@shared/types'

const LIGHT: ITheme = {
  background: '#ffffff',
  foreground: '#2c2c2a',
  cursor: '#2c2c2a',
  cursorAccent: '#ffffff',
  selectionBackground: 'rgba(55,138,221,.30)',
}
const DARK: ITheme = {
  background: '#1a1a19',
  foreground: '#e8e6df',
  cursor: '#e8e6df',
  cursorAccent: '#1a1a19',
  selectionBackground: 'rgba(55,138,221,.40)',
}

const STORAGE_KEY = 'nagaya.theme'
const systemDark = window.matchMedia('(prefers-color-scheme: dark)')
const listeners = new Set<() => void>()

function load(): ThemeSetting {
  try {
    const v = localStorage.getItem(STORAGE_KEY)
    return v === 'light' || v === 'dark' ? v : 'system'
  } catch {
    return 'system'
  }
}

let current: ThemeSetting = load()

function apply(): void {
  const root = document.documentElement
  if (current === 'system') delete root.dataset.theme
  else root.dataset.theme = current
  listeners.forEach((l) => l())
}
apply()
systemDark.addEventListener('change', () => {
  if (current === 'system') listeners.forEach((l) => l())
})

export function getTheme(): ThemeSetting {
  return current
}

export function setTheme(t: ThemeSetting): void {
  current = t
  try {
    localStorage.setItem(STORAGE_KEY, t)
  } catch {
    // 覚えておけなくても切り替えはする
  }
  apply()
}

export function isDark(): boolean {
  return current === 'dark' || (current === 'system' && systemDark.matches)
}

/** テーマが変わったとき（システムの設定が変わったときも） */
export function onThemeChange(l: () => void): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}

export const termTheme = (): ITheme => (isDark() ? DARK : LIGHT)

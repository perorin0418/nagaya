/**
 * ブラウザ版の端末で使う Web フォント（Google Fonts）。
 * ブラウザでは、その端末（スマホなど）に入っているフォントしか使えないので、等幅のフォントを Web から読み込む。
 * 日本語は、どのフォントを選んでも BIZ UDGothic（Web フォント）で出す（既定のフォントの並びに入っている）
 */

/** 選べる Web フォント（名前と、Google Fonts の family の指定） */
export const WEB_FONTS: { family: string; query: string; note: string }[] = [
  { family: 'JetBrains Mono', query: 'JetBrains+Mono:wght@400;700', note: '読みやすい等幅（既定）' },
  { family: 'Fira Code', query: 'Fira+Code:wght@400;700', note: '合字あり' },
  { family: 'Source Code Pro', query: 'Source+Code+Pro:wght@400;700', note: '' },
  { family: 'IBM Plex Mono', query: 'IBM+Plex+Mono:wght@400;700', note: '' },
  { family: 'Roboto Mono', query: 'Roboto+Mono:wght@400;700', note: '' },
  { family: 'Ubuntu Mono', query: 'Ubuntu+Mono:wght@400;700', note: '幅が狭い' },
  { family: 'Inconsolata', query: 'Inconsolata:wght@400;700', note: '' },
  { family: 'Noto Sans Mono', query: 'Noto+Sans+Mono:wght@400;700', note: '' },
  { family: 'M PLUS 1 Code', query: 'M+PLUS+1+Code:wght@400;700', note: '日本語あり' },
  { family: 'BIZ UDGothic', query: 'BIZ+UDGothic:wght@400;700', note: '日本語あり' },
]

/** 必ず読み込むフォント（既定のフォントと、日本語の補い） */
const ALWAYS = ['JetBrains Mono', 'BIZ UDGothic']

const loaded = new Set<string>()
const listeners = new Set<() => void>()

/** Web フォントを読み終えたとき（端末の文字の大きさを測り直すため） */
export function onWebFontLoaded(l: () => void): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}

/** family（カンマ区切り）のうち Web フォントのものを読み込む。日本語の補いのフォントも読み込む */
export function ensureWebFont(family: string): void {
  if (typeof document === 'undefined') return
  const names = [...family.split(','), ...ALWAYS].map((n) => n.trim().replace(/^["']|["']$/g, '')).filter(Boolean)
  for (const name of names) {
    const font = WEB_FONTS.find((f) => f.family.toLowerCase() === name.toLowerCase())
    if (!font || loaded.has(font.family)) continue
    loaded.add(font.family)
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = `https://fonts.googleapis.com/css2?family=${font.query}&display=swap`
    document.head.append(link)
    // 読み込みが終わったら知らせる（英数字と日本語の両方）
    link.addEventListener('load', () => {
      void Promise.all([
        document.fonts.load(`16px "${font.family}"`, 'abc'),
        document.fonts.load(`16px "${font.family}"`, 'あ漢'),
      ])
        .catch(() => undefined)
        .then(() => listeners.forEach((l) => l()))
    })
  }
}

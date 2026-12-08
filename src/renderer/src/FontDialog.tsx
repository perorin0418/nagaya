import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  DEFAULT_FONT,
  fontFamilyCss,
  MAX_FONT_SIZE,
  MIN_FONT_SIZE,
  normalizeFont,
} from '@shared/font'
import type { FontSetting } from '@shared/types'
import { ensureWebFont, WEB_FONTS } from './webfonts'

interface Props {
  initial: FontSetting
  /** 入力が変わるたびに呼ぶ（開いている端末にすぐ反映して見てもらう） */
  onPreview(font: FontSetting): void
  onCancel(): void
  onSubmit(font: FontSetting): void
}

/** 「その他」を選んだとき */
const OTHER = '__other__'

/** 端末のフォントを選ぶダイアログ */
export function FontDialog({ initial, onPreview, onCancel, onSubmit }: Props) {
  const [family, setFamily] = useState(initial.family)
  const [size, setSize] = useState(String(initial.size))
  const known = (f: string) => f === '' || WEB_FONTS.some((w) => w.family === f)
  const [choice, setChoice] = useState(known(initial.family) ? initial.family : OTHER)
  const input = useRef<HTMLInputElement>(null)
  const font = normalizeFont({ family, size: Number(size) })

  function choose(v: string) {
    setChoice(v)
    if (v !== OTHER) setFamily(v)
    else setTimeout(() => input.current?.focus())
  }

  useEffect(() => {
    ensureWebFont(font.family)
  }, [font.family])

  useEffect(() => {
    onPreview(font)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [font.family, font.size])

  function submit(e: FormEvent) {
    e.preventDefault()
    onSubmit(font)
  }

  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onCancel()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') onCancel()
      }}
    >
      <form className="dialog" onSubmit={submit}>
        <h2>端末のフォント</h2>
        <label>
          <span>フォント</span>
          <select value={choice} onChange={(e) => choose(e.target.value)}>
            <option value="">既定（JetBrains Mono ＋ 日本語は BIZ UDGothic）</option>
            {WEB_FONTS.map((f) => (
              <option key={f.family} value={f.family}>
                {f.family}
                {f.note ? `（${f.note}）` : ''}
              </option>
            ))}
            <option value={OTHER}>その他（この端末に入っているフォントの名前を入れる）</option>
          </select>
        </label>
        {choice === OTHER ? (
          <label>
            <span>フォントの名前</span>
            <input ref={input} value={family} placeholder="例: HackGen Console NF" onChange={(e) => setFamily(e.target.value)} />
          </label>
        ) : null}
        <div className="hint">
          Google Fonts の Web フォントなので、どの端末でも同じに出る（このブラウザだけの設定）。日本語は BIZ UDGothic で出る。
          「その他」は、このブラウザの端末に入っているフォントだけが使える
        </div>
        <label>
          <span>大きさ（px）</span>
          <input
            type="number"
            min={MIN_FONT_SIZE}
            max={MAX_FONT_SIZE}
            step={1}
            value={size}
            onChange={(e) => setSize(e.target.value)}
          />
        </label>
        <div
          className="font-preview"
          style={{
            fontFamily: fontFamilyCss(font.family),
            fontSize: `${font.size}px`,
          }}
        >
          {'❯ 1. Yes  ●  0O1lI|  =>  != \n日本語の表示: 認証の作り直し（確認待ち）'}
        </div>
        <div className="buttons">
          <button
            type="button"
            className="reset"
            onClick={() => {
              setFamily(DEFAULT_FONT.family)
              setChoice(DEFAULT_FONT.family)
              setSize(String(DEFAULT_FONT.size))
            }}
          >
            既定に戻す
          </button>
          <button type="button" onClick={onCancel}>
            キャンセル
          </button>
          <button type="submit" className="primary">
            保存
          </button>
        </div>
      </form>
    </div>
  )
}

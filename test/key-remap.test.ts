import { describe, expect, it } from 'vitest'
import { ALL_STATES, decodeKeyRemap, encodeKeyRemap, normalizeKeyRemap, remapKey, type KeyRemapRule } from '../src/shared/keyRemap'
import type { KeyStroke } from '../src/shared/voice'

const ks = (code: string, key: string, mods: Partial<KeyStroke> = {}): KeyStroke => ({ code, key, ctrl: false, alt: false, shift: false, meta: false, ...mods })
const ENTER = ks('Enter', 'Enter')
const ALT_ENTER = ks('Enter', 'Enter', { alt: true })
const CTRL_S = ks('KeyS', 's', { ctrl: true })
const rule = (r: Partial<KeyRemapRule> & Pick<KeyRemapRule, 'from' | 'to'>): KeyRemapRule => ({ agent: '', states: [...ALL_STATES], ...r })

describe('remapKey（キーの置き換え）', () => {
  const claude = {
    rules: [
      rule({ from: ENTER, to: [ALT_ENTER], agent: 'claude', states: ['idle', 'working'] }),
      rule({ from: CTRL_S, to: [ENTER], agent: 'claude', states: ['idle', 'working'] }),
    ],
  }

  it('登録したキーを、送るキーの文字に置き換える', () => {
    expect(remapKey(claude, { key: ENTER, agent: 'claude', state: 'idle' })).toBe('\x1b\r')
    expect(remapKey(claude, { key: CTRL_S, agent: 'claude', state: 'working' })).toBe('\r')
  })

  it('判定ルール・状態が合わないときや、登録していないキーは置き換えない', () => {
    expect(remapKey(claude, { key: ENTER, agent: 'shell', state: 'idle' })).toBeNull()
    expect(remapKey(claude, { key: ENTER, agent: 'claude', state: 'blocked' })).toBeNull()
    expect(remapKey(claude, { key: ks('KeyS', 'S', { ctrl: true, shift: true }), agent: 'claude', state: 'idle' })).toBeNull()
    expect(remapKey(claude, { key: ks('KeyA', 'a'), agent: 'claude', state: 'idle' })).toBeNull()
  })

  it('変換中は置き換えない', () => {
    expect(remapKey(claude, { key: ENTER, composing: true, agent: 'claude', state: 'idle' })).toBeNull()
  })

  it('判定ルールが空ならすべてのタブ。送るキーは順につなぐ。矢印は端末のモードに合わせる', () => {
    const s = { rules: [rule({ from: ks('F2', 'F2'), to: [ks('ArrowUp', 'ArrowUp'), ENTER] })] }
    expect(remapKey(s, { key: ks('F2', 'F2'), agent: 'anything', state: 'unknown' })).toBe('\x1b[A\r')
    expect(remapKey(s, { key: ks('F2', 'F2'), agent: 'anything', state: 'unknown', appCursor: true })).toBe('\x1bOA\r')
  })

  it('上にある置き換えを先に使う。送るキーが無い・状態が無いものは飛ばす', () => {
    const s = {
      rules: [
        rule({ from: ENTER, to: [] }),
        rule({ from: ENTER, to: [CTRL_S], states: [] }),
        rule({ from: ENTER, to: [ALT_ENTER] }),
        rule({ from: ENTER, to: [CTRL_S] }),
      ],
    }
    expect(remapKey(s, { key: ENTER, agent: 'claude', state: 'idle' })).toBe('\x1b\r')
  })
})

describe('normalizeKeyRemap（覚えた設定を整える）', () => {
  it('壊れたものは既定（置き換えなし）にする', () => {
    expect(decodeKeyRemap(null)).toEqual({ rules: [] })
    expect(decodeKeyRemap('{')).toEqual({ rules: [] })
    expect(normalizeKeyRemap({ rules: 'x' })).toEqual({ rules: [] })
  })

  it('おかしい置き換え・送れないキー・知らない状態を捨てる。状態が無ければすべてにする', () => {
    const s = normalizeKeyRemap({
      rules: [
        { from: null, to: [ENTER] },
        { from: ENTER, to: [ENTER, ks('MetaLeft', 'Meta', { meta: true }), 3], agent: ' claude ', states: ['idle', 'nope'] },
        { from: CTRL_S, to: [ENTER] },
      ],
    })
    expect(s.rules).toEqual([
      { from: ENTER, to: [ENTER], agent: 'claude', states: ['idle'] },
      { from: CTRL_S, to: [ENTER], agent: '', states: [...ALL_STATES] },
    ])
  })

  it('書き出して読み直すと同じになる', () => {
    const s = { rules: [rule({ from: CTRL_S, to: [ENTER], agent: 'claude', states: ['idle'] })] }
    expect(decodeKeyRemap(encodeKeyRemap(s))).toEqual(s)
  })
})

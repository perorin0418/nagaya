/**
 * キーの置き換え（@shared/keyRemap）の設定。ブラウザごとに覚える（localStorage）
 */
import { decodeKeyRemap, encodeKeyRemap, normalizeKeyRemap, type KeyRemapSettings } from '@shared/keyRemap'

const STORAGE_KEY = 'nagaya.keyRemap'

function load(): KeyRemapSettings {
  try {
    return decodeKeyRemap(localStorage.getItem(STORAGE_KEY))
  } catch {
    return decodeKeyRemap(null)
  }
}

let current: KeyRemapSettings = load()

export function getKeyRemap(): KeyRemapSettings {
  return current
}

export function setKeyRemap(s: KeyRemapSettings): void {
  current = normalizeKeyRemap(s)
  try {
    localStorage.setItem(STORAGE_KEY, encodeKeyRemap(current))
  } catch {
    // 覚えておけなくても、開いているあいだは効かせる
  }
}

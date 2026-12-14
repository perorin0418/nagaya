import { describe, expect, it } from 'vitest'
import { CredentialKeeper, S3Client, type HttpFetch, type HttpResponse } from '../src/shared/box/aws'
import {
  characterErrorRate,
  cleanKeyterms,
  decodeKeyterms,
  decodeVoiceSettings,
  DEFAULT_VOICE_SETTINGS,
  encodeVoiceSettings,
  isSendableKey,
  keyStrokeBytes,
  keyStrokeLabel,
  keyStrokeOf,
  matchesKeyDown,
  MAX_SEND_DELAY_MS,
  MAX_SEND_KEYS,
  normalizeVoiceSettings,
  pttKeyProblem,
  type KeyStroke,
  DEFAULT_VOICE_KEYTERMS,
  encodeKeyterms,
  MAX_VOICE_KEYTERMS,
  normalizeForCer,
  parseKeytermText,
  RtfMeter,
  voiceModel,
  voiceOptions,
} from '../src/shared/voice'
import { s3KeytermStore } from '../src/shared/voiceStore'

describe('voiceModel', () => {
  it('id で選び、選んでいない・知らない id なら「正確」（small）にする', () => {
    expect(voiceModel('small').arch).toBe(4)
    expect(voiceModel('tiny').arch).toBe(2)
    expect(voiceModel('medium').id).toBe('small')
    expect(voiceModel(null).id).toBe('small')
  })
})

describe('キーターム', () => {
  it('はじめの一覧は、整えても変わらない（重なり・カンマが無い）', () => {
    expect(cleanKeyterms(DEFAULT_VOICE_KEYTERMS)).toEqual([...DEFAULT_VOICE_KEYTERMS])
  })

  it('1 行 1 語の文字から、空白・空行・重なりを除いて作る。カンマは空白にする', () => {
    expect(parseKeytermText('  コミット \n\nマージ\r\nコミット\nnagaya, koya\n型、チェック')).toEqual(['コミット', 'マージ', 'nagaya koya', '型 チェック'])
  })

  it('長すぎる語は除き、数は上限で切る', () => {
    expect(cleanKeyterms(['あ'.repeat(41), 'い'.repeat(40)])).toEqual(['い'.repeat(40)])
    const many = Array.from({ length: MAX_VOICE_KEYTERMS + 5 }, (_, i) => `語${i}`)
    expect(cleanKeyterms(many)).toHaveLength(MAX_VOICE_KEYTERMS)
  })

  it('共有の一覧は JSON で行き来し、形が違えば null', () => {
    expect(decodeKeyterms(encodeKeyterms(['コミット', 'コミット', ' マージ ']))).toEqual(['コミット', 'マージ'])
    expect(decodeKeyterms('{"version":2,"terms":[]}')).toBeNull()
    expect(decodeKeyterms('{"version":1}')).toBeNull()
    expect(decodeKeyterms('壊れた')).toBeNull()
    expect(decodeKeyterms('{"version":1,"terms":["a",3,null]}')).toEqual(['a'])
  })

  it('認識の設定: 上限は 13.0、言葉はカンマでつなぐ。言葉が無ければ keyterms を付けない', () => {
    expect(voiceOptions(['コミット', 'マージ'])).toEqual({ max_tokens_per_second: '13.0', keyterms: 'コミット,マージ' })
    expect(voiceOptions([])).toEqual({ max_tokens_per_second: '13.0' })
  })
})

describe('RtfMeter', () => {
  it('処理時間の合計 ÷ 音声の長さの合計', () => {
    const m = new RtfMeter()
    expect(m.value).toBeNull()
    m.addAudio(2)
    m.addAudio(3)
    m.addPass(250)
    m.addPass(250)
    expect(m.value).toBeCloseTo(0.1)
  })

  it('負の値・数でない値は数えず、reset で 0 に戻す', () => {
    const m = new RtfMeter()
    m.addAudio(-1)
    m.addAudio(Number.NaN)
    m.addPass(-5)
    expect(m.value).toBeNull()
    m.addAudio(1)
    m.addPass(100)
    m.reset()
    expect(m.value).toBeNull()
    expect(m.ms).toBe(0)
  })
})

describe('characterErrorRate', () => {
  it('同じなら 0', () => {
    expect(characterErrorRate('今日は晴れ。', '今日は晴れ')).toEqual({ errors: 0, length: 5, rate: 0 })
  })

  it('置換・脱落・挿入をそれぞれ 1 と数える', () => {
    expect(characterErrorRate('あいうえお', 'あいかえお').errors).toBe(1)
    expect(characterErrorRate('あいうえお', 'あいえお').errors).toBe(1)
    expect(characterErrorRate('あいうえお', 'あいうえおか').errors).toBe(1)
    expect(characterErrorRate('あいうえお', 'かきくけこ').rate).toBe(1)
  })

  it('空白・句読点・改行と、全角・半角の違いは数えない', () => {
    expect(normalizeForCer('ＡＢＣ、 1２3。\n「です」')).toBe('ABC123です')
    expect(characterErrorRate('午後3時から。', '午後３時から').errors).toBe(0)
  })

  it('原稿が空なら rate は null', () => {
    expect(characterErrorRate('', 'あ')).toEqual({ errors: 1, length: 0, rate: null })
  })
})

describe('s3KeytermStore', () => {
  function fakeS3(status?: number) {
    const objects = new Map<string, { body: Uint8Array; headers: Record<string, string> }>()
    const fetchFn: HttpFetch = async (url, init) => {
      const key = decodeURIComponent(new URL(url).pathname.slice(1))
      const res = (code: number, body: Uint8Array | string = ''): HttpResponse => {
        const b = typeof body === 'string' ? new TextEncoder().encode(body) : body
        return {
          ok: code < 300,
          status: code,
          headers: { get: () => null },
          text: async () => new TextDecoder().decode(b),
          arrayBuffer: async () => b.slice().buffer,
        }
      }
      if (status) return res(status, '<Error><Code>AccessDenied</Code></Error>')
      if (init.method === 'PUT') {
        objects.set(key, { body: init.body as Uint8Array, headers: init.headers })
        return res(200)
      }
      const o = objects.get(key)
      return o ? res(200, o.body) : res(404, '<Error><Code>NoSuchKey</Code></Error>')
    }
    const creds = new CredentialKeeper(async () => ({ accessKeyId: 'A', secretAccessKey: 'S', sessionToken: 'T', expiresAt: Date.now() + 3600_000 }))
    const s3 = new S3Client({ region: 'ap-northeast-1', bucket: 'box-bucket' }, creds, fetchFn)
    return { objects, store: s3KeytermStore(() => s3) }
  }

  it('まだ無ければ null。保存すると、shared/ に no-cache の JSON で置き、読める', async () => {
    const { objects, store } = fakeS3()
    expect(await store.load()).toBeNull()
    await store.save(['コミット', 'マージ'])
    const o = objects.get('shared/voice-keyterms.json')!
    expect(o.headers['cache-control']).toBe('no-cache')
    expect(o.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(await store.load()).toEqual(['コミット', 'マージ'])
  })

  it('権限が無い（403）などは、無いことにせずエラーにする', async () => {
    const { store } = fakeS3(403)
    await expect(store.load()).rejects.toThrow(/AccessDenied/)
  })
})

/** テスト用のキー（code と key を渡し、修飾キーを足す） */
function key(code: string, k: string, mods: Partial<Pick<KeyStroke, 'ctrl' | 'alt' | 'shift' | 'meta'>> = {}): KeyStroke {
  return { code, key: k, ctrl: false, alt: false, shift: false, meta: false, ...mods }
}

describe('キー入力（プッシュ・トゥ・トーク・送るキー）', () => {
  it('名前は修飾キー + キー。英字は code から読み、修飾キーだけなら左右を付ける', () => {
    expect(keyStrokeLabel(key('KeyS', 's', { ctrl: true }))).toBe('Ctrl+S')
    // Ctrl を押しながらだと key が制御文字になる環境でも S と出す
    expect(keyStrokeLabel(key('KeyS', '\x13', { ctrl: true }))).toBe('Ctrl+S')
    expect(keyStrokeLabel(key('Enter', 'Enter'))).toBe('Enter')
    expect(keyStrokeLabel(key('Space', ' ', { ctrl: true }))).toBe('Ctrl+Space')
    expect(keyStrokeLabel(key('AltRight', 'Alt'))).toBe('右Alt')
  })

  it('修飾キーを単独で押したときは、自分自身の印を外す（押したとき・離したときで揃える）', () => {
    const down = keyStrokeOf({ code: 'AltRight', key: 'Alt', ctrlKey: false, altKey: true, shiftKey: false, metaKey: false })
    expect(down).toEqual(key('AltRight', 'Alt'))
    expect(matchesKeyDown(key('AltRight', 'Alt'), down)).toBe(true)
  })

  it('押したキーは、code と修飾キーがすべて合うときだけ当たる', () => {
    const ptt = key('Space', ' ', { ctrl: true })
    expect(matchesKeyDown(ptt, key('Space', ' ', { ctrl: true }))).toBe(true)
    expect(matchesKeyDown(ptt, key('Space', ' '))).toBe(false)
    expect(matchesKeyDown(ptt, key('Space', ' ', { ctrl: true, shift: true }))).toBe(false)
    expect(matchesKeyDown(ptt, key('Enter', 'Enter', { ctrl: true }))).toBe(false)
  })

  it('端末に送る文字は、端末でそのキーを押したときと同じ', () => {
    expect(keyStrokeBytes(key('Enter', 'Enter'))).toBe('\r')
    expect(keyStrokeBytes(key('KeyS', 's', { ctrl: true }))).toBe('\x13')
    expect(keyStrokeBytes(key('KeyS', '\x13', { ctrl: true }))).toBe('\x13')
    expect(keyStrokeBytes(key('KeyM', 'm', { ctrl: true }))).toBe('\r')
    expect(keyStrokeBytes(key('Enter', 'Enter', { alt: true }))).toBe('\x1b\r')
    expect(keyStrokeBytes(key('Tab', 'Tab'))).toBe('\t')
    expect(keyStrokeBytes(key('Tab', 'Tab', { shift: true }))).toBe('\x1b[Z')
    expect(keyStrokeBytes(key('Escape', 'Escape'))).toBe('\x1b')
    expect(keyStrokeBytes(key('KeyA', 'a'))).toBe('a')
    expect(keyStrokeBytes(key('KeyA', 'a', { alt: true }))).toBe('\x1ba')
    expect(keyStrokeBytes(key('ArrowUp', 'ArrowUp'))).toBe('\x1b[A')
    expect(keyStrokeBytes(key('ArrowUp', 'ArrowUp'), true)).toBe('\x1bOA')
    expect(keyStrokeBytes(key('ArrowUp', 'ArrowUp', { ctrl: true }))).toBe('\x1b[1;5A')
    expect(keyStrokeBytes(key('F5', 'F5'))).toBe('\x1b[15~')
    expect(keyStrokeBytes(key('BracketLeft', '[', { ctrl: true }))).toBe('\x1b')
  })

  it('送れないキー（Meta・修飾キーだけ・Ctrl と特殊キーの組み合わせ）は null', () => {
    expect(keyStrokeBytes(key('KeyS', 's', { meta: true }))).toBeNull()
    expect(keyStrokeBytes(key('ControlLeft', 'Control'))).toBeNull()
    expect(keyStrokeBytes(key('Enter', 'Enter', { ctrl: true }))).toBeNull()
    expect(keyStrokeBytes(key('Digit1', '1', { ctrl: true }))).toBeNull()
    expect(isSendableKey(key('Enter', 'Enter'))).toBe(true)
    expect(isSendableKey(key('AltRight', 'Alt'))).toBe(false)
  })

  it('プッシュ・トゥ・トークには、修飾キーなしで文字・Enter などを打つキーを選ばせない', () => {
    expect(pttKeyProblem(key('KeyA', 'a'))).not.toBeNull()
    expect(pttKeyProblem(key('Space', ' '))).not.toBeNull()
    expect(pttKeyProblem(key('Enter', 'Enter'))).not.toBeNull()
    expect(pttKeyProblem(key('ArrowUp', 'ArrowUp'))).not.toBeNull()
    expect(pttKeyProblem(key('Space', ' ', { ctrl: true }))).toBeNull()
    expect(pttKeyProblem(key('F8', 'F8'))).toBeNull()
    expect(pttKeyProblem(key('AltRight', 'Alt'))).toBeNull()
    expect(pttKeyProblem(key('ScrollLock', 'ScrollLock'))).toBeNull()
  })
})

describe('音声入力の設定', () => {
  it('既定は、貼り付ける・プッシュ・トゥ・トークなし・送るキーは Enter（自動では押さない）', () => {
    expect(DEFAULT_VOICE_SETTINGS.paste).toBe(true)
    expect(DEFAULT_VOICE_SETTINGS.pttKey).toBeNull()
    expect(DEFAULT_VOICE_SETTINGS.autoSend).toBe(false)
    expect(DEFAULT_VOICE_SETTINGS.sendKeys.map(keyStrokeLabel)).toEqual(['Enter'])
  })

  it('覚えたものを読み戻せる（送るキーは複数・順を保つ）', () => {
    const s = {
      paste: false,
      pttKey: key('F8', 'F8'),
      autoSend: true,
      sendKeys: [key('KeyS', 's', { ctrl: true }), key('Enter', 'Enter')],
      sendDelayMs: 300,
    }
    expect(decodeVoiceSettings(encodeVoiceSettings(s), null)).toEqual(s)
  })

  it('設定が無ければ、前の版の「貼り付ける」のチェックを引き継ぐ', () => {
    expect(decodeVoiceSettings(null, '0').paste).toBe(false)
    expect(decodeVoiceSettings(null, '1').paste).toBe(true)
    expect(decodeVoiceSettings(null, null)).toEqual(DEFAULT_VOICE_SETTINGS)
    expect(decodeVoiceSettings('{壊れた', '0').paste).toBe(false)
  })

  it('おかしい項目は既定にし、送れないキーは除き、数と待ち時間は上限で切る', () => {
    const s = normalizeVoiceSettings({
      paste: 'yes',
      pttKey: { code: '' },
      autoSend: 1,
      sendKeys: [key('KeyS', 's', { meta: true }), { code: 'Enter' }, ...Array.from({ length: 20 }, () => key('Enter', 'Enter'))],
      sendDelayMs: 99999,
    })
    expect(s.paste).toBe(true)
    expect(s.pttKey).toBeNull()
    expect(s.autoSend).toBe(false)
    expect(s.sendKeys).toHaveLength(MAX_SEND_KEYS)
    expect(s.sendKeys.every((k) => k.code === 'Enter')).toBe(true)
    expect(s.sendDelayMs).toBe(MAX_SEND_DELAY_MS)
    expect(normalizeVoiceSettings({ sendDelayMs: -5 }).sendDelayMs).toBe(0)
    expect(normalizeVoiceSettings({ sendDelayMs: 'abc' }).sendDelayMs).toBe(DEFAULT_VOICE_SETTINGS.sendDelayMs)
  })
})

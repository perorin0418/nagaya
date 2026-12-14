import { describe, expect, it } from 'vitest'
import { CredentialKeeper, S3Client, type HttpFetch, type HttpResponse } from '../src/shared/box/aws'
import {
  characterErrorRate,
  cleanKeyterms,
  decodeKeyterms,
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

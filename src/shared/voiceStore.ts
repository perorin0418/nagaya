/**
 * 音声入力の言葉（キーターム）の一覧の置き場（サイトに保存し、どのブラウザでも同じものを使う）。
 * 宅配ボックスのバケットの shared/voice-keyterms.json に、JSON で置く（暗号化はしない。1 日で消さない）。
 * 書き込みは後勝ち（同時に保存すると、後から保存したほうが残る）
 */
import { AwsError, type S3Client } from './box/aws'
import { decodeKeyterms, encodeKeyterms, VOICE_KEYTERMS_KEY } from './voice'

/** 言葉の一覧の置き場。load は、まだ保存していなければ null */
export interface KeytermStore {
  load(): Promise<string[] | null>
  save(terms: string[]): Promise<void>
}

export function s3KeytermStore(s3: () => S3Client): KeytermStore {
  return {
    load: async () => {
      try {
        return decodeKeyterms(new TextDecoder().decode(await s3().get(VOICE_KEYTERMS_KEY)))
      } catch (e) {
        if (e instanceof AwsError && e.status === 404) return null // まだ保存していない
        throw e
      }
    },
    save: async (terms) => {
      await s3().put(VOICE_KEYTERMS_KEY, new TextEncoder().encode(encodeKeyterms(terms)), {
        contentType: 'application/json; charset=utf-8',
        // ほかのブラウザで書き換えるので、古いものを使わせない
        cacheControl: 'no-cache',
      })
    },
  }
}

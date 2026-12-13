/**
 * 更新で退けた古いファイル（「<名前>.nagaya-old」）の後始末。
 * 置き換えは更新役（src/main/updateHelper.cjs）が行い、退けたものもそこで消す。
 * 消せずに残ったもの（ほかのプログラムが開いていたなど）は、次に起動したときにここで消す。
 */
import type { Dirent } from 'node:fs'
import { join } from 'node:path'
import { logger } from './log'
import { realFs } from './realFs'

// asar の扱いのない fs を使う（app.asar.nagaya-old などを消すため。src/main/realFs.ts）
const { readdirSync, rmSync } = realFs()
const log = logger('update')

export const OLD_SUFFIX = '.nagaya-old'

/** dest の中の「.nagaya-old」を消す（まだ使われていて消せないものは残す）。消した数を返す */
export function cleanupOldFiles(dest: string): number {
  let n = 0
  const walk = (dir: string): void => {
    let names: Dirent[]
    try {
      names = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const d of names) {
      const p = join(dir, d.name)
      if (d.isDirectory()) walk(p)
      else if (d.name.endsWith(OLD_SUFFIX)) {
        try {
          rmSync(p, { force: true })
          n++
        } catch (e) {
          // 次の起動で消す
          log.warn(`退けた古いファイルを消せませんでした（次の起動で消します）: ${p}`, e)
        }
      }
    }
  }
  walk(dest)
  if (n > 0) log.info(`前の更新で退けた古いファイルを ${n} 個消しました`)
  return n
}

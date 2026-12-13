/**
 * 動いている nagaya のフォルダーのファイルを、新しい版のファイルに置き換える（外のプログラムを使わない）。
 *
 * Windows では、動いている exe・読み込んだ DLL も、名前は変えられる（上書き・削除はできない）。
 * そこで、古いファイルの名前を「<名前>.nagaya-old」に変えてから、新しいファイルを同じ名前で置く。
 * 動いている古い nagaya は、名前を変えたファイルを使い続け、次に起動したものが新しいファイルを使う。
 * 「.nagaya-old」は、次に起動したときに消す（cleanupOldFiles）。
 *
 * 途中で失敗したら、それまでに置き換えたものを元に戻す（古い版のまま動けるように）。
 * 前の版にしかないファイルは消さない（利用者が置いたものを消さないように）。
 */
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const OLD_SUFFIX = '.nagaya-old'

const sha256 = (file: string): string => createHash('sha256').update(readFileSync(file)).digest('hex')

/** 中身が同じか（大きさが違えば読まない） */
function sameContent(a: string, b: string): boolean {
  try {
    return statSync(a).size === statSync(b).size && sha256(a) === sha256(b)
  } catch {
    return false
  }
}

/** 古いファイルを退ける名前（前の「.nagaya-old」が消せずに残っていれば、別の名前にする） */
function oldName(target: string): string {
  const base = target + OLD_SUFFIX
  try {
    rmSync(base, { force: true })
    return base
  } catch {
    return `${target}.${Date.now()}${OLD_SUFFIX}`
  }
}

/**
 * src の files（/ 区切りの相対パス）を dest に置き換える。置き換えた数を返す。
 * 失敗したら元に戻して、例外を投げる。
 */
export function replaceFiles(src: string, dest: string, files: string[]): number {
  const done: { target: string; old: string | null }[] = []
  try {
    for (const rel of files) {
      const from = join(src, ...rel.split('/'))
      const target = join(dest, ...rel.split('/'))
      if (existsSync(target) && sameContent(from, target)) continue
      mkdirSync(dirname(target), { recursive: true })
      let old: string | null = null
      if (existsSync(target)) {
        old = oldName(target)
        try {
          renameSync(target, old)
        } catch (e) {
          throw new Error(`${rel} の名前を変えられませんでした（${(e as NodeJS.ErrnoException).code ?? (e as Error).message}）`)
        }
      }
      done.push({ target, old })
      try {
        copyFileSync(from, target)
      } catch (e) {
        throw new Error(`${rel} を置けませんでした（${(e as NodeJS.ErrnoException).code ?? (e as Error).message}）`)
      }
    }
  } catch (e) {
    // 逆の順に戻す
    for (const { target, old } of done.reverse()) {
      try {
        rmSync(target, { force: true })
        if (old) renameSync(old, target)
      } catch {
        // 戻せなかったものは、そのまま（.nagaya-old が残る）
      }
    }
    throw e
  }
  return done.length
}

/** dest の中の「.nagaya-old」を消す（まだ使われていて消せないものは残す）。消した数を返す */
export function cleanupOldFiles(dest: string): number {
  let n = 0
  const walk = (dir: string): void => {
    let names: import('node:fs').Dirent[]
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
        } catch {
          // 次の起動で消す
        }
      }
    }
  }
  walk(dest)
  return n
}

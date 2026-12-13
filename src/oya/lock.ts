/**
 * 大家デーモンを、1 つの設定の場所につき 1 つだけ動かすためのロック（oya/daemon.lock に pid を書く）。
 * 中継機が子プロセスとして動かしているときに、人が手で nagaya-oya run を打っても、二重に動かない。
 */
import { openSync, readFileSync, rmSync, writeSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { OyaError } from './template'

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    // 権限がないだけなら、動いている
    return (e as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** ロックを取る。取れたら外す関数を返す。ほかの大家デーモンが動いていれば失敗する */
export function acquireLock(root: string, pid = process.pid): () => void {
  const path = join(root, 'daemon.lock')
  for (let i = 0; i < 2; i++) {
    try {
      const fd = openSync(path, 'wx')
      writeSync(fd, `${pid}\n`)
      closeSync(fd)
      return () => {
        try {
          if (readFileSync(path, 'utf8').trim() === String(pid)) rmSync(path, { force: true })
        } catch {
          // もうない
        }
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      const other = Number(readFileSync(path, 'utf8').trim())
      if (Number.isInteger(other) && other > 0 && other !== pid && alive(other)) {
        throw new OyaError(`大家デーモンはもう動いています（pid ${other}、${path}）`)
      }
      // 終わったプロセスのロックが残っている
      rmSync(path, { force: true })
    }
  }
  throw new OyaError(`ロックを取れません: ${path}`)
}

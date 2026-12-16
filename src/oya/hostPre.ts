/**
 * 作業セッションを作る前に、ホストでコマンドを動かす（ひな形の host_pre。設計は docs/oya.md の「ホストで動かす前処理」）。
 * Outlook の COM など、コンテナの中からは使えないものを、大家デーモンが代わりに使い、結果をファイルで作業セッションに渡す。
 *   - コマンドは、ひな形に [プログラム, 引数…] で書く。シェルを通さずに、oya/host-scripts/ を作業ディレクトリにして起動する
 *   - スクリプトは oya/host-scripts/ の下に人が置く。コンテナにはマウントしないので、Claude からは読めず、書き換えられない
 *   - スクリプトに渡すのは環境変数だけにする（OYA_INPUT_DIR・OYA_REQUEST_ID・OYA_JOB・OYA_ARG_<引数の名前>）。
 *     引数はひな形の正規表現で確かめたもので、コマンドの文字列には埋め込まない
 *   - 出力は oya/log/host-pre/<依頼の id>.log に書く（ホストだけ）。返事（コンテナから見える）には、終了コードか時間切れだけを書く
 */
import { spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'

export interface HostPreRun {
  /** [プログラム, 引数…]。プログラムは PATH から探す（/ か \\ を含めば、作業ディレクトリからの相対パス） */
  command: string[]
  /** スクリプトに足す環境変数 */
  env: Record<string, string>
  cwd: string
  timeoutSec: number
  /** 標準出力と標準エラーを書くファイル */
  logPath: string
}

export type HostPreResult = { ok: true } | { ok: false; reason: string }

export type HostPreRunner = (r: HostPreRun) => Promise<HostPreResult>

/** 引数の名前から、スクリプトに渡す環境変数の名前を作る（repo → OYA_ARG_REPO） */
export function argEnvName(name: string): string {
  return `OYA_ARG_${name.toUpperCase()}`
}

/** 実際にコマンドを動かす */
export const realHostPreRunner: HostPreRunner = (r) =>
  new Promise((resolve) => {
    const [file, ...args] = r.command
    mkdirSync(dirname(r.logPath), { recursive: true })
    const fd = openSync(r.logPath, 'a')
    let done = false
    const finish = (res: HostPreResult): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      closeSync(fd)
      resolve(res)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, args, { cwd: r.cwd, env: { ...process.env, ...r.env }, stdio: ['ignore', fd, fd], windowsHide: true })
    } catch (e) {
      // Windows で .cmd・.bat を直接指定したときなどは、その場で投げる
      closeSync(fd)
      resolve({ ok: false, reason: `ホストのコマンドを起動できません（${file}）: ${(e as Error).message}` })
      return
    }
    const timer = setTimeout(() => {
      child.kill()
      finish({ ok: false, reason: `ホストのコマンドが時間切れになりました（${r.timeoutSec} 秒）` })
    }, r.timeoutSec * 1000)
    child.on('error', (e) => finish({ ok: false, reason: `ホストのコマンドを起動できません（${file}）: ${e.message}` }))
    child.on('exit', (code, signal) => {
      if (code === 0) finish({ ok: true })
      else finish({ ok: false, reason: `ホストのコマンドが失敗しました（${code !== null ? `終了コード ${code}` : `シグナル ${signal}`}）` })
    })
  })

/** ログの置き場 */
export function hostPreLogPath(logDir: string, id: string): string {
  return join(logDir, 'host-pre', `${id}.log`)
}

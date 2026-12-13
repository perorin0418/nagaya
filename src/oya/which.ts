/**
 * コマンドが PATH の通った場所にあるかを探す（大家デーモンが koya を起動する前に確かめる）。
 * 大家デーモンは中継機の子プロセスなので、PATH は中継機のもの（systemd で動かすと、端末より短いことがある）。
 */
import { execFile } from 'node:child_process'
import { statSync } from 'node:fs'
import { delimiter, join } from 'node:path'

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile()
  } catch {
    return false
  }
}

/** 見つかったパス（なければ null） */
export function findOnPath(name: string, env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean)
  const exts = platform === 'win32' ? ['', ...(env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)] : ['']
  for (const d of dirs) {
    for (const e of exts) {
      const p = join(d, name + e)
      if (isFile(p)) return p
    }
  }
  return null
}

/** セッションと同じシェル（src/main/pty.ts の defaultShell と同じ決め方） */
export function sessionShell(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  if (env.NAGAYA_SHELL) return env.NAGAYA_SHELL
  if (platform === 'win32') return 'powershell.exe'
  return env.SHELL || '/bin/bash'
}

/**
 * セッションが koya を起動するときと同じ PATH で探す。Linux・macOS は、セッションと同じくログインシェル（-l）に聞く
 * （ログインのときに読む設定で PATH を足していることがあるため）。Windows は、このプロセスの PATH を見る（セッションも同じ）
 */
export function locate(name: string, platform: NodeJS.Platform = process.platform): Promise<string | null> {
  if (platform === 'win32') return Promise.resolve(findOnPath(name))
  return new Promise((resolve) => {
    execFile(sessionShell(), ['-lc', 'command -v "$0"', name], { timeout: 15_000 }, (err, stdout) => {
      const p = stdout.trim().split('\n').pop() ?? ''
      resolve(!err && p ? p : findOnPath(name))
    })
  })
}

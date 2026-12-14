/**
 * oya/ と受付セッションの用意と、大家の合言葉（docs/oya.md）。中継機の起動（src/main/core.ts）・nagaya-oya init・nagaya-tray で共通。
 * Electron にも node-pty にも依存しない。
 */
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { readOyaConfig } from './config'
import { DESK_CLAUDE_MD } from './desk'
import { ensureDirs, oyaPaths, type OyaPaths } from './files'
import { OyaError } from './template'

/** 受付セッションの名前と印（同じものを二度作らないために使う） */
export const DESK_SESSION = { name: '大家の受付', group: '大家', labels: { owner: 'oya', role: 'desk' } }

/**
 * oya/ のディレクトリと、受付への説明を用意する（あるものは書き換えない）。
 * 説明は、Claude Code が読む CLAUDE.md と、ほかのエージェント（Codex など）が読む AGENTS.md に同じものを置く
 */
export function initOya(dataDir: string): OyaPaths {
  const p = oyaPaths(dataDir)
  ensureDirs(p)
  for (const name of ['CLAUDE.md', 'AGENTS.md']) {
    const md = join(p.desk, name)
    if (!existsSync(md)) writeFileSync(md, DESK_CLAUDE_MD)
  }
  return p
}

/** oya/ があるか */
export function oyaEnabled(dataDir: string): boolean {
  return existsSync(oyaPaths(dataDir).root)
}

/**
 * 受付セッションを作るときの引数（nagaya-cli の窓口の createSession に渡す形）。
 * 受付は koya のコンテナの中で動き、mailbox/ だけを /oya にマウントする（作業ディレクトリの desk/ は koya が自動でマウントする）。
 * プロファイル・起動するもの・判定ルールは oya/config.yaml で決める（なければ claude・claude・claude）
 */
export function deskSessionParams(p: OyaPaths): Record<string, unknown> {
  return {
    ...deskTab(p),
    name: DESK_SESSION.name,
    group: DESK_SESSION.group,
    labels: DESK_SESSION.labels,
    ifNotExists: true,
  }
}

/** 受付セッションのタブの設定（設定を変えたときに、今ある受付セッションにも当てる） */
export function deskTab(p: OyaPaths): { tab: { name: string; command: string; cwd: string; agent: string; host: string; autoReconnect: boolean; reconnectCommand: string } } {
  const { desk } = readOyaConfig(p).config
  return {
    tab: {
      name: '受付',
      command: `koya run ${desk.profile} -v '${p.mailbox}:/oya' -- ${desk.command}`,
      cwd: p.desk,
      agent: desk.agent,
      host: '',
      autoReconnect: false,
      reconnectCommand: '',
    },
  }
}

// ---- 大家の合言葉（ほかの PC と依頼をやり取りするときの暗号化の鍵のもと） ----

const MIN_PASSPHRASE = 12

function passphrasePath(p: OyaPaths): string {
  return join(p.root, 'passphrase')
}

export function hasOyaPassphrase(p: OyaPaths): boolean {
  return readOyaPassphrase(p) !== null
}

export function readOyaPassphrase(p: OyaPaths): string | null {
  try {
    const v = readFileSync(passphrasePath(p), 'utf8').replace(/\r?\n$/, '')
    return v.length >= MIN_PASSPHRASE ? v : null
  } catch {
    return null
  }
}

/** 大家の合言葉を書く（oya/passphrase。本人だけが読める。コンテナにはマウントしない場所） */
export function setOyaPassphrase(p: OyaPaths, passphrase: string): void {
  if (passphrase.length < MIN_PASSPHRASE) throw new OyaError(`大家の合言葉は ${MIN_PASSPHRASE} 文字以上にしてください`)
  if (/[\r\n]/.test(passphrase)) throw new OyaError('大家の合言葉に改行は使えません')
  ensureDirs(p)
  // 一時ファイルも本人だけが読めるように作ってから、名前を変える
  const tmp = `${passphrasePath(p)}.${process.pid}.tmp`
  writeFileSync(tmp, `${passphrase}\n`, { mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {
    // Windows では効かない（ユーザーのフォルダーの下なので、ほかのユーザーからは読めない）
  }
  renameSync(tmp, passphrasePath(p))
}

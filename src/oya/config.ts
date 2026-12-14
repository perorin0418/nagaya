/**
 * 大家の設定（oya/config.yaml。ホストだけで使い、コンテナにはマウントしない）。人が決める。
 *   desk:
 *     profile: claude      # 受付セッションの koya のプロファイル
 *     command: claude      # 受付セッションのコンテナの中で起動するもの（Claude Code 以外でもよい）
 *     agent: claude        # 状態の判定に使うルール（rules/*.json の agent）
 */
import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml, stringify as toYaml } from 'yaml'
import { writeAtomic, type OyaPaths } from './files'
import { OyaError } from './template'

export interface DeskConfig {
  profile: string
  command: string
  agent: string
}

export interface OyaConfig {
  desk: DeskConfig
}

export const DEFAULT_CONFIG: OyaConfig = { desk: { profile: 'claude', command: 'claude', agent: 'claude' } }

const WORD_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/

function configPath(p: OyaPaths): string {
  return join(p.root, 'config.yaml')
}

/** 受付セッションの設定の形を確かめる（違えば理由を投げる） */
export function checkDesk(d: DeskConfig): DeskConfig {
  const profile = d.profile.trim()
  const command = d.command.trim()
  const agent = d.agent.trim()
  if (!WORD_RE.test(profile)) throw new OyaError('受付のプロファイルは、英数字・_・.・- にしてください')
  if (!command) throw new OyaError('受付で起動するものを入れてください')
  if (command.length > 300 || /[\r\n]/.test(command)) throw new OyaError('受付で起動するものは、改行なしの 300 文字までにしてください')
  if (!WORD_RE.test(agent)) throw new OyaError('判定ルールの名前は、英数字・_・.・- にしてください')
  return { profile, command, agent }
}

/** 設定を読む。なければ既定値、読めなければ既定値と理由 */
export function readOyaConfig(p: OyaPaths): { config: OyaConfig; error: string | null } {
  let raw: unknown
  try {
    raw = parseYaml(readFileSync(configPath(p), 'utf8'))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { config: DEFAULT_CONFIG, error: null }
    return { config: DEFAULT_CONFIG, error: `oya/config.yaml が読めません: ${(e as Error).message}` }
  }
  const desk = (raw as { desk?: Record<string, unknown> } | null)?.desk ?? {}
  const s = (k: keyof DeskConfig): string => (typeof desk[k] === 'string' ? (desk[k] as string) : DEFAULT_CONFIG.desk[k])
  try {
    return { config: { desk: checkDesk({ profile: s('profile'), command: s('command'), agent: s('agent') }) }, error: null }
  } catch (e) {
    return { config: DEFAULT_CONFIG, error: `oya/config.yaml: ${(e as Error).message}` }
  }
}

export function writeDeskConfig(p: OyaPaths, d: DeskConfig): DeskConfig {
  const desk = checkDesk(d)
  mkdirSync(p.root, { recursive: true })
  writeAtomic(configPath(p), `# 大家の設定（docs/oya.md）\n${toYaml({ desk })}`)
  return desk
}

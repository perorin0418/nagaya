/**
 * 配る物の名前と、設定の場所。
 *   nagaya-tray     タスクトレイ版の中継機（Electron。Windows・macOS）
 *   nagaya-service  画面のない中継機（Linux。systemd で常駐させる）
 *   nagaya-cli      動いている中継機を、同じ PC から操作するコマンド（すべての OS）
 * Electron にも node-pty にも依存しない（nagaya-cli でも使うため）。
 */
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const TRAY_NAME = 'nagaya-tray'
export const SERVICE_NAME = 'nagaya-service'
export const CLI_NAME = 'nagaya-cli'

/** nagaya-service の設定の場所（NAGAYA_SERVICE_DIR で変えられる） */
export function serviceDataDir(): string {
  if (process.env.NAGAYA_SERVICE_DIR) return resolve(process.env.NAGAYA_SERVICE_DIR)
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), SERVICE_NAME)
}

/** nagaya-tray の設定の場所（Electron の appData の下。index.ts がここを userData にする） */
export function trayDataDir(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'win32') return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), TRAY_NAME)
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', TRAY_NAME)
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), TRAY_NAME)
}

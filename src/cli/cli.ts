#!/usr/bin/env node
/**
 * nagaya-cli: 動いている中継機（nagaya-service・nagaya-tray）を、同じ PC から操作するコマンド。
 * セッションの作成・削除、状態の待ち合わせ、入力、画面の読み出しなど（中身は ctl.ts）。
 * 中継機は動かさないので、node-pty も判定ルールも入れない。
 * つなぐ先の既定は、Linux なら nagaya-service（~/.config/nagaya-service。NAGAYA_SERVICE_DIR で変わる）、
 * Windows・macOS なら nagaya-tray（%APPDATA%\nagaya-tray など）。--dir で変えられる
 */
import { CLI_NAME } from '../main/paths'
import { CTL_COMMANDS, CTL_HELP, defaultCliDir, exitCodeOf, runCtl } from './ctl'

const VERSION = typeof __NAGAYA_VERSION__ === 'string' ? __NAGAYA_VERSION__ : '0.0.0'
declare const __NAGAYA_VERSION__: string

function help(): void {
  console.log(`${CLI_NAME} ${VERSION}（動いている nagaya の中継機を、同じ PC から操作する）

使い方: ${CLI_NAME} <コマンド>

${CTL_HELP}

つなぐ先: ${defaultCliDir()}`)
}

async function main(): Promise<void> {
  const [cmd = 'help', ...args] = process.argv.slice(2)
  if (CTL_COMMANDS.has(cmd)) {
    let code: number
    try {
      code = await runCtl(cmd, args, defaultCliDir())
    } catch (e) {
      console.error((e as Error).message)
      code = exitCodeOf(e)
    }
    // 出力を書き切ってから終わる（process.exit は、Windows のパイプへの書き残しを捨てることがある）
    process.exitCode = code
    if (cmd === 'watch') process.exit(code)
    return
  }
  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      help()
      return
    case 'version':
    case '--version':
      console.log(VERSION)
      return
    default:
      console.error(`知らないコマンドです: ${cmd}`)
      help()
      process.exitCode = 2
  }
}

void main()

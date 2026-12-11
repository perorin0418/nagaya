#!/usr/bin/env node
/**
 * nagaya-box: 宅配ボックスに送る・宅配ボックスから受け取る（koya のコンテナの中で使う。設計は docs/takuhai-box.md）。
 *   nagaya-box drop <ファイル> [--name 名前]   暗号化して上げ、引換券を出す（nagaya-drop の名前で呼んでもよい）
 *   nagaya-box pickup <引換券> [-o 置き場所]   取ってきて復号して置く（nagaya-pickup の名前で呼んでもよい）
 * 設定（koya 用のアカウントなど）は、環境変数 NAGAYA_BOX か、設定のファイル（nagaya-box setup で書く）から読む。
 * 端末は使わない（Claude Code の Bash ツールからでも動く）
 */
import { constants } from 'node:fs'
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { login, type FetchLike } from '@shared/remote/cognito'
import { AwsError, credentialsFor, CredentialKeeper, realFetch, S3Client } from '@shared/box/aws'
import { parseBoxSetup, type BoxSetup } from '@shared/box/config'
import { BoxCryptoError } from '@shared/box/crypto'
import { BoxError, peek, receive, send, type Progress } from '@shared/box/transfer'

const VERSION = typeof __NAGAYA_VERSION__ === 'string' ? __NAGAYA_VERSION__ : '0.0.0'
declare const __NAGAYA_VERSION__: string

const HELP = `nagaya-box ${VERSION}（nagaya の宅配ボックスに送る・受け取る）

使い方:
  nagaya-box drop <ファイル> [--name 名前]     暗号化して宅配ボックスに上げ、引換券を出す
  nagaya-box pickup <引換券> [-o 置き場所] [--force]
                                               引換券の荷物を取ってきて復号し、置く
                                               （既定は今のディレクトリに、送ったときの名前で。-o がディレクトリならその中に）
  nagaya-box setup <設定の 1 行>               設定をファイルに書く（環境変数 NAGAYA_BOX があれば、そちらを使う）
  nagaya-box version

nagaya-drop・nagaya-pickup の名前で呼ぶと、drop・pickup と同じ。
荷物は 1 日たつと消える。`

class UsageError extends Error {}

function configPath(): string {
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config')
  return join(base, 'nagaya-box', 'setup')
}

async function loadSetup(): Promise<BoxSetup> {
  const env = process.env.NAGAYA_BOX
  const text = env ?? (await readFile(configPath(), 'utf8').catch(() => ''))
  if (!text.trim()) {
    throw new UsageError(
      `宅配ボックスの設定がありません。環境変数 NAGAYA_BOX に設定の 1 行を入れるか、nagaya-box setup で書いてください（設定の 1 行は infra/box-setup.sh が出します）`,
    )
  }
  const s = parseBoxSetup(text)
  if (!s) throw new UsageError(`宅配ボックスの設定の形が違います（${env !== undefined ? '環境変数 NAGAYA_BOX' : configPath()}）`)
  return s
}

const cognitoFetch: FetchLike = (url, init) => fetch(url, init)

async function client(s: BoxSetup): Promise<S3Client> {
  const keeper = new CredentialKeeper(async () => {
    // 権限の期限（1 時間）のたびにログインし直す（更新のトークンは持たない）
    const t = await login({ region: s.region, clientId: s.clientId }, cognitoFetch, s.username, s.password)
    return credentialsFor({ region: s.region, identityPoolId: s.identityPoolId, userPoolId: s.userPoolId }, realFetch, t.idToken)
  })
  return new S3Client({ region: s.region, bucket: s.bucket }, keeper)
}

function human(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let v = bytes / 1024
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(1)} ${units[i]}`
}

/** 進み具合（標準エラーが端末のときだけ。Claude の Bash ツールでは出さない） */
function progress(label: string): Progress | undefined {
  if (!process.stderr.isTTY) return undefined
  let last = -1
  return (done, total) => {
    const pct = total === 0 ? 100 : Math.floor((done / total) * 100)
    if (pct === last) return
    last = pct
    process.stderr.write(`\r${label} ${pct}%（${human(done)} / ${human(total)}）`)
    if (done >= total) process.stderr.write('\n')
  }
}

function parseArgs(args: string[], withValue: string[]): { pos: string[]; opts: Map<string, string | true> } {
  const pos: string[] = []
  const opts = new Map<string, string | true>()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      pos.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('-') && a !== '-') {
      if (withValue.includes(a)) {
        const v = args[++i]
        if (v === undefined) throw new UsageError(`${a} の値がありません`)
        opts.set(a, v)
      } else opts.set(a, true)
    } else pos.push(a)
  }
  return { pos, opts }
}

async function drop(args: string[]): Promise<void> {
  const { pos, opts } = parseArgs(args, ['--name'])
  if (pos.length !== 1) throw new UsageError('送るファイルを 1 つ指定してください: nagaya-box drop <ファイル>')
  for (const k of opts.keys()) if (k !== '--name') throw new UsageError(`知らないオプションです: ${k}`)
  const path = resolve(pos[0])
  const st = await stat(path).catch(() => null)
  if (!st) throw new UsageError(`ファイルがありません: ${pos[0]}`)
  if (!st.isFile()) throw new UsageError(`ファイルではありません（ディレクトリは、tar などで 1 つにまとめてから送ってください）: ${pos[0]}`)
  const name = typeof opts.get('--name') === 'string' ? (opts.get('--name') as string) : basename(path)
  const s3 = await client(await loadSetup())
  const fh = await open(path, 'r')
  let ticket: string
  try {
    ticket = await send(
      s3,
      {
        size: st.size,
        read: async (offset, length) => {
          const buf = new Uint8Array(length)
          let got = 0
          while (got < length) {
            const { bytesRead } = await fh.read(buf, got, length - got, offset + got)
            if (bytesRead === 0) throw new BoxError('送っているあいだに、ファイルが短くなりました')
            got += bytesRead
          }
          return buf
        },
      },
      { name, from: process.env.NAGAYA_BOX_FROM || hostname() },
      progress('送っています'),
    )
  } finally {
    await fh.close()
  }
  console.log(`送りました: ${name}（${human(st.size)}）`)
  console.log(`引換券: ${ticket}`)
  console.log('この引換券を、そのまま利用者に伝えてください。ブラウザの nagaya のサイドバーの「宅配ボックス」→「受け取る」に貼ると受け取れます（1 日で消えます）。')
}

async function pickup(args: string[]): Promise<void> {
  const { pos, opts } = parseArgs(args, ['-o', '--output'])
  if (pos.length !== 1) throw new UsageError('引換券を 1 つ指定してください: nagaya-box pickup <引換券>')
  for (const k of opts.keys()) if (!['-o', '--output', '--force'].includes(k)) throw new UsageError(`知らないオプションです: ${k}`)
  const force = opts.has('--force')
  const s3 = await client(await loadSetup())
  const parcel = await peek(s3, pos[0])
  const out = (opts.get('-o') ?? opts.get('--output')) as string | undefined
  let dest = resolve(out ?? '.')
  const st = await stat(dest).catch(() => null)
  if (st?.isDirectory()) dest = join(dest, parcel.meta.name)
  if (!force && (await stat(dest).catch(() => null))) throw new UsageError(`すでにあります: ${dest}（上書きするなら --force、別の場所なら -o）`)
  await mkdir(dirname(dest), { recursive: true })
  // 途中のものは別の名前で書き、受け取り終えてから名前を変える
  const part = join(dirname(dest), `.${basename(dest)}.nagaya-box-part`)
  const fh = await open(part, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o644)
  try {
    await receive(s3, parcel, { write: async (chunk) => void (await fh.write(chunk)) }, progress('受け取っています'))
    await fh.close()
    await rename(part, dest)
  } catch (e) {
    await fh.close().catch(() => undefined)
    await rm(part, { force: true })
    throw e
  }
  const from = parcel.meta.from ? `、送り主: ${parcel.meta.from}` : ''
  console.log(`受け取りました: ${dest}（${human(parcel.meta.size)}${from}）`)
}

async function setup(args: string[]): Promise<void> {
  const line = args.join(' ').trim()
  if (!parseBoxSetup(line)) throw new UsageError('設定の 1 行の形が違います（infra/box-setup.sh が出す「nb1.」で始まる文字列）')
  const p = configPath()
  await mkdir(dirname(p), { recursive: true, mode: 0o700 })
  await writeFile(p, `${line}\n`, { mode: 0o600 })
  console.log(`書きました: ${p}`)
}

async function main(): Promise<void> {
  const self = basename(process.argv[1] ?? process.execPath).replace(/\.(c?js|exe)$/, '')
  let [cmd = 'help', ...args] = process.argv.slice(2)
  // nagaya-drop・nagaya-pickup の名前で呼ばれたら、それぞれのコマンドにする
  if (self === 'nagaya-drop' || self === 'nagaya-pickup') {
    args = process.argv.slice(2)
    cmd = self === 'nagaya-drop' ? 'drop' : 'pickup'
  }
  try {
    switch (cmd) {
      case 'drop':
        await drop(args)
        break
      case 'pickup':
        await pickup(args)
        break
      case 'setup':
        await setup(args)
        break
      case 'version':
      case '--version':
        console.log(VERSION)
        break
      case 'help':
      case '--help':
      case '-h':
        console.log(HELP)
        break
      default:
        throw new UsageError(`知らないコマンドです: ${cmd}\n\n${HELP}`)
    }
  } catch (e) {
    const err = e as Error
    if (e instanceof UsageError) {
      console.error(err.message)
      process.exitCode = 2
    } else if (e instanceof BoxError || e instanceof BoxCryptoError || e instanceof AwsError) {
      console.error(err.message)
      process.exitCode = 1
    } else {
      console.error(err.stack ?? String(err))
      process.exitCode = 1
    }
  }
}

void main()

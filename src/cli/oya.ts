#!/usr/bin/env node
/**
 * nagaya-oya: 大家デーモンと、案の承認のコマンド（設計は docs/oya.md）。
 *   nagaya-oya init                 oya/ のディレクトリと、受付の CLAUDE.md を用意する
 *   nagaya-oya run                  大家デーモンを動かす（依頼の処理・作業の見守り・定期の作業）
 *   nagaya-oya check                ひな形と定期の作業のファイルを確かめる
 *   nagaya-oya proposals|show|approve|reject   案を見る・承認する・断る（人だけが打つ）
 * 中継機には nagaya-cli と同じ窓口（control.sock か名前付きパイプ）でつなぐ。node-pty は入れない
 */
import { resolve } from 'node:path'
import { CtlClient } from './ctl-client'
import { defaultCliDir, parseArgs } from './ctl'
import { OyaDaemon } from '../oya/daemon'
import { CtlHub } from '../oya/hub'
import { ensureDirs, oyaPaths } from '../oya/files'
import { acquireLock } from '../oya/lock'
import { approveProposal, listProposals, rejectProposal, showProposal } from '../oya/proposals'
import { deskSessionParams, DESK_SESSION, initOya, setOyaPassphrase } from '../oya/setup'
import { readOyaConfig, writeDeskConfig } from '../oya/config'
import { ChatRunner, realSpawn } from '../oya/chatRunner'
import { OyaRemote } from '../oya/remote'
import { OyaStore } from '../oya/store'
import { ask } from './prompt'

const VERSION = typeof __NAGAYA_VERSION__ === 'string' ? __NAGAYA_VERSION__ : '0.0.0'
declare const __NAGAYA_VERSION__: string

const HELP = `nagaya-oya ${VERSION}（nagaya の大家: 依頼ファイルから作業セッションを作る）

使い方:
  nagaya-oya init                     oya/ と受付セッションを用意し直す（ふつうは中継機が起動のときに用意する。受付セッションを消してしまったときに使う）
  nagaya-oya passphrase               大家の合言葉を決める（ほかの PC と依頼をやり取りするとき。すべての PC で同じもの）
  nagaya-oya desk [--profile P] [--command C] [--agent A]
                                      受付セッションの koya のプロファイル・起動するもの・判定ルールを見る・変える
                                      （既定は claude・claude・claude。変えると受付セッションを作り直す）
  nagaya-oya run                      大家デーモンを動かす（ふつうは中継機が動かす。Ctrl+C で止める）
  nagaya-oya check                    ひな形（templates/）と定期の作業（jobs/）のファイルを確かめる
  nagaya-oya proposals                承認を待つ案の一覧
  nagaya-oya show <id>                案の中身（同じ名前のものがあれば、今の中身も出す）
  nagaya-oya approve <id>             案を承認する（templates/ か jobs/ に書く）
  nagaya-oya reject <id> [理由]       案を断る
  nagaya-oya version

  --dir 設定の場所: つなぐ中継機の設定の場所（既定: ${defaultCliDir()}）。大家のファイルは <設定の場所>/oya/ に置く`

class UsageError extends Error {}

/** oya/ を用意し、中継機が動いていれば受付セッションも作る */
async function init(store: OyaStore, dataDir: string): Promise<void> {
  const p = initOya(dataDir)
  console.log(`用意しました: ${p.root}`)
  try {
    const c = await CtlClient.connect(dataDir)
    try {
      const r = await c.call<{ created: boolean; session: { name: string } }>('createSession', deskSessionParams(p))
      console.log(`受付セッション「${r.session.name}」を${r.created ? '作りました' : 'もう作ってあります'}（グループ「${DESK_SESSION.group}」）`)
    } finally {
      c.close()
    }
  } catch (e) {
    console.log(`中継機につなげないので、受付セッションは作っていません（${(e as Error).message}）。中継機を起動してから、もう一度 nagaya-oya init を打ってください`)
  }
  console.log(`大家デーモンは、中継機（nagaya-service）が起動と一緒に動かします。
ほかの PC と依頼をやり取りするときは、nagaya-oya passphrase で大家の合言葉を決めてください（すべての PC で同じもの）`)
  void store
}

/** 受付セッションの設定を見る・変える。変えたら、今ある受付セッションを作り直す */
async function desk(store: OyaStore, dataDir: string, flags: Map<string, string[]>): Promise<void> {
  const now = readOyaConfig(store.paths)
  if (now.error) console.error(now.error)
  const get = (k: string): string | undefined => flags.get(k)?.at(-1)
  if (!get('profile') && !get('command') && !get('agent')) {
    const d = now.config.desk
    console.log(`受付セッション: koya のプロファイル ${d.profile}・起動するもの ${d.command}・判定ルール ${d.agent}`)
    console.log('変えるには: nagaya-oya desk [--profile プロファイル] [--command 起動するもの] [--agent 判定ルール]')
    return
  }
  const next = writeDeskConfig(store.paths, { ...now.config.desk, ...(get('profile') ? { profile: get('profile')! } : {}), ...(get('command') ? { command: get('command')! } : {}), ...(get('agent') ? { agent: get('agent')! } : {}) })
  console.log(`受付の設定を変えました: koya のプロファイル ${next.profile}・起動するもの ${next.command}・判定ルール ${next.agent}`)
  try {
    const c = await CtlClient.connect(dataDir)
    try {
      const r = await c.call<{ sessions: { id: string }[] }>('list', { labels: DESK_SESSION.labels })
      if (r.sessions.length === 0) {
        console.log('受付セッションがないので、次に作るときから使います')
        return
      }
      for (const s of r.sessions) await c.call('removeSession', { session: s.id })
      await c.call('createSession', deskSessionParams(store.paths))
      console.log('受付セッションを作り直しました')
    } finally {
      c.close()
    }
  } catch (e) {
    console.log(`中継機につなげないので、受付セッションは作り直していません（${(e as Error).message}）`)
  }
}

async function passphrase(store: OyaStore): Promise<void> {
  const a = await ask('大家の合言葉（すべての PC で同じもの。12 文字以上）', { hidden: true })
  const b = await ask('もう一度', { hidden: true })
  if (a !== b) throw new UsageError('2 つの合言葉が違います')
  setOyaPassphrase(store.paths, a)
  console.log(`大家の合言葉を書きました（${store.paths.root}）。大家デーモンは次の確認のときに読みます`)
}

function check(store: OyaStore): number {
  const t = store.templates()
  const j = store.jobs()
  for (const [name, tm] of t.items) console.log(`ひな形 ${name}: よい${tm.hostPre ? `（host_pre: ${JSON.stringify(tm.hostPre)}。作業ディレクトリは ${store.paths.hostScripts}）` : ''}`)
  for (const name of j.items.keys()) {
    const job = j.items.get(name)!
    const ok = t.items.get(job.template)
    console.log(`定期の作業 ${name}: ${ok ? (ok.schedulable ? 'よい' : `ひな形 ${job.template} が schedulable: false です`) : `ひな形 ${job.template} がありません`}`)
  }
  for (const e of [...t.errors, ...j.errors]) console.log(`読めません: ${e.name}: ${e.error}`)
  return t.errors.length + j.errors.length > 0 ? 1 : 0
}

async function runDaemon(store: OyaStore, dataDir: string): Promise<number> {
  ensureDirs(store.paths)
  const unlock = acquireLock(store.paths.root)
  let daemon: OyaDaemon | null = null
  const hub = new CtlHub(dataDir, () => daemon?.onStateChange())
  const remote = new OyaRemote(store, () => hub.oyaAws(), () => daemon!.catalog(), Date.now, (l) => {
    store.log(l)
    console.log(l)
  })
  const chat = new ChatRunner(store.paths, realSpawn, (l) => {
    store.log(l)
    console.log(l)
  })
  daemon = new OyaDaemon(store, hub, undefined, {}, remote, chat)
  let stop: (() => void) | null = null
  // つなぐのを待っているあいだに止められても、ロックを外して終わる
  const quit = (): void => {
    stop?.()
    hub.stop()
    unlock()
    process.exit(0)
  }
  process.once('SIGINT', quit)
  process.once('SIGTERM', quit)
  await hub.connect()
  stop = daemon.serve()
  console.log(`大家デーモンを動かしています（${store.paths.root}）`)
  return await new Promise<number>(() => undefined)
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2)
  if (argv.includes('--help')) argv.splice(0, argv.length, 'help')
  if (argv.includes('--version')) argv.splice(0, argv.length, 'version')
  const p = parseArgs(argv, [])
  const [cmd = 'help', ...rest] = p.pos
  const dirFlag = p.flags.get('dir')?.at(-1)
  const dataDir = dirFlag ? resolve(dirFlag) : defaultCliDir()
  const store = new OyaStore(oyaPaths(dataDir))
  switch (cmd) {
    case 'init':
      await init(store, dataDir)
      return 0
    case 'passphrase':
      await passphrase(store)
      return 0
    case 'desk':
      await desk(store, dataDir, p.flags)
      return 0
    case 'run':
      return await runDaemon(store, dataDir)
    case 'check':
      return check(store)
    case 'proposals': {
      const list = listProposals(store)
      if (list.length === 0) console.log('（承認を待つ案はありません）')
      for (const x of list) {
        const what = x.kind === 'propose-job' ? '定期の作業' : 'ひな形'
        console.log(`${x.id}  ${what} ${x.name}${x.remove ? '（消す）' : x.current ? '（書き換え）' : '（新しい）'}  ${x.reason}`)
      }
      return 0
    }
    case 'show': {
      const [id] = rest
      if (!id) throw new UsageError('使い方: nagaya-oya show <id>')
      const x = showProposal(store, id)
      console.log(`id: ${x.id}\n種類: ${x.kind === 'propose-job' ? '定期の作業' : 'ひな形'}\n名前: ${x.name}\n理由: ${x.reason}\n受け付けた日時: ${x.created}`)
      if (x.current !== null) console.log(`\n---- 今の中身 ----\n${x.current}`)
      console.log(x.remove ? '\n---- 承認すると消します ----' : `\n---- 承認すると書く中身 ----\n${x.next}`)
      return 0
    }
    case 'approve': {
      const [id] = rest
      if (!id) throw new UsageError('使い方: nagaya-oya approve <id>')
      console.log(approveProposal(store, id))
      return 0
    }
    case 'reject': {
      const [id, ...reason] = rest
      if (!id) throw new UsageError('使い方: nagaya-oya reject <id> [理由]')
      rejectProposal(store, id, reason.join(' '))
      console.log(`断りました: ${id}`)
      return 0
    }
    case 'version':
      console.log(VERSION)
      return 0
    case 'help':
    case '-h':
      console.log(HELP)
      return 0
    default:
      throw new UsageError(`知らないコマンドです: ${cmd}\n\n${HELP}`)
  }
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (e: Error) => {
    console.error(e.message)
    process.exitCode = e instanceof UsageError ? 2 : 1
  },
)

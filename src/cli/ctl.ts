/**
 * 動いている nagaya を、同じ PC から操作するコマンド（セッションの作成・削除、状態の待ち合わせ、入力、画面の読み出しなど）。
 * nagaya-cli の中身（入り口は cli.ts）。node-pty などに依存しない。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ControlEvent } from '../main/control/protocol'
import { serviceDataDir, trayDataDir } from '../main/paths'
import { CtlClient, CtlError } from './ctl-client'

/** 操作のコマンドの名前 */
export const CTL_COMMANDS = new Set(['session', 'tab', 'group', 'state', 'wait', 'send', 'key', 'screen', 'watch', 'restart', 'explain'])

/** 終了コード */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  /** 待っているあいだにプロセスが終わった */
  exited: 3,
  /** 待っているあいだにセッションが消えた */
  removed: 4,
  /** nagaya が動いていない・つなげない */
  notRunning: 5,
  /** 時間切れ（timeout コマンドと同じ） */
  timeout: 124,
} as const

// ---- 引数 ----

interface Parsed {
  pos: string[]
  flags: Map<string, string[]>
}

/** --名前 値 と --名前=値 と、値のない --名前（bool に並べたもの）を分ける */
export function parseArgs(args: string[], bool: string[]): Parsed {
  const pos: string[] = []
  const flags = new Map<string, string[]>()
  const add = (k: string, v: string): void => {
    flags.set(k, [...(flags.get(k) ?? []), v])
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      pos.push(...args.slice(i + 1))
      break
    }
    if (!a.startsWith('--') || a === '--') {
      pos.push(a)
      continue
    }
    const eq = a.indexOf('=')
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2)
    if (eq > 0) add(name, a.slice(eq + 1))
    else if (bool.includes(name)) add(name, 'true')
    else {
      if (i + 1 >= args.length) throw new CtlError(`--${name} の値がありません`, 'usage')
      add(name, args[++i])
    }
  }
  return { pos, flags }
}

const one = (p: Parsed, k: string): string | undefined => p.flags.get(k)?.at(-1)
const has = (p: Parsed, k: string): boolean => p.flags.has(k)

/** 30・30s・10m・2h・1d を秒にする */
export function parseDuration(v: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h|d)?$/.exec(v.trim())
  if (!m) throw new CtlError(`時間の書き方が違います: ${v}（例: 90・30s・10m・2h・1d）`, 'usage')
  const n = Number(m[1])
  return n * { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd']
}

/** --label k=v（いくつでも）を印にする */
export function parseLabels(p: Parsed): Record<string, string> | undefined {
  const list = p.flags.get('label')
  if (!list) return undefined
  const out: Record<string, string> = {}
  for (const l of list) {
    const i = l.indexOf('=')
    if (i <= 0) throw new CtlError(`--label は キー=値 で書きます: ${l}`, 'usage')
    out[l.slice(0, i)] = l.slice(i + 1)
  }
  return out
}

/** タブの設定の引数 */
function tabFlags(p: Parsed): Record<string, unknown> {
  return {
    name: one(p, 'tab-name') ?? '',
    host: one(p, 'host') ?? '',
    command: one(p, 'cmd') ?? '',
    cwd: one(p, 'cwd') ?? '',
    agent: one(p, 'agent') ?? 'claude',
    autoReconnect: has(p, 'auto-reconnect'),
    reconnectCommand: one(p, 'reconnect-cmd') ?? '',
  }
}

const TAB_BOOL = ['auto-reconnect']

function need(p: Parsed, n: number, usage: string): string[] {
  if (p.pos.length < n) throw new CtlError(`使い方: nagaya-cli ${usage}`, 'usage')
  return p.pos
}

function states(v: string): string[] {
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/** テキストを読む（- なら標準入力から） */
function textArg(v: string): string {
  if (v !== '-') return v
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '')
}

// ---- 表示 ----

interface TabView {
  id: string
  index: number
  name: string
  host: string
  command: string
  state: string
  conn: string
  exitCode?: number
}
interface SessionView {
  id: string
  name: string
  group: { id: string; name: string } | null
  labels: Record<string, string>
  removeOnExit: boolean
  expiresAt: string | null
  tabs: TabView[]
}

const STATE_JA: Record<string, string> = { working: '作業中', blocked: '確認待ち', idle: '入力待ち', unknown: '不明' }

function tabState(t: Pick<TabView, 'state' | 'conn' | 'exitCode'>): string {
  if (t.conn === 'exited') return `終了${t.exitCode !== undefined ? `(${t.exitCode})` : ''}`
  if (t.conn === 'reconnecting') return '再接続中'
  return t.state
}

function printSessions(sessions: SessionView[]): void {
  if (sessions.length === 0) {
    console.log('（セッションはありません）')
    return
  }
  for (const s of sessions) {
    const extra = [
      s.group ? `グループ: ${s.group.name}` : '',
      Object.keys(s.labels).length ? `印: ${Object.entries(s.labels).map(([k, v]) => `${k}=${v}`).join(',')}` : '',
      s.removeOnExit ? '終わったら消す' : '',
      s.expiresAt ? `期限: ${new Date(s.expiresAt).toLocaleString('ja-JP')}` : '',
    ].filter(Boolean)
    console.log(`${s.name}  ${s.id}${extra.length ? `  （${extra.join('・')}）` : ''}`)
    for (const t of s.tabs) {
      const label = t.name || t.host || 'ローカル'
      console.log(`  ${t.index}. ${label.padEnd(16)} ${tabState(t).padEnd(10)} ${t.id}`)
    }
  }
}

function printEvent(e: ControlEvent): void {
  const at = new Date().toISOString().replace('T', ' ').slice(0, 19)
  switch (e.type) {
    case 'state':
      console.log(`${at} 状態     ${e.tab} ${e.state}（${STATE_JA[e.state] ?? e.state}）`)
      break
    case 'conn':
      console.log(`${at} プロセス ${e.tab} ${e.conn}${e.exitCode !== undefined ? `（終了コード ${e.exitCode}）` : ''}`)
      break
    case 'session-added':
      console.log(`${at} 追加     ${e.session} ${e.name}`)
      break
    case 'session-removed':
      console.log(`${at} 削除     ${e.session} ${e.name}（${e.reason}）`)
      break
  }
}

const json = (v: unknown): void => console.log(JSON.stringify(v, null, 2))

// ---- コマンド ----

export const CTL_HELP = `セッションの操作（動いている nagaya に、同じ PC からつなぐ）:
  session ls [--label k=v]... [--json]
  session create <名前> [--group グループ] [--host ホスト] [--cmd コマンド] [--cwd 作業ディレクトリ]
                 [--agent claude] [--tab-name タブ名] [--auto-reconnect] [--reconnect-cmd コマンド]
                 [--label k=v]... [--rm] [--ttl 時間] [--if-not-exists] [--json]
                   --rm: すべてのタブのプロセスが終わったら消す / --ttl: 時間が過ぎたら消す（30s・10m・2h・1d）
                   --group は名前か id（なければ作る） / --if-not-exists: 同じ名前（と印）があれば作らずそれを返す
  session rm <セッション>... | session rm --label k=v...
  tab add <セッション> [--after タブ] [--tab-name ...ほか create と同じタブの設定] [--json]
  tab rm <タブ>
  group add <名前> [--if-not-exists] / group rename <グループ> <新しい名前> / group rm <グループ>
  state <タブ> [--json]                 状態（working・blocked・idle・unknown）と、プロセスの状態
  wait <タブ> --until 状態[,状態] [--timeout 時間] [--changed] [--json]
                                        その状態になるまで待つ（exited はプロセスが終わったこと）
                                        --changed: 今から状態が変わった後のものだけを見る
  send <タブ> <テキスト|-> [--no-enter] [--wait 状態[,状態]] [--timeout 時間] [--json]
                                        文字を送り、Enter を押す（- なら標準入力から読む）。
                                        --wait で、送った後にその状態になるまで待つ
  key <タブ> <キー>... [--wait 状態[,状態]] [--timeout 時間]
                                        キーを押す（enter・esc・tab・shift-tab・up・down・ctrl-c・1 など）
  screen <タブ> [--lines 行数] [--json]  画面の文字（--lines で、さかのぼって最後の行数）
  watch [--json]                        状態の変化・セッションの増減を流し続ける（Ctrl+C で終わる）
  restart <タブ> / explain <タブ>

  <セッション> は名前か id。<タブ> は「タブの id」「セッション」（最初のタブ）「セッション:番号（1 から）か名前」
  --dir 設定の場所: つなぐ中継機の設定の場所（既定は Linux なら nagaya-service、Windows・macOS なら nagaya-tray のもの）
  終了コード: 0 成功・1 失敗・2 使い方の誤り・3 待っているあいだにプロセスが終わった・
              4 待っているあいだにセッションが消えた・5 nagaya が動いていない・124 時間切れ`

/** 終了コードを返す（watch は Ctrl+C まで返らない） */
export async function runCtl(cmd: string, args: string[], defaultDir: string): Promise<number> {
  const p0 = parseArgs(args, ['json', 'rm', 'if-not-exists', 'changed', 'no-enter', ...TAB_BOOL])
  const dir = one(p0, 'dir') ? resolve(one(p0, 'dir')!) : defaultDir
  const asJson = has(p0, 'json')
  const client = await CtlClient.connect(dir)
  try {
    return await dispatch(client, cmd, p0, asJson)
  } finally {
    if (cmd !== 'watch') client.close()
  }
}

async function dispatch(c: CtlClient, cmd: string, p: Parsed, asJson: boolean): Promise<number> {
  const sub = p.pos[0]
  const rest: Parsed = { pos: p.pos.slice(1), flags: p.flags }
  const timeoutSec = one(p, 'timeout') !== undefined ? parseDuration(one(p, 'timeout')!) : undefined

  /** 送った後に、状態が変わってからその状態になるのを待つ */
  const waitAfter = async (tab: string, seq: number): Promise<number> => {
    const until = one(p, 'wait')
    if (!until) return EXIT.ok
    const r = await c.call<TabView & { reached: string }>('wait', { tab, states: states(until), timeoutSec, afterSeq: seq })
    if (asJson) json(r)
    else console.log(r.reached)
    return EXIT.ok
  }

  switch (cmd) {
    case 'session': {
      if (sub === 'ls' || sub === 'list' || sub === undefined) {
        const r = await c.call<{ sessions: SessionView[] }>('list', { labels: parseLabels(p) })
        if (asJson) json(r.sessions)
        else printSessions(r.sessions)
        return EXIT.ok
      }
      if (sub === 'create' || sub === 'add') {
        const [name] = need(rest, 1, 'session create <名前> [オプション]')
        const ttl = one(p, 'ttl')
        const r = await c.call<{ created: boolean; session: SessionView }>('createSession', {
          name,
          group: one(p, 'group'),
          tab: tabFlags(p),
          labels: parseLabels(p),
          removeOnExit: has(p, 'rm'),
          ttlSec: ttl !== undefined ? parseDuration(ttl) : undefined,
          ifNotExists: has(p, 'if-not-exists'),
        })
        if (asJson) json(r)
        else console.log(`${r.created ? '作りました' : 'すでにあります'}: ${r.session.name}  ${r.session.id}（タブ ${r.session.tabs[0]?.id}）`)
        return EXIT.ok
      }
      if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
        const labels = parseLabels(p)
        let removed: string[] = []
        if (rest.pos.length > 0) {
          for (const s of rest.pos) removed.push(...(await c.call<{ removed: string[] }>('removeSession', { session: s })).removed)
        } else if (labels) {
          removed = (await c.call<{ removed: string[] }>('removeSessions', { labels })).removed
        } else {
          throw new CtlError('使い方: nagaya-cli session rm <セッション>... か session rm --label k=v', 'usage')
        }
        if (asJson) json({ removed })
        else console.log(`消しました: ${removed.length} 件`)
        return EXIT.ok
      }
      throw new CtlError(`知らない操作です: session ${sub}（ls・create・rm）`, 'usage')
    }

    case 'tab': {
      if (sub === 'add' || sub === 'create') {
        const [session] = need(rest, 1, 'tab add <セッション> [オプション]')
        const t = await c.call<TabView>('addTab', { session, tab: tabFlags(p), after: one(p, 'after') })
        if (asJson) json(t)
        else console.log(`足しました: ${t.index}. ${t.id}`)
        return EXIT.ok
      }
      if (sub === 'rm' || sub === 'remove' || sub === 'close') {
        const [tab] = need(rest, 1, 'tab rm <タブ>')
        const r = await c.call('removeTab', { tab })
        if (asJson) json(r)
        else console.log('閉じました')
        return EXIT.ok
      }
      throw new CtlError(`知らない操作です: tab ${sub}（add・rm）`, 'usage')
    }

    case 'group': {
      if (sub === 'add' || sub === 'create') {
        const [name] = need(rest, 1, 'group add <名前>')
        const r = await c.call<{ created: boolean; group: { id: string; name: string } }>('createGroup', { name, ifNotExists: has(p, 'if-not-exists') })
        if (asJson) json(r)
        else console.log(`${r.created ? '作りました' : 'すでにあります'}: ${r.group.name}  ${r.group.id}`)
        return EXIT.ok
      }
      if (sub === 'rename') {
        const [group, name] = need(rest, 2, 'group rename <グループ> <新しい名前>')
        const r = await c.call('renameGroup', { group, name })
        if (asJson) json(r)
        else console.log('名前を変えました')
        return EXIT.ok
      }
      if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
        const [group] = need(rest, 1, 'group rm <グループ>')
        const r = await c.call('removeGroup', { group })
        if (asJson) json(r)
        else console.log('消しました（中のセッションは「グループなし」に移ります）')
        return EXIT.ok
      }
      throw new CtlError(`知らない操作です: group ${sub}（add・rename・rm）`, 'usage')
    }

    case 'state': {
      const [tab] = need(p, 1, 'state <タブ>')
      const r = await c.call<TabView>('state', { tab })
      if (asJson) json(r)
      else console.log(tabState(r))
      return EXIT.ok
    }

    case 'wait': {
      const [tab] = need(p, 1, 'wait <タブ> --until 状態[,状態]')
      const until = one(p, 'until')
      if (!until) throw new CtlError('使い方: nagaya-cli wait <タブ> --until idle,blocked [--timeout 10m]', 'usage')
      const afterSeq = has(p, 'changed') ? (await c.call<{ seq: number }>('state', { tab })).seq : undefined
      const r = await c.call<TabView & { reached: string }>('wait', { tab, states: states(until), timeoutSec, afterSeq })
      if (asJson) json(r)
      else console.log(r.reached)
      return EXIT.ok
    }

    case 'send': {
      const [tab, text] = need(p, 2, 'send <タブ> <テキスト|->')
      const r = await c.call<{ tab: string; seq: number }>('send', { tab, text: textArg(text), enter: !has(p, 'no-enter') })
      return await waitAfter(r.tab, r.seq)
    }

    case 'key': {
      const [tab, ...keys] = need(p, 2, 'key <タブ> <キー>...')
      const r = await c.call<{ tab: string; seq: number }>('key', { tab, keys })
      return await waitAfter(r.tab, r.seq)
    }

    case 'screen': {
      const [tab] = need(p, 1, 'screen <タブ> [--lines 行数]')
      const lines = one(p, 'lines')
      const r = await c.call<{ lines: string[] }>('screen', { tab, lines: lines !== undefined ? Number(lines) : undefined })
      if (asJson) json(r)
      else for (const l of r.lines) console.log(l)
      return EXIT.ok
    }

    case 'restart': {
      const [tab] = need(p, 1, 'restart <タブ>')
      await c.call('restart', { tab })
      if (!asJson) console.log('起動し直しました')
      return EXIT.ok
    }

    case 'explain': {
      const [tab] = need(p, 1, 'explain <タブ>')
      json(await c.call('explain', { tab }))
      return EXIT.ok
    }

    case 'watch': {
      await c.watch((e) => (asJson ? console.log(JSON.stringify(e)) : printEvent(e)))
      return await new Promise<number>((done) => {
        c.onClose(() => {
          console.error('窓口が切れました（nagaya が終わった）')
          done(EXIT.notRunning)
        })
        process.once('SIGINT', () => done(EXIT.ok))
        process.once('SIGTERM', () => done(EXIT.ok))
      })
    }
  }
  throw new CtlError(`知らないコマンドです: ${cmd}`, 'usage')
}

/** 失敗を終了コードにする */
export function exitCodeOf(e: unknown): number {
  const code = e instanceof CtlError ? e.code : ''
  switch (code) {
    case 'usage':
      return EXIT.usage
    case 'timeout':
      return EXIT.timeout
    case 'exited':
      return EXIT.exited
    case 'removed':
      return EXIT.removed
    case 'not-running':
    case 'closed':
      return EXIT.notRunning
    default:
      return EXIT.error
  }
}

/** つなぐ先の既定（Linux は nagaya-service、Windows・macOS は nagaya-tray） */
export function defaultCliDir(platform: NodeJS.Platform = process.platform): string {
  return platform === 'linux' ? serviceDataDir() : trayDataDir(platform)
}

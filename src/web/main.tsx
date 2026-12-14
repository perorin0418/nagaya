/**
 * nagaya のブラウザ版の入り口。
 * ログイン → つながっているすべての PC（中継機）とのやり取りを始める → PC 版と同じ画面（renderer の App）を出す。
 * PC の nagaya が LAN に配った画面（ローカル接続。config.json が { local: true }）なら、ログインせずに、
 * その PC の /ws に WebSocket で直接つなぐ（AWS を通さない）。
 * サイドバーのいちばん上の階層が PC になる。
 * 幅が狭い画面（スマホ）では、下にキーの列を出す。
 * 音声入力（voice.ts）と選択範囲の読み上げ（speech.ts）は、ブラウザ版だけのもの
 */
import '@xterm/xterm/css/xterm.css'
import '../renderer/src/styles.css'
import './web.css'
import { credentialsFor, CredentialKeeper, realFetch, S3Client } from '@shared/box/aws'
import { EventsClient, type ConnectionState, type WebSocketCtor } from '@shared/remote/appsync'
import { isLocalSiteConfig } from '@shared/remote/local'
import { parseSiteConfig, type SiteConfig } from '@shared/remote/site'
import { s3KeytermStore } from '@shared/voiceStore'
import { terminals } from '../renderer/src/terminals'
import '../renderer/src/termTheme' // テーマを先に当てる
import { createRemoteApi } from './api'
import { forgetLogin, resume, showLogin } from './auth'
import { showBox } from './box'
import { h } from './dom'
import { startControlLock } from './control'
import { browserKeyStore } from './keystore'
import { LocalClient, localWsUrl } from './local'
import { MultiPc } from './multi'
import { createSpeaker } from './speech'
import { showUnlock } from './unlock'
import { voiceMounter } from './voice'

const root = document.getElementById('root')!

/** AWS のサイトか、PC の nagaya が配ったローカル接続の画面か */
async function loadSite(): Promise<SiteConfig | 'local'> {
  const res = await fetch('./config.json', { cache: 'no-store' })
  if (!res.ok) throw new Error(`config.json を読めません（HTTP ${res.status}）`)
  const json = (await res.json()) as unknown
  if (isLocalSiteConfig(json)) return 'local'
  const site = parseSiteConfig(json)
  if (!site) throw new Error('config.json の形が違います')
  return site
}

function newClientId(): string {
  const a = new Uint8Array(8)
  crypto.getRandomValues(a)
  return `b-${[...a].map((b) => b.toString(16).padStart(2, '0')).join('')}`
}


async function boot(): Promise<void> {
  let site: SiteConfig | 'local'
  try {
    site = await loadSite()
  } catch (e) {
    root.replaceChildren(h('div', { class: 'fatal' }, (e as Error).message))
    return
  }
  // 通信の暗号化（WebCrypto）は、https か localhost でしか使えない
  if (!window.isSecureContext || !crypto.subtle) {
    root.replaceChildren(h('div', { class: 'fatal' }, 'https:// で開いてください（暗号化の機能は、https か localhost でしか使えません）'))
    return
  }
  const local = site === 'local'
  const keeper = site === 'local' ? null : ((await resume(site)) ?? (await showLogin(root, site)))
  const clientId = newClientId()

  // ---- 接続 ----
  const banner = h('div', { class: 'conn-banner', hidden: '' })
  document.body.append(banner)
  let multi: MultiPc | null = null
  const onState = (state: ConnectionState, detail?: string): void => {
    showBanner(state, detail)
    if (state === 'connected') multi?.onConnected()
  }
  const WS = WebSocket as unknown as WebSocketCtor
  const client =
    site === 'local' || !keeper
      ? new LocalClient({ url: localWsUrl(location), WebSocket: WS, onState })
      : new EventsClient({
          httpHost: site.httpHost,
          realtimeHost: site.realtimeHost,
          getToken: () => keeper.getToken(),
          WebSocket: WS,
          onState,
        })

  function showBanner(state: ConnectionState, detail?: string): void {
    banner.hidden = state === 'connected'
    banner.textContent = state === 'connecting' ? 'つないでいます…' : `切れています${detail ? `: ${detail}` : ''}`
    banner.className = `conn-banner ${state}`
  }

  // ---- すべての PC（中継機）とのやり取りを始めて、画面を出す ----
  multi = new MultiPc(client, clientId, browserKeyStore())
  const m = multi
  // 合言葉が要る PC が出てきたら、合言葉を聞く
  multi.on({ locked: () => showUnlock(m) })
  terminals.connect({
    setWatched: (tabs) => m.setWatched(tabs),
    input: (tab, d) => m.input(tab, d),
    requestSize: (tab, c, r) => m.requestSize(tab, c, r),
    forgetSize: (tab) => m.forgetSize(tab),
    restart: (tab) => m.restart(tab),
    explain: (tab) => m.explain(tab),
    statusOf: (tab) => m.statusOf(tab),
    clipboardWrite: (text) => void navigator.clipboard?.writeText(text).catch(() => undefined),
    clipboardRead: async () => (await navigator.clipboard?.readText().catch(() => '')) ?? '',
  })
  const s3 = boxS3(site, keeper)
  const openBox = s3 ? (ticket?: string) => showBox(s3(), ticket) : undefined
  // 端末の引換券をクリックしたら、宅配ボックスの窓を開いて受け取る
  terminals.setTicketHandler(openBox ?? null)
  // 端末で選んだ文字を、PC で解説文にして読み上げる
  const speaker = createSpeaker(m)
  terminals.setSpeakHandler((tab, text) => speaker.speak(tab, text))
  window.nagaya = createRemoteApi({
    multi,
    logout: () => {
      if (!local) forgetLogin()
      // 暗号化の鍵も消す（次は合言葉も入れ直し）
      void m.forgetKeys().finally(() => location.reload())
    },
    unlock: () => showUnlock(m),
    local,
    // サイドバーのボタンからは、引換券なしで開く（undefined のままなら、ボタンを出さない）
    openBox: openBox && (() => openBox()),
    mountVoice: voiceMounter(s3 ? s3KeytermStore(s3) : undefined),
    speaker,
  })
  // ブラウザのタブが隠れている（後ろのタブ・最小化）あいだは、画面と出力を止める
  const syncVisibility = (): void => m.setPaused(document.visibilityState === 'hidden')
  document.addEventListener('visibilitychange', syncVisibility)
  syncVisibility()
  // ほかの場所で操作しているあいだは、ウィンドウ全体をロックする
  startControlLock({ multi: m, onAcquired: () => terminals.refitAll() })
  multi.start()
  client.start()
  root.replaceChildren()
  const [{ createRoot }, { App }] = await Promise.all([import('react-dom/client'), import('../renderer/src/App')])
  // StrictMode は使わない（端末を二重に作らないため）
  createRoot(root).render(<App />)
  addKeyBar()
}

/**
 * 宅配ボックスのバケットを読み書きする S3Client を作る関数（初めて使うときに作る）。
 * サイトに宅配ボックスがないとき・ローカル接続のときは undefined
 */
function boxS3(site: SiteConfig | 'local', keeper: Awaited<ReturnType<typeof resume>>): (() => S3Client) | undefined {
  if (site === 'local' || !site.box || !keeper) return undefined
  const box = site.box
  let s3: S3Client | null = null
  return () =>
    (s3 ??= new S3Client(
      { region: site.region, bucket: box.bucket },
      new CredentialKeeper(async () =>
        credentialsFor({ region: site.region, identityPoolId: box.identityPoolId, userPoolId: site.userPoolId }, realFetch, await keeper.getToken()),
      ),
    ))
}

/** スマホ用のキーの列（ソフトウェアキーボードにないキー） */
function addKeyBar(): void {
  const bar = h('div', { class: 'key-bar' })
  const keys: [string, () => string][] = [
    ['Esc', () => '\x1b'],
    ['Tab', () => '\t'],
    ['⇧Tab', () => '\x1b[Z'],
    ['↑', () => terminals.cursorKey('up')],
    ['↓', () => terminals.cursorKey('down')],
    ['←', () => terminals.cursorKey('left')],
    ['→', () => terminals.cursorKey('right')],
    ['1', () => '1'],
    ['2', () => '2'],
    ['3', () => '3'],
    ['Enter', () => '\r'],
    ['^C', () => '\x03'],
  ]
  for (const [label, seq] of keys) {
    const b = h('button', { class: 'key', tabindex: '-1' }, label)
    // フォーカスを端末から奪わない（ソフトウェアキーボードを閉じない）
    b.addEventListener('mousedown', (e) => e.preventDefault())
    b.addEventListener('click', () => terminals.inputToFocused(seq()))
    bar.append(b)
  }
  document.body.append(bar)
  document.body.classList.add('has-key-bar')
}

void boot()

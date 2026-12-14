/**
 * リモートの設定・ログイン・接続をまとめる（Electron の main で使う）。
 * 設定は userData/remote.json。更新のトークンは OS の仕組み（Windows は DPAPI）で暗号化して置く。
 * ローカル接続（LAN から AWS を通さずにつなぐ口。../local/）も受け持つ。ログインしていなくても、合言葉があれば開ける。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { CredentialKeeper, credentialsFor, realFetch, type AwsCredentials } from '@shared/box/aws'
import { EventsClient, type ConnectionState, type WebSocketCtor } from '@shared/remote/appsync'
import { login, NewPasswordRequired, TokenKeeper, type FetchLike } from '@shared/remote/cognito'
import { deriveKey, makeCheck, newSalt, securePubSub, type Envelope } from '@shared/remote/e2e'
import { isValidPort, LOCAL_DEFAULT_PORT } from '@shared/remote/local'
import { isPcChannel, isValidSegment } from '@shared/remote/protocol'
import { parseSiteConfig, siteConfigUrl, type SiteConfig } from '@shared/remote/site'
import type { LocalStatus, RemoteLoginInput, RemoteStatus } from '@shared/types'
import type { EventMessage } from '@shared/remote/protocol'
import { LocalAccess, localUrls } from '../local/access'
import type { WebFiles } from '../local/server'
import { RemoteRelay, type RelayHost } from './relay'
import { logger } from '../log'

const log = logger('remote')

/** 秘密の文字列を暗号化する仕組み（Electron の safeStorage） */
export interface SecretBox {
  available(): boolean
  encrypt(s: string): string
  decrypt(s: string): string
}

interface RemoteFile {
  enabled: boolean
  siteUrl: string
  pcId: string
  pcName: string
  username: string
  /** 暗号化した更新のトークン（base64） */
  refreshToken: string
  site: SiteConfig | null
  /** 暗号化（OS の仕組み）した、通信の暗号化の合言葉 */
  passphrase: string
  /** 合言葉から鍵を作るときのソルト（base64url。合言葉を変えるたびに作り直す） */
  salt: string
  /** ローカル接続（LAN から AWS を通さずにつなぐ口）を開くか */
  localEnabled: boolean
  /** ローカル接続で待ち受けるポート */
  localPort: number
}

/** 合言葉の最低の長さ（短いと、AWS の側で暗号文を集められたときに総当たりで破られやすい） */
export const MIN_PASSPHRASE_LENGTH = 12

export function checkPassphrase(p: string): void {
  if (p.length < MIN_PASSPHRASE_LENGTH) throw new Error(`合言葉は ${MIN_PASSPHRASE_LENGTH} 文字以上にしてください（単語を 4〜5 個つなげるなど）`)
}

export interface RemoteServiceDeps {
  file: string
  version: string
  fetch: FetchLike
  secrets: SecretBox
  /** 接続の状態などが変わったとき */
  onStatus: (s: RemoteStatus) => void
  /** この PC の端末とセッション */
  host: RelayHost
  /** 見られているタブが変わった */
  onWatching?: (tabs: string[]) => void
  WebSocket?: WebSocketCtor
  /** ローカル接続で配る画面（dist-web）。なければローカル接続は開けない */
  webFiles?: () => WebFiles | null
  log?: (msg: string) => void
}

function newPcId(): string {
  return `pc-${randomBytes(6).toString('hex')}`
}

export class RemoteService {
  private data: RemoteFile
  private client: EventsClient | null = null
  /** つないでいるあいだの ID トークン（大家に渡す AWS の権限をもらうのにも使う） */
  private tokens: TokenKeeper | null = null
  private awsKeeper: CredentialKeeper | null = null
  private relay: RemoteRelay | null = null
  private connection: ConnectionState = 'closed'
  private detail = ''
  private local: LocalAccess | null = null
  private localDetail = ''
  private localToken = 0
  /** 前のローカル接続を閉じ終わるのを待つもの（同じポートで開き直すときに、先に放してもらう） */
  private localStopped: Promise<void> = Promise.resolve()
  /** 動かし始めたか（init の後）。設定を変えるだけのコマンドでは、ローカル接続を開かない */
  private running = false

  constructor(private readonly deps: RemoteServiceDeps) {
    this.data = this.load()
  }

  private load(): RemoteFile {
    const empty: RemoteFile = {
      enabled: false,
      siteUrl: '',
      pcId: newPcId(),
      pcName: hostname(),
      username: '',
      refreshToken: '',
      site: null,
      passphrase: '',
      salt: '',
      localEnabled: false,
      localPort: LOCAL_DEFAULT_PORT,
    }
    if (!existsSync(this.deps.file)) return empty
    try {
      const raw = JSON.parse(readFileSync(this.deps.file, 'utf8')) as Partial<RemoteFile>
      return {
        enabled: raw.enabled === true,
        siteUrl: typeof raw.siteUrl === 'string' ? raw.siteUrl : '',
        pcId: typeof raw.pcId === 'string' && isValidSegment(raw.pcId) ? raw.pcId : empty.pcId,
        pcName: typeof raw.pcName === 'string' && raw.pcName ? raw.pcName : empty.pcName,
        username: typeof raw.username === 'string' ? raw.username : '',
        refreshToken: typeof raw.refreshToken === 'string' ? raw.refreshToken : '',
        site: raw.site ? parseSiteConfig(raw.site) : null,
        passphrase: typeof raw.passphrase === 'string' ? raw.passphrase : '',
        salt: typeof raw.salt === 'string' ? raw.salt : '',
        localEnabled: raw.localEnabled === true,
        localPort: isValidPort(raw.localPort) ? raw.localPort : LOCAL_DEFAULT_PORT,
      }
    } catch {
      return empty
    }
  }

  private save(): void {
    mkdirSync(dirname(this.deps.file), { recursive: true })
    const tmp = `${this.deps.file}.tmp`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, this.deps.file)
  }

  status(): RemoteStatus {
    return {
      enabled: this.data.enabled,
      siteUrl: this.data.siteUrl,
      pcName: this.data.pcName,
      username: this.data.username,
      loggedIn: this.data.refreshToken !== '' && this.data.site !== null,
      connection: this.connection,
      detail: this.detail,
      watching: new Set([...(this.relay?.watchedTabs ?? []), ...(this.local?.watchedTabs ?? [])]).size,
      hasPassphrase: this.data.passphrase !== '' && this.data.salt !== '',
      local: this.localStatus(),
    }
  }

  private localStatus(): LocalStatus {
    const l = this.local
    const running = l?.running ?? false
    return {
      enabled: this.data.localEnabled,
      port: this.data.localPort,
      running,
      urls: running ? localUrls(l!.port) : [],
      fingerprint: running ? l!.fingerprint : '',
      clients: l?.clients ?? 0,
      detail: this.localDetail,
    }
  }

  private emit(): void {
    this.deps.onStatus(this.status())
  }

  /** 起動したとき。有効でログイン済みならつなぐ */
  init(): void {
    this.running = true
    if (this.data.enabled && this.status().loggedIn) this.start()
    if (this.data.localEnabled) void this.startLocal()
  }

  /**
   * サイトの設定を読み、ログインしてつなぐ。
   * 新しいパスワードが要るユーザーは、先にブラウザでログインしてもらう
   */
  async login(input: RemoteLoginInput): Promise<RemoteStatus> {
    const siteUrl = input.siteUrl.trim().replace(/\/+$/, '')
    const pcName = input.pcName.trim() || hostname()
    if (!/^https:\/\//i.test(siteUrl)) throw new Error('サイトの URL は https:// で始めてください')
    if (!input.username.trim() || !input.password) throw new Error('ユーザー名とパスワードを入れてください')
    const passphrase = input.passphrase ?? ''
    if (passphrase) checkPassphrase(passphrase)
    else if (!this.status().hasPassphrase) throw new Error('通信の暗号化の合言葉を決めてください')
    let site: SiteConfig
    try {
      const res = await this.deps.fetch(siteConfigUrl(siteUrl), { method: 'GET', headers: {}, body: '' })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const parsed = parseSiteConfig(await res.json())
      if (!parsed) throw new Error('形が違います')
      site = parsed
    } catch (e) {
      throw new Error(`サイトの設定（config.json）を読めません: ${(e as Error).message}`)
    }
    let tokens
    try {
      tokens = await login(site, this.deps.fetch, input.username.trim(), input.password)
    } catch (e) {
      if (e instanceof NewPasswordRequired) {
        throw new Error('最初のパスワードの変更が済んでいません。先にブラウザでサイトを開いてログインし、新しいパスワードを決めてください')
      }
      throw e
    }
    if (!tokens.refreshToken) throw new Error('更新のトークンが返ってきませんでした')
    this.stop()
    this.data = {
      ...this.data,
      enabled: true,
      siteUrl,
      pcName,
      username: input.username.trim(),
      refreshToken: this.seal(tokens.refreshToken),
      site,
      ...(passphrase ? { passphrase: this.seal(passphrase), salt: newSalt() } : {}),
    }
    this.save()
    log.info(`ログインしました（サイト ${siteUrl}、ユーザー ${this.data.username}、PC の名前 ${pcName}）`)
    this.start(tokens)
    // 名前・合言葉が変わったかもしれないので、ローカル接続も開き直す
    if (this.running && this.data.localEnabled) {
      this.stopLocal()
      await this.startLocal()
    }
    return this.status()
  }

  /** 合言葉を変える（ソルトも作り直す。つなぎ直す） */
  setPassphrase(passphrase: string): RemoteStatus {
    checkPassphrase(passphrase)
    this.stop()
    this.data = { ...this.data, passphrase: this.seal(passphrase), salt: newSalt() }
    this.keyCache = null
    this.save()
    log.info('通信の暗号化の合言葉を変えました')
    if (this.data.enabled && this.status().loggedIn) this.start()
    if (this.running && this.data.localEnabled) {
      this.stopLocal()
      void this.startLocal()
    }
    this.emit()
    return this.status()
  }

  /** ローカル接続の設定だけを変える（開き直さない。nagaya-service のコマンドから） */
  configureLocal(opts: { enabled: boolean; port?: number }): void {
    if (opts.port !== undefined && !isValidPort(opts.port)) throw new Error('ポートは 1024〜65535 の数にしてください')
    if (opts.enabled && !this.status().hasPassphrase) throw new Error('先に、通信の暗号化の合言葉を決めてください')
    this.data.localEnabled = opts.enabled
    if (opts.port !== undefined) this.data.localPort = opts.port
    this.save()
    log.info(`ローカル接続の設定: ${opts.enabled ? `開く（ポート ${this.data.localPort}）` : '閉じる'}`)
  }

  /**
   * ローカル接続を開く・閉じる、ポートを変える。開くときは、開けたか（開けなければ理由）が分かってから返す。
   * 開けなくても設定は残す（次の起動でも開こうとする）
   */
  async setLocal(opts: { enabled: boolean; port?: number }): Promise<RemoteStatus> {
    this.configureLocal(opts)
    this.stopLocal()
    if (opts.enabled && this.running) await this.startLocal()
    this.emit()
    const st = this.status()
    if (opts.enabled && this.running && !st.local.running && st.local.detail) throw new Error(st.local.detail)
    return st
  }

  /** ログアウトする（つなぐのをやめ、トークンを消す） */
  logout(): RemoteStatus {
    this.stop()
    this.data = { ...this.data, enabled: false, refreshToken: '' }
    this.save()
    log.info('ログアウトしました')
    this.detail = ''
    this.emit()
    return this.status()
  }

  /** つなぐ・つなぐのをやめる（ログインはそのまま） */
  setEnabled(enabled: boolean): RemoteStatus {
    this.data.enabled = enabled
    this.save()
    log.info(enabled ? 'ブラウザからの接続を受け付けます' : 'ブラウザからの接続を受け付けません')
    if (enabled && this.status().loggedIn) this.start()
    else this.stop()
    this.emit()
    return this.status()
  }

  private seal(token: string): string {
    const { secrets } = this.deps
    return secrets.available() ? `enc:${secrets.encrypt(token)}` : `plain:${token}`
  }

  private unseal(stored: string): string {
    if (stored.startsWith('enc:')) return this.deps.secrets.decrypt(stored.slice(4))
    if (stored.startsWith('plain:')) return stored.slice(6)
    return ''
  }

  /** 合言葉から作った鍵と、確かめの値（同じソルトなら作り直さない。作るのに 0.5 秒ほどかかる） */
  private keyCache: { salt: string; key: CryptoKey; check: Envelope } | null = null
  private startToken = 0

  private async keyMaterial(): Promise<{ key: CryptoKey; check: Envelope }> {
    const salt = this.data.salt
    if (this.keyCache?.salt === salt) return this.keyCache
    const key = await deriveKey(this.unseal(this.data.passphrase), salt)
    const check = await makeCheck(key, this.data.pcId)
    this.keyCache = { salt, key, check }
    return this.keyCache
  }

  /** ローカル接続を開く（先に、合言葉から鍵を作る）。開けなければ理由を localDetail に入れる */
  private async startLocal(): Promise<void> {
    if (this.local) return
    const token = ++this.localToken
    if (!this.status().hasPassphrase) {
      this.localDetail = '通信の暗号化の合言葉を決めてください'
      this.emit()
      return
    }
    const files = this.deps.webFiles?.() ?? null
    if (!files) {
      this.localDetail = 'ブラウザ用の画面（dist-web）が見つかりません'
      this.emit()
      return
    }
    try {
      const { key, check } = await this.keyMaterial()
      await this.localStopped
      if (token !== this.localToken) return
      const local = new LocalAccess({
        dataDir: dirname(this.deps.file),
        port: this.data.localPort,
        files,
        pcId: this.data.pcId,
        pcName: this.data.pcName,
        version: this.deps.version,
        host: this.deps.host,
        key,
        salt: this.data.salt,
        check,
        log: (m) => (this.deps.log ?? log.info)(`[local] ${m}`),
        onChange: () => {
          if (this.local === local) this.emit()
        },
      })
      await local.start()
      if (token !== this.localToken) {
        this.localStopped = local.stop()
        return
      }
      this.local = local
      this.localDetail = ''
    } catch (e) {
      if (token !== this.localToken) return
      log.warn(`ローカル接続を開けません（ポート ${this.data.localPort}）`, e)
      const err = e as NodeJS.ErrnoException
      this.localDetail =
        err.code === 'EADDRINUSE'
          ? `ポート ${this.data.localPort} はほかのプログラムが使っています`
          : err.code === 'EACCES'
            ? `ポート ${this.data.localPort} で待ち受ける権限がありません`
            : `ローカル接続を開けません: ${err.message}`
    }
    this.emit()
  }

  /** ローカル接続を閉じる */
  private stopLocal(): void {
    this.localToken++
    this.localDetail = ''
    const l = this.local
    this.local = null
    if (l) this.localStopped = l.stop()
  }

  /** 終わる（AppSync Events との接続も、ローカル接続も閉じる） */
  shutdown(): void {
    this.running = false
    this.stop()
    this.stopLocal()
  }

  /** つなぐ（先に、合言葉から鍵を作る） */
  private start(tokens?: { idToken: string; expiresAt: number; refreshToken?: string }): void {
    if (this.client) return
    if (!this.status().hasPassphrase) {
      this.detail = '通信の暗号化の合言葉を決めてください'
      this.emit()
      return
    }
    const token = ++this.startToken
    this.connection = 'connecting'
    this.emit()
    this.keyMaterial()
      .then(({ key, check }) => {
        if (token === this.startToken && !this.client) this.connect(key, check, tokens)
      })
      .catch((e: Error) => {
        if (token !== this.startToken) return
        this.connection = 'closed'
        this.detail = `暗号化の鍵を作れません: ${e.message}`
        this.emit()
      })
  }

  private connect(key: CryptoKey, check: Envelope, tokens?: { idToken: string; expiresAt: number; refreshToken?: string }): void {
    const site = this.data.site
    if (!site) return
    let refreshToken: string
    try {
      refreshToken = tokens?.refreshToken ?? this.unseal(this.data.refreshToken)
    } catch {
      refreshToken = ''
    }
    if (!refreshToken) {
      this.detail = 'ログインし直してください'
      this.emit()
      return
    }
    const keeper = new TokenKeeper(
      site,
      this.deps.fetch,
      tokens ?? { idToken: '', expiresAt: 0, refreshToken },
      (rt) => {
        this.data.refreshToken = this.seal(rt)
        this.save()
      },
    )
    this.tokens = keeper
    this.awsKeeper = null
    const WS = this.deps.WebSocket ?? (globalThis.WebSocket as unknown as WebSocketCtor)
    const client = new EventsClient({
      httpHost: site.httpHost,
      realtimeHost: site.realtimeHost,
      getToken: () => keeper.getToken(),
      WebSocket: WS,
      onState: (state, detail) => {
        if (this.client !== client) return
        this.connection = state
        this.detail = detail ?? (state === 'connected' ? '' : this.detail)
        if (state === 'connected') this.relay?.connected()
        this.emit()
      },
    })
    this.client = client
    // PC ごとのチャンネル（up・down）は暗号化して流す。開けないもの（合言葉が違う・改ざん）は捨てる
    const secure = securePubSub(client, key, {
      secure: isPcChannel,
      onReject: (ch, reason) => console.warn(`[remote] 捨てました（${ch}）: ${reason}`),
    })
    this.relay = new RemoteRelay({
      pcId: this.data.pcId,
      pcName: this.data.pcName,
      version: this.deps.version,
      client: secure,
      host: this.deps.host,
      lobbyExtra: { salt: this.data.salt, check },
      onWatching: (tabs) => {
        this.deps.onWatching?.(tabs)
        this.emit()
      },
      log: (m) => (this.deps.log ?? log.info)(`[relay] ${m}`),
    })
    this.relay.start()
    client.start()
  }

  /** つなぐのをやめる */
  stop(): void {
    this.startToken++
    const relay = this.relay
    const client = this.client
    this.relay = null
    this.client = null
    this.tokens = null
    this.awsKeeper = null
    this.connection = 'closed'
    if (relay) {
      // 「いなくなった」を送ってから切る（送れなくても待たない）
      void relay.stop().finally(() => client?.close())
    } else {
      client?.close()
    }
    this.emit()
  }

  /**
   * 宅配ボックスのバケットを読み書きする一時的な AWS の権限（人のロール）。大家デーモンが、ほかの PC と
   * 依頼をやり取りするのに使う（docs/oya.md）。リモート接続につないでいて、サイトに宅配ボックスがあるときだけ
   */
  async awsSession(): Promise<{ region: string; bucket: string; pcId: string; pcName: string } & AwsCredentials> {
    const site = this.data.site
    if (!site?.box) throw new Error('サイトに宅配ボックスがありません（infra/deploy.sh で配置し直してください）')
    const tokens = this.tokens
    if (!tokens) throw new Error('リモート接続につないでいません')
    const box = site.box
    this.awsKeeper ??= new CredentialKeeper(async () =>
      credentialsFor({ region: site.region, identityPoolId: box.identityPoolId, userPoolId: site.userPoolId }, realFetch, await tokens.getToken()),
    )
    const c = await this.awsKeeper.get()
    return { region: site.region, bucket: box.bucket, pcId: this.data.pcId, pcName: this.data.pcName, ...c }
  }

  // ---- この PC の nagaya から ----

  /** つないでいるか（AppSync Events か、ローカル接続のどちらか） */
  get active(): boolean {
    return this.relay !== null || this.local !== null
  }

  layoutChanged(): void {
    this.relay?.layoutChanged()
    this.local?.layoutChanged()
  }

  tabChanged(tabId: string): void {
    this.relay?.tabChanged(tabId)
    this.local?.tabChanged(tabId)
  }

  event(name: EventMessage['name'], d: unknown): void {
    this.relay?.event(name, d)
    this.local?.event(name, d)
  }

  output(tabId: string, data: string): void {
    this.relay?.output(tabId, data)
    this.local?.output(tabId, data)
  }

  resized(tabId: string, cols: number, rows: number): void {
    this.relay?.resized(tabId, cols, rows)
    this.local?.resized(tabId, cols, rows)
  }
}

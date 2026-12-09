/**
 * リモートの設定・ログイン・接続をまとめる（Electron の main で使う）。
 * 設定は userData/remote.json。更新のトークンは OS の仕組み（Windows は DPAPI）で暗号化して置く。
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { EventsClient, type ConnectionState, type WebSocketCtor } from '@shared/remote/appsync'
import { login, NewPasswordRequired, TokenKeeper, type FetchLike } from '@shared/remote/cognito'
import { deriveKey, makeCheck, newSalt, securePubSub, type Envelope } from '@shared/remote/e2e'
import { isPcChannel, isValidSegment } from '@shared/remote/protocol'
import { parseSiteConfig, siteConfigUrl, type SiteConfig } from '@shared/remote/site'
import type { RemoteLoginInput, RemoteStatus } from '@shared/types'
import type { EventMessage } from '@shared/remote/protocol'
import { RemoteRelay, type RelayHost } from './relay'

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
}

function newPcId(): string {
  return `pc-${randomBytes(6).toString('hex')}`
}

export class RemoteService {
  private data: RemoteFile
  private client: EventsClient | null = null
  private relay: RemoteRelay | null = null
  private connection: ConnectionState = 'closed'
  private detail = ''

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
      watching: this.relay?.watchedTabs.length ?? 0,
      hasPassphrase: this.data.passphrase !== '' && this.data.salt !== '',
    }
  }

  private emit(): void {
    this.deps.onStatus(this.status())
  }

  /** 起動したとき。有効でログイン済みならつなぐ */
  init(): void {
    if (this.data.enabled && this.status().loggedIn) this.start()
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
    this.start(tokens)
    return this.status()
  }

  /** 合言葉を変える（ソルトも作り直す。つなぎ直す） */
  setPassphrase(passphrase: string): RemoteStatus {
    checkPassphrase(passphrase)
    this.stop()
    this.data = { ...this.data, passphrase: this.seal(passphrase), salt: newSalt() }
    this.keyCache = null
    this.save()
    if (this.data.enabled && this.status().loggedIn) this.start()
    this.emit()
    return this.status()
  }

  /** ログアウトする（つなぐのをやめ、トークンを消す） */
  logout(): RemoteStatus {
    this.stop()
    this.data = { ...this.data, enabled: false, refreshToken: '' }
    this.save()
    this.detail = ''
    this.emit()
    return this.status()
  }

  /** つなぐ・つなぐのをやめる（ログインはそのまま） */
  setEnabled(enabled: boolean): RemoteStatus {
    this.data.enabled = enabled
    this.save()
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
      log: (m) => console.warn(`[remote] ${m}`),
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
    this.connection = 'closed'
    if (relay) {
      // 「いなくなった」を送ってから切る（送れなくても待たない）
      void relay.stop().finally(() => client?.close())
    } else {
      client?.close()
    }
    this.emit()
  }

  // ---- この PC の nagaya から ----

  /** つないでいるか（ログインしてつなぐ設定になっている） */
  get active(): boolean {
    return this.relay !== null
  }

  layoutChanged(): void {
    this.relay?.layoutChanged()
  }

  tabChanged(tabId: string): void {
    this.relay?.tabChanged(tabId)
  }

  event(name: EventMessage['name'], d: unknown): void {
    this.relay?.event(name, d)
  }

  output(tabId: string, data: string): void {
    this.relay?.output(tabId, data)
  }

  resized(tabId: string, cols: number, rows: number): void {
    this.relay?.resized(tabId, cols, rows)
  }
}

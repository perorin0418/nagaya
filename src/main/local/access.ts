/**
 * ローカル接続をまとめる: 証明書を用意し、https の待ち受け（LocalServer）とチャンネルの受け渡し（LocalHub）を開き、
 * その上で中継機（RemoteRelay）を動かす。AppSync Events の中継機とは別に動き、どちらか片方だけでも使える。
 * 中身の暗号化（合言葉から作った鍵）は AppSync Events のときと同じ。
 */
import { isIP } from 'node:net'
import { securePubSub, type Envelope } from '@shared/remote/e2e'
import { isPcChannel, type EventMessage } from '@shared/remote/protocol'
import { RemoteRelay, type RelayHost } from '../remote/relay'
import { currentNames, fingerprint, loadOrCreateCert } from './cert'
import { LocalHub } from './hub'
import { LocalServer, type WebFiles } from './server'

export interface LocalAccessOptions {
  dataDir: string
  port: number
  files: WebFiles
  pcId: string
  pcName: string
  version: string
  host: RelayHost
  key: CryptoKey
  salt: string
  check: Envelope
  log?: (msg: string) => void
  /** つながっているブラウザの数・見られているタブが変わった */
  onChange?: () => void
}

/** ブラウザで開く URL（LAN の IPv4 と、最後に localhost。IPv6 は長くて打ちにくいので出さない） */
export function localUrls(port: number, ips: string[] = currentNames().ips): string[] {
  const v4 = ips.filter((ip) => isIP(ip) === 4 && !ip.startsWith('127.'))
  return [...v4.map((ip) => `https://${ip}:${port}/`), `https://localhost:${port}/`]
}

export class LocalAccess {
  private hub: LocalHub | null = null
  private server: LocalServer | null = null
  private relay: RemoteRelay | null = null
  private certFingerprint = ''

  constructor(private readonly o: LocalAccessOptions) {}

  /** 開く（ポートが使われているなどで開けなければ、失敗する） */
  async start(): Promise<void> {
    const o = this.o
    const tls = loadOrCreateCert(o.dataDir)
    if (tls.created) o.log?.('ローカル接続の証明書を作りました（ブラウザでは、警告の承認がもう一度要ります）')
    this.certFingerprint = fingerprint(tls.cert)
    const hub = new LocalHub({ pcId: o.pcId, onClients: () => o.onChange?.() })
    const server = new LocalServer({ port: o.port, tls, files: o.files, hub, log: o.log })
    await server.start()
    hub.start()
    const secure = securePubSub(hub, o.key, {
      secure: isPcChannel,
      onReject: (ch, reason) => o.log?.(`[local] 捨てました（${ch}）: ${reason}`),
    })
    const relay = new RemoteRelay({
      pcId: o.pcId,
      pcName: o.pcName,
      version: o.version,
      client: secure,
      host: o.host,
      lobbyExtra: { salt: o.salt, check: o.check },
      onWatching: () => o.onChange?.(),
      log: (m) => o.log?.(`[local] ${m}`),
      // 料金も 1 接続あたりの上限もないので、まとめる時間を短く、送る数を多くする
      outbox: { batchMs: 5, maxPerSecond: 1000 },
    })
    relay.start()
    relay.connected()
    this.hub = hub
    this.server = server
    this.relay = relay
  }

  /** 閉じる（「いなくなった」を送ってから閉じ、ポートを放すまで待つ） */
  async stop(): Promise<void> {
    const { relay, hub, server } = this
    this.relay = null
    this.hub = null
    this.server = null
    await relay?.stop().catch(() => undefined)
    hub?.stop()
    await server?.stop()
  }

  get running(): boolean {
    return this.relay !== null
  }

  get port(): number {
    return this.server?.port ?? this.o.port
  }

  get clients(): number {
    return this.hub?.clientCount ?? 0
  }

  get fingerprint(): string {
    return this.certFingerprint
  }

  get watchedTabs(): string[] {
    return this.relay?.watchedTabs ?? []
  }

  // ---- この PC の nagaya から ----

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

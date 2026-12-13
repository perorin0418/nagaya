/**
 * 大家デーモンから中継機への頼みごとを、nagaya-cli と同じ窓口（control.sock か名前付きパイプ）で送る。
 * 窓口が切れたら（中継機を起動し直したときなど）つなぎ直す。
 */
import { CtlClient } from '../cli/ctl-client'
import { CredentialKeeper, S3Client } from '@shared/box/aws'
import type { AwsSession } from '../main/control/api'
import type { OyaAws } from './remote'
import type { HubSession, OyaHub } from './daemon'

/** 中継機の窓口につなぎ、切れたらつなぎ直す */
export class CtlHub implements OyaHub {
  private client: CtlClient | null = null
  private stopped = false

  constructor(
    private readonly dir: string,
    private readonly onEvent: () => void,
    private readonly retryMs = 5000,
    private readonly say: (line: string) => void = (l) => console.error(l),
  ) {}

  async connect(): Promise<void> {
    while (!this.stopped) {
      try {
        const c = await CtlClient.connect(this.dir)
        c.onClose(() => {
          this.client = null
          if (!this.stopped) {
            this.say('中継機の窓口が切れました。つなぎ直します')
            void this.connect()
          }
        })
        await c.watch((e) => {
          if (e.type === 'state' || e.type === 'conn' || e.type === 'session-removed') this.onEvent()
        })
        this.client = c
        this.say(`中継機につなぎました（${c.version}）`)
        return
      } catch (e) {
        this.say(`中継機につなげません: ${(e as Error).message}（${this.retryMs / 1000} 秒後にやり直します）`)
        await new Promise((r) => setTimeout(r, this.retryMs))
      }
    }
  }

  stop(): void {
    this.stopped = true
    this.client?.close()
  }

  private c(): CtlClient {
    if (!this.client) throw new Error('中継機につながっていません')
    return this.client
  }

  async list(labels: Record<string, string>): Promise<HubSession[]> {
    return (await this.c().call<{ sessions: HubSession[] }>('list', { labels })).sessions
  }

  async createSession(p: Parameters<OyaHub['createSession']>[0]): Promise<HubSession> {
    const r = await this.c().call<{ session: HubSession }>('createSession', {
      name: p.name,
      group: p.group,
      tab: { ...p.tab, host: '', autoReconnect: false, reconnectCommand: '' },
      labels: p.labels,
      ttlSec: p.ttlSec,
    })
    return r.session
  }

  async addTab(session: string, tab: Parameters<OyaHub['addTab']>[1]): Promise<{ id: string }> {
    return await this.c().call<{ id: string }>('addTab', { session, tab: { ...tab, host: '', autoReconnect: false, reconnectCommand: '' } })
  }

  async removeTab(tab: string): Promise<void> {
    await this.c().call('removeTab', { tab })
  }

  async removeSession(session: string): Promise<void> {
    await this.c().call('removeSession', { session })
  }

  async wait(tab: string, states: string[], timeoutSec: number): Promise<void> {
    await this.c().call('wait', { tab, states, timeoutSec })
  }

  async send(tab: string, text: string): Promise<void> {
    await this.c().call('send', { tab, text, enter: true })
  }

  async notify(title: string, body: string, session?: string): Promise<void> {
    await this.c().call('notify', { title, body, session })
  }

  async aws(): Promise<AwsSession> {
    return await this.c().call<AwsSession>('aws')
  }

  private s3: { bucket: string; region: string; client: S3Client } | null = null

  /** ほかの PC とのやり取りに使う S3（権限は中継機からもらい、期限が近づいたらもらい直す） */
  async oyaAws(): Promise<OyaAws> {
    const s = await this.aws()
    if (this.s3?.bucket !== s.bucket || this.s3.region !== s.region) {
      const keeper = new CredentialKeeper(async () => {
        const n = await this.aws()
        return { accessKeyId: n.accessKeyId, secretAccessKey: n.secretAccessKey, sessionToken: n.sessionToken, expiresAt: n.expiresAt }
      })
      this.s3 = { bucket: s.bucket, region: s.region, client: new S3Client({ region: s.region, bucket: s.bucket }, keeper) }
    }
    return { pcId: s.pcId, pcName: s.pcName, bucket: s.bucket, s3: this.s3.client }
  }
}

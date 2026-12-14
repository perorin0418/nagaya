/**
 * ほかの PC の大家との、依頼と案のやり取り（AWS の S3 経由。設計は docs/oya.md の「ほかの PC への依頼と案」）。
 *
 * - 置き場: 宅配ボックスのバケットの oya/ の下
 *     oya/<PC の ID>/in/<id>          送り元が置く、暗号化した依頼・案
 *     oya/<PC の ID>/in/<id>.result   宛先が置く、暗号化した返事と結果
 *     oya/<PC の ID>/catalog          その PC が置く、暗号化したひな形と定期の作業の一覧
 * - 暗号化: すべての PC に同じ「大家の合言葉」から、PBKDF2 で AES-256-GCM の鍵を作る（src/shared/remote/e2e.ts と同じ）。
 *   送り元・宛先・id・送った日時を付き添いのデータ（AAD）に入れ、別の PC 宛てへの置き直しを検出する
 * - 照合と承認は、受け取った PC がする。受け取った依頼は、自分の mailbox/requests/ に置いて、自分の依頼と同じように処理する
 * - AWS の権限は、中継機（リモート接続にログインしている）から一時的なものをもらう（受付のコンテナには渡さない）
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deriveKey, isEnvelope, open, seal, toB64, type Envelope } from '@shared/remote/e2e'
import { isValidSegment } from '@shared/remote/protocol'
import { listNames, readJson, writeJson } from './files'
import { validId, type OyaRequest } from './request'
import { readOyaPassphrase } from './setup'
import type { OyaStore, Result } from './store'
import { OyaError } from './template'

/** S3 のうち、使う操作（テストでは差し替える） */
export interface OyaS3 {
  put(key: string, body: Uint8Array): Promise<void>
  get(key: string): Promise<Uint8Array>
  delete(key: string): Promise<void>
  list(prefix: string): Promise<{ key: string; size: number; lastModified: number }[]>
}

export interface OyaAws {
  pcId: string
  pcName: string
  bucket: string
  s3: OyaS3
}

/** S3 に残す期限（これより古い依頼は受け取らず、返事が来なければ expired にする） */
export const REMOTE_TTL_MS = 7 * 24 * 3600_000
/** 1 つの返事に入れる結果のファイルの大きさの上限（超えたら入れず、宅配ボックスで渡すよう書く） */
export const MAX_REPORT_BYTES = 10 * 1024 * 1024
/** ひな形の一覧を置き直す間隔 */
const CATALOG_EVERY_MS = 10 * 60_000

const enc = new TextEncoder()
const dec = new TextDecoder()

/** 返事の状態のうち、もう変わらないもの */
const FINAL = new Set(['done', 'failed', 'rejected', 'declined', 'approved', 'expired'])

interface Wire {
  v: 1
  kind: 'req' | 'res' | 'catalog'
  from: string
  fromName: string
  to: string
  id: string
  sentAt: number
  env: Envelope
}

const aadOf = (w: Pick<Wire, 'kind' | 'from' | 'to' | 'id' | 'sentAt'>): string => `oya1|${w.kind}|${w.from}|${w.to}|${w.id}|${w.sentAt}`

export interface PcCatalog {
  id: string
  name: string
  updated: string
  templates: unknown[]
  jobs: unknown[]
}

/** 送った依頼の控え（oya/remote/out/<id>.json） */
interface OutRecord {
  id: string
  pcId: string
  pcName: string
  sentAt: number
  done?: boolean
}

/** 受け取った依頼の控え（oya/remote/in/<自分の PC での id>.json） */
interface InRecord {
  localId: string
  id: string
  from: string
  fromName: string
  /** 最後に送り返した返事（中身が変わったときだけ送る） */
  lastSent?: string
  done?: boolean
}

export class OyaRemote {
  private key: { for: string; key: CryptoKey } | null = null
  private catalogs = new Map<string, PcCatalog & { lastModified: number }>()
  private lastCatalogAt = 0
  private lastCatalogBody = ''
  private lastError = ''

  constructor(
    private readonly store: OyaStore,
    /** AWS の権限と置き場（もらえなければ失敗する） */
    private readonly aws: () => Promise<OyaAws>,
    /** 自分のひな形と定期の作業の一覧（status.json と同じもの） */
    private readonly myCatalog: () => { templates: unknown[]; jobs: unknown[] },
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => undefined,
  ) {}

  private get root(): string {
    return join(this.store.paths.root, 'remote')
  }

  private dir(kind: 'in' | 'out'): string {
    const d = join(this.root, kind)
    mkdirSync(d, { recursive: true })
    return d
  }

  /** 大家の合言葉を決めてあるか（なければ、ほかの PC とはやり取りしない） */
  enabled(): boolean {
    return readOyaPassphrase(this.store.paths) !== null
  }

  /** ほかの PC の一覧（status.json の pcs） */
  pcs(): PcCatalog[] {
    return [...this.catalogs.values()].map(({ lastModified: _, ...c }) => c)
  }

  private async keyFor(bucket: string): Promise<CryptoKey> {
    const pass = readOyaPassphrase(this.store.paths)
    if (!pass) throw new OyaError('大家の合言葉を決めていません（nagaya-oya passphrase か、nagaya-tray の設定の窓で決める）')
    // ソルトはバケットごと（同じ配置の PC どうしで同じ鍵になる）
    const salt = toB64(enc.encode(`nagaya-oya:${bucket}`))
    const tag = `${salt}|${pass}`
    if (this.key?.for !== tag) this.key = { for: tag, key: await deriveKey(pass, salt) }
    return this.key.key
  }

  private async wrap(a: OyaAws, kind: Wire['kind'], to: string, id: string, payload: unknown): Promise<Uint8Array> {
    const head = { kind, from: a.pcId, to, id, sentAt: this.now() }
    const w: Wire = { v: 1, ...head, fromName: a.pcName, env: await seal(await this.keyFor(a.bucket), aadOf(head), payload) }
    return enc.encode(JSON.stringify(w))
  }

  /** 開く。宛先・種類が違う、開けない（合言葉が違う・改ざん）、古すぎるものは null */
  private async unwrap(a: OyaAws, bytes: Uint8Array, kind: Wire['kind'], to: string | null): Promise<{ w: Wire; payload: unknown } | null> {
    let w: Wire
    try {
      w = JSON.parse(dec.decode(bytes)) as Wire
    } catch {
      return null
    }
    if (w?.v !== 1 || w.kind !== kind || !isEnvelope(w.env) || typeof w.from !== 'string' || typeof w.id !== 'string' || typeof w.sentAt !== 'number') return null
    if (!isValidSegment(w.from) || (to !== null && w.to !== to)) return null
    if (kind !== 'catalog' && (this.now() - w.sentAt > REMOTE_TTL_MS || w.sentAt - this.now() > 10 * 60_000)) return null
    const payload = await open(await this.keyFor(a.bucket), aadOf(w), w.env)
    return payload === null ? null : { w, payload }
  }

  // ---- 送る ----

  /**
   * to の付いた依頼を送る（raw は依頼ファイルの中身）。to が自分の PC なら 'local' を返す（自分で処理する）。
   * 宛先の PC は、ひな形の一覧（catalog）を置いている PC の名前か ID から探す
   */
  async send(req: OyaRequest, raw: Record<string, unknown>): Promise<'local' | { pcName: string }> {
    const a = await this.aws()
    const to = req.to!
    if (to === a.pcName || to === a.pcId) return 'local'
    const pc = [...this.catalogs.values()].find((c) => c.name === to || c.id === to)
    if (!pc) throw new OyaError(`宛先の PC が見つかりません: ${to}（ひな形の一覧を置いている PC だけに送れます）`)
    // 送るのは依頼ファイルの中身そのもの（宛先の PC が、自分の依頼と同じように読み直して確かめる）
    await a.s3.put(`oya/${pc.id}/in/${req.id}`, await this.wrap(a, 'req', pc.id, req.id, raw))
    const rec: OutRecord = { id: req.id, pcId: pc.id, pcName: pc.name, sentAt: this.now() }
    writeJson(join(this.dir('out'), `${req.id}.json`), rec)
    this.log(`ほかの PC に送った: ${req.id} → ${pc.name}`)
    return { pcName: pc.name }
  }

  // ---- 決まった間隔で ----

  /** ひな形の一覧を置き、ほかの PC の一覧を読み、届いた依頼と返事を取り、自分の返事を送る */
  async sync(): Promise<void> {
    if (!this.enabled()) return
    let a: OyaAws
    try {
      a = await this.aws()
      await this.keyFor(a.bucket)
    } catch (e) {
      const m = (e as Error).message
      if (m !== this.lastError) this.log(`ほかの PC とやり取りできません: ${m}`)
      this.lastError = m
      return
    }
    this.lastError = ''
    await this.publishCatalog(a)
    const objects = await a.s3.list('oya/')
    await this.readCatalogs(a, objects)
    for (const o of objects) {
      const m = /^oya\/([^/]+)\/in\/([^/]+?)(\.result)?$/.exec(o.key)
      if (!m || m[1] !== a.pcId) continue
      try {
        if (m[3]) await this.receiveResult(a, o.key, m[2])
        else await this.receiveRequest(a, o.key)
      } catch (e) {
        this.log(`受け取れなかった: ${o.key}: ${(e as Error).message}`)
      }
    }
    await this.sendResults(a)
    this.expire()
  }

  private async publishCatalog(a: OyaAws): Promise<void> {
    const c = this.myCatalog()
    const body = JSON.stringify(c)
    if (body === this.lastCatalogBody && this.now() - this.lastCatalogAt < CATALOG_EVERY_MS) return
    const payload: PcCatalog = { id: a.pcId, name: a.pcName, updated: new Date(this.now()).toISOString(), ...c }
    await a.s3.put(`oya/${a.pcId}/catalog`, await this.wrap(a, 'catalog', a.pcId, 'catalog', payload))
    this.lastCatalogBody = body
    this.lastCatalogAt = this.now()
  }

  private async readCatalogs(a: OyaAws, objects: { key: string; lastModified: number }[]): Promise<void> {
    const seen = new Set<string>()
    for (const o of objects) {
      const m = /^oya\/([^/]+)\/catalog$/.exec(o.key)
      if (!m || m[1] === a.pcId) continue
      seen.add(m[1])
      if (this.catalogs.get(m[1])?.lastModified === o.lastModified) continue
      const r = await this.unwrap(a, await a.s3.get(o.key), 'catalog', null).catch(() => null)
      const c = r?.payload as PcCatalog | undefined
      if (!r || !c || r.w.from !== m[1] || c.id !== m[1]) {
        this.log(`ほかの PC のひな形の一覧を開けません（大家の合言葉が違うか、壊れている）: ${m[1]}`)
        continue
      }
      this.catalogs.set(m[1], { id: c.id, name: String(c.name), updated: String(c.updated), templates: Array.isArray(c.templates) ? c.templates : [], jobs: Array.isArray(c.jobs) ? c.jobs : [], lastModified: o.lastModified })
    }
    for (const id of [...this.catalogs.keys()]) if (!seen.has(id)) this.catalogs.delete(id)
  }

  /** 届いた依頼を、自分の mailbox/requests/ に置く（自分の依頼と同じように確かめて処理する） */
  private async receiveRequest(a: OyaAws, key: string): Promise<void> {
    const r = await this.unwrap(a, await a.s3.get(key), 'req', a.pcId)
    await a.s3.delete(key)
    if (!r) {
      this.log(`捨てた（開けない・宛先が違う・古い）: ${key}`)
      return
    }
    const req = r.payload as Record<string, unknown>
    if (req.id !== r.w.id) {
      this.log(`捨てた（id が合わない）: ${key}`)
      return
    }
    const localId = `x-${r.w.from.slice(0, 12)}-${r.w.id}`.slice(0, 64)
    if (!validId(localId)) {
      this.log(`捨てた（id の形が違う）: ${key}`)
      return
    }
    const recPath = join(this.dir('in'), `${localId}.json`)
    if (readJson<InRecord>(recPath)) {
      this.log(`捨てた（同じ依頼を受け取ったことがある）: ${key}`)
      return
    }
    const rec: InRecord = { localId, id: r.w.id, from: r.w.from, fromName: String(r.w.fromName ?? r.w.from) }
    writeJson(recPath, rec)
    // 宛先（to）を外し、id を自分の PC で重ならないものにして置く。確かめるのは、自分の依頼と同じ処理
    // スレッド（送り元の PC のチャット）は、この PC には関係がないので外す
    const { to: _to, thread: _thread, ...rest } = req
    writeJson(join(this.store.paths.requests, `${localId}.json`), { ...rest, id: localId })
    this.log(`ほかの PC から受け取った: ${rec.fromName} の ${rec.id}（この PC では ${localId}）`)
  }

  /** 自分が送った依頼の返事を、自分の mailbox/results/ と reports/ に書く */
  private async receiveResult(a: OyaAws, key: string, id: string): Promise<void> {
    const outPath = join(this.dir('out'), `${id}.json`)
    const out = readJson<OutRecord>(outPath)
    const bytes = await a.s3.get(key)
    await a.s3.delete(key)
    if (!out) return
    const r = await this.unwrap(a, bytes, 'res', a.pcId)
    if (!r || r.w.from !== out.pcId || r.w.id !== id) {
      this.log(`捨てた（開けない・送り元が違う）: ${key}`)
      return
    }
    const p = r.payload as { result?: Result; reports?: Record<string, string> }
    if (!p.result || typeof p.result.status !== 'string') return
    const { id: _id, updated: _u, ...rest } = p.result
    this.store.writeResult(id, p.result.status, { ...rest, pc: out.pcName })
    if (p.reports && typeof p.reports === 'object') {
      const dir = join(this.store.paths.reports, id)
      mkdirSync(dir, { recursive: true })
      for (const [name, b64] of Object.entries(p.reports)) {
        // ファイルの名前は 1 階層だけ（../ などで外に書かない）
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(name) || typeof b64 !== 'string') continue
        writeFileSync(join(dir, name), Buffer.from(b64, 'base64'))
      }
    }
    if (FINAL.has(p.result.status)) writeJson(outPath, { ...out, done: true })
    this.log(`ほかの PC から返事が来た: ${id}（${out.pcName}: ${p.result.status}）`)
  }

  /** 受け取った依頼の返事が変わっていたら、送り元に送る */
  private async sendResults(a: OyaAws): Promise<void> {
    for (const localId of listNames(this.dir('in'), '.json')) {
      const recPath = join(this.dir('in'), `${localId}.json`)
      const rec = readJson<InRecord>(recPath)
      if (!rec || rec.done) continue
      const result = this.store.readResult(localId)
      const sig = JSON.stringify(result)
      if (!result || sig === rec.lastSent) continue
      const final = FINAL.has(result.status)
      const payload = { result: { ...result, id: rec.id }, ...(final ? { reports: this.reportFiles(localId) } : {}) }
      await a.s3.put(`oya/${rec.from}/in/${rec.id}.result`, await this.wrap(a, 'res', rec.from, rec.id, payload))
      writeJson(recPath, { ...rec, lastSent: sig, done: final })
      this.log(`返事を送った: ${rec.fromName} の ${rec.id}（${result.status}）`)
    }
  }

  /** 結果のファイル（1 階層だけ。合わせて上限まで） */
  private reportFiles(localId: string): Record<string, string> {
    const dir = join(this.store.paths.reports, localId)
    const out: Record<string, string> = {}
    let total = 0
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return out
    }
    for (const name of names.sort()) {
      const path = join(dir, name)
      try {
        if (!statSync(path).isFile()) continue
        const buf = readFileSync(path)
        if (total + buf.length > MAX_REPORT_BYTES) {
          out['_too_large.txt'] = Buffer.from(`結果のファイルが ${MAX_REPORT_BYTES / 1024 / 1024} MB を超えたので、${name} から後は入れていません。大きなファイルは nagaya-box drop で渡してください。\n`).toString('base64')
          break
        }
        total += buf.length
        out[name] = buf.toString('base64')
      } catch {
        // 読めないものは飛ばさずに止めない
      }
    }
    return out
  }

  /** 期限までに返事が来なかった依頼を expired にする */
  private expire(): void {
    for (const id of listNames(this.dir('out'), '.json')) {
      const path = join(this.dir('out'), `${id}.json`)
      const out = readJson<OutRecord>(path)
      if (!out || out.done || this.now() - out.sentAt < REMOTE_TTL_MS) continue
      const r = this.store.readResult(id)
      if (r?.status === 'sent') {
        this.store.writeResult(id, 'expired', { pc: out.pcName, reason: '宛先の PC が期限までに受け取りませんでした' })
        this.log(`期限切れ: ${id}（${out.pcName}）`)
      }
      writeJson(path, { ...out, done: true })
    }
  }
}

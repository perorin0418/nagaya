/**
 * 宅配ボックスが使う AWS の API（koya の nagaya-box とブラウザの両方で使う）。SDK は使わず、fetch と WebCrypto で直接呼ぶ。
 * - Cognito の ID プール（GetId・GetCredentialsForIdentity）: ユーザープールの ID トークンから、一時的な AWS の権限をもらう
 * - 署名（AWS Signature Version 4）
 * - S3（置く・取る・分割アップロード・一覧・消す）
 */

// ---- fetch ----

export interface HttpResponse {
  ok: boolean
  status: number
  headers: { get(name: string): string | null }
  text(): Promise<string>
  arrayBuffer(): Promise<ArrayBuffer>
}

export type HttpFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: Uint8Array | string },
) => Promise<HttpResponse>

/** 実際の fetch（ブラウザ・Node 共通） */
export const realFetch: HttpFetch = (url, init) =>
  fetch(url, { method: init.method, headers: init.headers, body: init.body as BodyInit | undefined }) as Promise<HttpResponse>

// ---- 一時的な AWS の権限 ----

export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken: string
  /** 期限（ミリ秒の時刻） */
  expiresAt: number
}

export interface IdentityConfig {
  region: string
  identityPoolId: string
  /** ID トークンを出したユーザープールの ID */
  userPoolId: string
}

export class AwsError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
  }
}

async function identityCall(cfg: IdentityConfig, fetchFn: HttpFetch, target: string, body: unknown): Promise<Record<string, unknown>> {
  const res = await fetchFn(`https://cognito-identity.${cfg.region}.amazonaws.com/`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-amz-json-1.1', 'X-Amz-Target': `AWSCognitoIdentityService.${target}` },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = (JSON.parse(text) ?? {}) as Record<string, unknown>
  } catch {
    // 下でエラーにする
  }
  if (!res.ok) {
    const code = String(json.__type ?? `HTTP ${res.status}`).replace(/^.*#/, '')
    throw new AwsError(res.status, code, `AWS の権限をもらえません（${code}${json.message ? `: ${String(json.message)}` : ''}）`)
  }
  return json
}

/** ID トークンから、一時的な AWS の権限をもらう */
export async function credentialsFor(cfg: IdentityConfig, fetchFn: HttpFetch, idToken: string): Promise<AwsCredentials> {
  const logins = { [`cognito-idp.${cfg.region}.amazonaws.com/${cfg.userPoolId}`]: idToken }
  const id = await identityCall(cfg, fetchFn, 'GetId', { IdentityPoolId: cfg.identityPoolId, Logins: logins })
  if (typeof id.IdentityId !== 'string') throw new AwsError(0, 'NoIdentity', 'AWS の権限をもらえません（IdentityId がない）')
  const res = await identityCall(cfg, fetchFn, 'GetCredentialsForIdentity', { IdentityId: id.IdentityId, Logins: logins })
  const c = (res.Credentials ?? {}) as Record<string, unknown>
  if (typeof c.AccessKeyId !== 'string' || typeof c.SecretKey !== 'string' || typeof c.SessionToken !== 'string') {
    throw new AwsError(0, 'NoCredentials', 'AWS の権限をもらえません（Credentials がない）')
  }
  // Expiration は秒の時刻（数）で返る
  const exp = typeof c.Expiration === 'number' ? c.Expiration * 1000 : Date.now() + 3600_000
  return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretKey, sessionToken: c.SessionToken, expiresAt: exp }
}

/** 期限の、どれだけ前にもらい直すか */
const RENEW_MARGIN_MS = 5 * 60_000

/** 一時的な権限を持ち、期限が近づいたらもらい直す */
export class CredentialKeeper {
  private creds: AwsCredentials | null = null
  private pending: Promise<AwsCredentials> | null = null

  constructor(
    private readonly fetchNew: () => Promise<AwsCredentials>,
    private readonly now: () => number = Date.now,
  ) {}

  async get(): Promise<AwsCredentials> {
    if (this.creds && this.creds.expiresAt - RENEW_MARGIN_MS > this.now()) return this.creds
    this.pending ??= this.fetchNew()
      .then((c) => (this.creds = c))
      .finally(() => (this.pending = null))
    return this.pending
  }
}

// ---- 署名（SigV4） ----

const enc = new TextEncoder()

function hex(buf: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function sha256Hex(data: Uint8Array | string): Promise<string> {
  return hex(await crypto.subtle.digest('SHA-256', (typeof data === 'string' ? enc.encode(data) : data) as BufferSource))
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data) as BufferSource))
}

/** RFC 3986 の予約されていない文字以外をすべて % にする（SigV4 の決まり） */
export function uriEncode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
}

/** YYYYMMDDTHHMMSSZ */
function amzDate(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
}

export interface SignInput {
  method: string
  /** https://<host><path>?<query>（パスとクエリは、すでに uriEncode したもの） */
  url: string
  headers: Record<string, string>
  region: string
  service: string
  creds: Pick<AwsCredentials, 'accessKeyId' | 'secretAccessKey'> & { sessionToken?: string }
  /** 中身のハッシュ（16 進）か 'UNSIGNED-PAYLOAD' */
  payloadHash: string
  now?: number
}

/**
 * リクエストに署名し、付けるヘッダー（Authorization・x-amz-date・x-amz-content-sha256・x-amz-security-token と、渡したもの）を返す。
 * host は署名に含めるが、返すヘッダーには入れない（fetch が付ける）
 */
export async function sign(input: SignInput): Promise<Record<string, string>> {
  const u = new URL(input.url)
  const date = amzDate(input.now ?? Date.now())
  const headers: Record<string, string> = { ...input.headers, 'x-amz-date': date, 'x-amz-content-sha256': input.payloadHash }
  if (input.creds.sessionToken) headers['x-amz-security-token'] = input.creds.sessionToken
  const all: Record<string, string> = { host: u.host }
  for (const [k, v] of Object.entries(headers)) all[k.toLowerCase()] = v.trim().replace(/\s+/g, ' ')
  const names = Object.keys(all).sort()
  const canonicalHeaders = names.map((n) => `${n}:${all[n]}\n`).join('')
  const signedHeaders = names.join(';')
  // クエリ: 名前で並べる（値のない「?uploads」は「uploads=」）
  const query = u.search
    .slice(1)
    .split('&')
    .filter(Boolean)
    .map((p) => {
      const i = p.indexOf('=')
      return i < 0 ? [p, ''] : [p.slice(0, i), p.slice(i + 1)]
    })
    .sort(([a, av], [b, bv]) => (a < b ? -1 : a > b ? 1 : av < bv ? -1 : av > bv ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
  const canonical = [input.method, u.pathname, query, canonicalHeaders, signedHeaders, input.payloadHash].join('\n')
  const scope = `${date.slice(0, 8)}/${input.region}/${input.service}/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', date, scope, await sha256Hex(canonical)].join('\n')
  let key = await hmac(enc.encode(`AWS4${input.creds.secretAccessKey}`), date.slice(0, 8))
  key = await hmac(key, input.region)
  key = await hmac(key, input.service)
  key = await hmac(key, 'aws4_request')
  const signature = hex(await hmac(key, toSign))
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${input.creds.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return headers
}

// ---- S3 ----

export interface S3Object {
  key: string
  size: number
  /** 最後に書いた時刻（ミリ秒） */
  lastModified: number
}

function xmlValue(xml: string, tag: string): string | null {
  const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)
  return m ? unescapeXml(m[1]) : null
}

function unescapeXml(s: string): string {
  return s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]!)
}

function escapeXml(s: string): string {
  return s.replace(/[<>"'&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '&': '&amp;' })[c]!)
}

export interface S3Config {
  region: string
  bucket: string
}

/** S3 のバケットの 1 つを読み書きする（権限は CredentialKeeper から） */
export class S3Client {
  constructor(
    private readonly cfg: S3Config,
    private readonly creds: CredentialKeeper,
    private readonly fetchFn: HttpFetch = realFetch,
  ) {}

  private url(key: string, query = ''): string {
    const path = key.split('/').map(uriEncode).join('/')
    return `https://${this.cfg.bucket}.s3.${this.cfg.region}.amazonaws.com/${path}${query ? `?${query}` : ''}`
  }

  private async send(method: string, url: string, headers: Record<string, string> = {}, body?: Uint8Array | string): Promise<HttpResponse> {
    const c = await this.creds.get()
    // 中身のハッシュは計算しない（https なので、改ざんは TLS で防ぐ。中身はもともと AES-GCM で検査する）
    const signed = await sign({ method, url, headers, region: this.cfg.region, service: 's3', creds: c, payloadHash: 'UNSIGNED-PAYLOAD' })
    const res = await this.fetchFn(url, { method, headers: signed, body })
    if (!res.ok) await this.fail(res)
    return res
  }

  private async fail(res: HttpResponse, body?: string): Promise<never> {
    const xml = body ?? (await res.text().catch(() => ''))
    const code = xmlValue(xml, 'Code') ?? `HTTP ${res.status}`
    throw new AwsError(res.status, code, `S3: ${code}${xmlValue(xml, 'Message') ? `（${xmlValue(xml, 'Message')}）` : ''}`)
  }

  /**
   * 置く。ifNoneMatch なら、同じ名前のものがあれば失敗する（412）。
   * cacheControl は、取るときに返してもらう Cache-Control（書き換えるものは 'no-cache' にして、ブラウザに古いものを使わせない）
   */
  async put(key: string, body: Uint8Array, opts: { ifNoneMatch?: boolean; contentType?: string; cacheControl?: string } = {}): Promise<void> {
    const headers: Record<string, string> = { 'content-type': opts.contentType ?? 'application/octet-stream' }
    if (opts.ifNoneMatch) headers['if-none-match'] = '*'
    if (opts.cacheControl) headers['cache-control'] = opts.cacheControl
    await this.send('PUT', this.url(key), headers, body)
  }

  /** 取る（range: [先頭, 長さ]） */
  async get(key: string, range?: { offset: number; length: number }): Promise<Uint8Array> {
    const headers: Record<string, string> = {}
    if (range) headers.range = `bytes=${range.offset}-${range.offset + range.length - 1}`
    const res = await this.send('GET', this.url(key), headers)
    return new Uint8Array(await res.arrayBuffer())
  }

  async delete(key: string): Promise<void> {
    await this.send('DELETE', this.url(key))
  }

  async createMultipart(key: string): Promise<string> {
    const res = await this.send('POST', this.url(key, 'uploads'), { 'content-type': 'application/octet-stream' })
    const id = xmlValue(await res.text(), 'UploadId')
    if (!id) throw new AwsError(res.status, 'NoUploadId', 'S3: 分割アップロードを始められません')
    return id
  }

  /** 部分を 1 つ上げ、ETag を返す */
  async uploadPart(key: string, uploadId: string, partNumber: number, body: Uint8Array): Promise<string> {
    const res = await this.send('PUT', this.url(key, `partNumber=${partNumber}&uploadId=${uriEncode(uploadId)}`), {}, body)
    const etag = res.headers.get('etag')
    if (!etag) throw new AwsError(res.status, 'NoETag', 'S3: 部分の ETag が返りません（バケットの CORS で ETag を見せる設定が要る）')
    return etag
  }

  async completeMultipart(key: string, uploadId: string, etags: string[], opts: { ifNoneMatch?: boolean } = {}): Promise<void> {
    const parts = etags.map((e, i) => `<Part><PartNumber>${i + 1}</PartNumber><ETag>${escapeXml(e)}</ETag></Part>`).join('')
    const headers: Record<string, string> = { 'content-type': 'application/xml' }
    if (opts.ifNoneMatch) headers['if-none-match'] = '*'
    const res = await this.send('POST', this.url(key, `uploadId=${uriEncode(uploadId)}`), headers, `<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`)
    // 200 でも、中身がエラーのことがある
    const text = await res.text()
    if (/<Error>/.test(text)) await this.fail(res, text)
  }

  async abortMultipart(key: string, uploadId: string): Promise<void> {
    await this.send('DELETE', this.url(key, `uploadId=${uriEncode(uploadId)}`))
  }

  /** prefix で始まるものをすべて並べる */
  async list(prefix: string): Promise<S3Object[]> {
    const out: S3Object[] = []
    let token: string | null = null
    do {
      const q = [`list-type=2`, `prefix=${uriEncode(prefix)}`, ...(token ? [`continuation-token=${uriEncode(token)}`] : [])].join('&')
      const res = await this.send('GET', `https://${this.cfg.bucket}.s3.${this.cfg.region}.amazonaws.com/?${q}`)
      const xml = await res.text()
      for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
        const key = xmlValue(m[1], 'Key')
        if (!key) continue
        out.push({ key, size: Number(xmlValue(m[1], 'Size') ?? 0), lastModified: Date.parse(xmlValue(m[1], 'LastModified') ?? '') || 0 })
      }
      token = xmlValue(xml, 'IsTruncated') === 'true' ? xmlValue(xml, 'NextContinuationToken') : null
    } while (token)
    return out
  }
}

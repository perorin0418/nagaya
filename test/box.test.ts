import { describe, expect, it } from 'vitest'
import { AwsError, CredentialKeeper, credentialsFor, S3Client, sign, type HttpFetch, type HttpResponse } from '../src/shared/box/aws'
import { formatBoxSetup, parseBoxSetup } from '../src/shared/box/config'
import {
  BoxCryptoError,
  CHUNK_SIZE,
  chunkCount,
  chunkRange,
  extractTicket,
  findTickets,
  formatTicket,
  fromBase32,
  newTicket,
  openChunk,
  openMeta,
  parseTicket,
  safeName,
  sealChunk,
  sealedSize,
  sealMeta,
  ticketKey,
  toBase32,
  TAG_SIZE,
} from '../src/shared/box/crypto'
import { BoxError, dataKey, listBox, metaKey, peek, receive, removeParcel, send } from '../src/shared/box/transfer'

describe('Base32 と引換券', () => {
  it('Base32 は行って戻る', () => {
    const b = new Uint8Array([0, 1, 2, 250, 251, 252, 253, 254, 255, 9, 8, 7, 6, 5, 4, 3])
    const s = toBase32(b)
    expect(s).toHaveLength(26)
    expect(fromBase32(s, 16)).toEqual(b)
  })

  it('引換券は 6 文字 - 26 文字で、区切りや大文字小文字・読み違えやすい文字を気にせず読める', () => {
    const t = newTicket()
    const text = formatTicket(t)
    expect(text).toMatch(/^[0-9A-HJKMNP-TV-Z]{6}-[0-9A-HJKMNP-TV-Z]{26}$/)
    const loose = ` ${text.toLowerCase().replace(/0/g, 'o').replace(/1/g, 'l')} `
    const back = parseTicket(loose)!
    expect(back.number).toBe(t.number)
    expect(back.secret).toEqual(t.secret)
    expect(parseTicket(text.slice(0, -1))).toBeNull()
    expect(parseTicket('UUUUUU-' + text.slice(7))).toBeNull()
  })

  it('端末の行やコマンドごと貼られても、引換券の部分を取り出す', () => {
    const text = formatTicket(newTicket())
    expect(extractTicket(`引換券: ${text}`)).toBe(text)
    expect(extractTicket(`nagaya-box pickup ${text}\n`)).toBe(text)
    expect(parseTicket(extractTicket(`  ${text.toLowerCase()} `))).not.toBeNull()
    expect(extractTicket('abc')).toBe('abc')
  })

  it('文の中の引換券をすべて探す（端末でクリックできるようにする）', () => {
    const a = formatTicket(newTicket())
    const b = formatTicket(newTicket())
    expect(findTickets(`引換券: ${a}`)).toEqual([{ index: 5, ticket: a }])
    expect(findTickets(`${a} と ${b}。`).map((f) => f.ticket)).toEqual([a, b])
    expect(findTickets(`nagaya-box pickup ${a}.`).map((f) => f.ticket)).toEqual([a])
    expect(findTickets(`「${a}」`).map((f) => f.ticket)).toEqual([a])
    // パス・URL・長い英数字の一部は除く
    expect(findTickets(`/tmp/${a}`)).toEqual([])
    expect(findTickets(`https://example.com/x-${a}`)).toEqual([])
    expect(findTickets(`${a}.bin`)).toEqual([])
    expect(findTickets(`X${a}`)).toEqual([])
    expect(findTickets(`${a}X`)).toEqual([])
    // Base32 にない文字（U）が入ったものは引換券ではない
    expect(findTickets('UUUUUU-UUUUUUUUUUUUUUUUUUUUUUUUUU')).toEqual([])
    expect(findTickets('abc')).toEqual([])
  })

  it('ファイル名からパスや制御文字を除く', () => {
    expect(safeName('../../etc/passwd')).toBe('passwd')
    expect(safeName('C:\\x\\a.bin')).toBe('a.bin')
    expect(safeName('a\nb')).toBe('a_b')
    expect(safeName('..')).toBe('file')
    expect(safeName('')).toBe('file')
  })
})

describe('塊の暗号化', () => {
  it('大きさの計算', () => {
    expect(chunkCount(0)).toBe(1)
    expect(chunkCount(CHUNK_SIZE)).toBe(1)
    expect(chunkCount(CHUNK_SIZE + 1)).toBe(2)
    expect(chunkRange(0, 0)).toEqual({ offset: 0, length: TAG_SIZE })
    expect(chunkRange(1, CHUNK_SIZE + 5)).toEqual({ offset: CHUNK_SIZE + TAG_SIZE, length: 5 + TAG_SIZE })
    expect(sealedSize(CHUNK_SIZE + 5)).toBe(CHUNK_SIZE + 5 + 2 * TAG_SIZE)
  })

  it('別の引換券・別の番号・「最後」の印の違いでは開けない', async () => {
    const t = newTicket()
    const key = await ticketKey(t)
    const sealed = await sealChunk(key, 3, false, new Uint8Array([1, 2, 3]))
    expect(await openChunk(key, 3, false, sealed)).toEqual(new Uint8Array([1, 2, 3]))
    await expect(openChunk(key, 4, false, sealed)).rejects.toBeInstanceOf(BoxCryptoError)
    await expect(openChunk(key, 3, true, sealed)).rejects.toBeInstanceOf(BoxCryptoError)
    await expect(openChunk(await ticketKey(newTicket()), 3, false, sealed)).rejects.toBeInstanceOf(BoxCryptoError)
  })

  it('付帯情報は行って戻り、違う引換券では「引換券が違います」', async () => {
    const key = await ticketKey(newTicket())
    const sealed = await sealMeta(key, { name: 'a/../t.bin', size: 5, at: 1, from: 'koya-1' })
    expect(await openMeta(key, sealed)).toEqual({ name: 't.bin', size: 5, at: 1, from: 'koya-1' })
    await expect(openMeta(await ticketKey(newTicket()), sealed)).rejects.toThrow('引換券が違います')
  })
})

describe('SigV4', () => {
  // AWS の資料（S3 の「Signature Calculations for the Authorization Header」の GET Object の例）
  it('資料の例と同じ署名になる', async () => {
    const headers = await sign({
      method: 'GET',
      url: 'https://examplebucket.s3.amazonaws.com/test.txt',
      headers: { range: 'bytes=0-9' },
      region: 'us-east-1',
      service: 's3',
      creds: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      now: Date.UTC(2013, 4, 24),
    })
    expect(headers.Authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
    expect(headers['x-amz-date']).toBe('20130524T000000Z')
    expect(headers).not.toHaveProperty('host')
  })

  it('一時的な権限なら x-amz-security-token も付けて署名する', async () => {
    const headers = await sign({
      method: 'GET',
      url: 'https://b.s3.ap-northeast-1.amazonaws.com/?prefix=box%2F&list-type=2',
      headers: {},
      region: 'ap-northeast-1',
      service: 's3',
      creds: { accessKeyId: 'A', secretAccessKey: 'S', sessionToken: 'T' },
      payloadHash: 'UNSIGNED-PAYLOAD',
      now: 0,
    })
    expect(headers['x-amz-security-token']).toBe('T')
    expect(headers.Authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token')
  })
})

describe('ID プール', () => {
  it('GetId → GetCredentialsForIdentity で一時的な権限をもらう', async () => {
    const calls: { target: string; body: Record<string, unknown> }[] = []
    const fetchFn: HttpFetch = async (_url, init) => {
      const target = init.headers['X-Amz-Target']
      calls.push({ target, body: JSON.parse(init.body as string) })
      const body = target.endsWith('GetId')
        ? { IdentityId: 'ap-northeast-1:id' }
        : { Credentials: { AccessKeyId: 'A', SecretKey: 'S', SessionToken: 'T', Expiration: 100 } }
      return response(200, JSON.stringify(body))
    }
    const c = await credentialsFor({ region: 'ap-northeast-1', identityPoolId: 'pool', userPoolId: 'up' }, fetchFn, 'idtoken')
    expect(c).toEqual({ accessKeyId: 'A', secretAccessKey: 'S', sessionToken: 'T', expiresAt: 100_000 })
    expect(calls[0].body).toEqual({ IdentityPoolId: 'pool', Logins: { 'cognito-idp.ap-northeast-1.amazonaws.com/up': 'idtoken' } })
    expect(calls[1].body).toEqual({ IdentityId: 'ap-northeast-1:id', Logins: { 'cognito-idp.ap-northeast-1.amazonaws.com/up': 'idtoken' } })
  })

  it('期限が近づいたらもらい直す', async () => {
    let now = 0
    let n = 0
    const k = new CredentialKeeper(
      async () => ({ accessKeyId: `A${++n}`, secretAccessKey: 'S', sessionToken: 'T', expiresAt: now + 3600_000 }),
      () => now,
    )
    expect((await k.get()).accessKeyId).toBe('A1')
    now = 30 * 60_000
    expect((await k.get()).accessKeyId).toBe('A1')
    now = 56 * 60_000
    expect((await k.get()).accessKeyId).toBe('A2')
  })
})

describe('設定の 1 行', () => {
  it('行って戻る。形が違えば null', () => {
    const s = { region: 'ap-northeast-1', userPoolId: 'p', clientId: 'c', identityPoolId: 'i', bucket: 'nagaya-box-1', username: 'koya', password: 'x' }
    expect(parseBoxSetup(` ${formatBoxSetup(s)}\n`)).toEqual(s)
    expect(parseBoxSetup('nb1.xxx')).toBeNull()
    expect(parseBoxSetup(formatBoxSetup({ ...s, bucket: 'Bad/Bucket' }))).toBeNull()
    expect(parseBoxSetup(formatBoxSetup(s).slice(1))).toBeNull()
  })
})

// ---- S3 の偽物（メモリの中） ----

function response(status: number, body: string | Uint8Array = '', headers: Record<string, string> = {}): HttpResponse {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (n) => headers[n.toLowerCase()] ?? null },
    text: async () => new TextDecoder().decode(bytes),
    arrayBuffer: async () => bytes.slice().buffer,
  }
}

function fakeS3(opts: { canList?: boolean } = {}) {
  const objects = new Map<string, Uint8Array>()
  const uploads = new Map<string, Map<number, Uint8Array>>()
  let seq = 0
  const fetchFn: HttpFetch = async (url, init) => {
    expect(init.headers.Authorization).toMatch(/^AWS4-HMAC-SHA256 /)
    const u = new URL(url)
    const key = decodeURIComponent(u.pathname.slice(1))
    const q = u.searchParams
    const body = typeof init.body === 'string' ? new TextEncoder().encode(init.body) : (init.body ?? new Uint8Array())
    // 一覧を許さないロールでは、ないものは 403
    const missing = () => response(opts.canList === false ? 403 : 404, '<Error><Code>NoSuchKey</Code></Error>')
    if (init.method === 'GET' && q.get('list-type') === '2') {
      if (opts.canList === false) return response(403, '<Error><Code>AccessDenied</Code></Error>')
      const prefix = q.get('prefix') ?? ''
      const items = [...objects].filter(([k]) => k.startsWith(prefix))
      const xml = items.map(([k, v]) => `<Contents><Key>${k}</Key><Size>${v.length}</Size><LastModified>2026-12-11T00:00:00.000Z</LastModified></Contents>`).join('')
      return response(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${xml}</ListBucketResult>`)
    }
    if (init.method === 'POST' && q.has('uploads')) {
      const id = `up${++seq}`
      uploads.set(id, new Map())
      return response(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    }
    if (init.method === 'PUT' && q.has('partNumber')) {
      uploads.get(q.get('uploadId')!)!.set(Number(q.get('partNumber')), body)
      return response(200, '', { etag: `"etag-${q.get('partNumber')}"` })
    }
    if (init.method === 'POST' && q.has('uploadId')) {
      if (init.headers['if-none-match'] === '*' && objects.has(key)) return response(412, '<Error><Code>PreconditionFailed</Code></Error>')
      const parts = uploads.get(q.get('uploadId')!)!
      const xml = new TextDecoder().decode(body)
      const nums = [...xml.matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>&quot;etag-(\d+)&quot;<\/ETag>/g)].map((m) => Number(m[1]))
      const all = nums.map((n) => parts.get(n)!)
      const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0))
      let off = 0
      for (const p of all) {
        out.set(p, off)
        off += p.length
      }
      objects.set(key, out)
      uploads.delete(q.get('uploadId')!)
      return response(200, '<CompleteMultipartUploadResult/>')
    }
    if (init.method === 'DELETE' && q.has('uploadId')) {
      uploads.delete(q.get('uploadId')!)
      return response(204)
    }
    if (init.method === 'PUT') {
      if (init.headers['if-none-match'] === '*' && objects.has(key)) return response(412, '<Error><Code>PreconditionFailed</Code></Error>')
      objects.set(key, body)
      return response(200)
    }
    if (init.method === 'GET') {
      const obj = objects.get(key)
      if (!obj) return missing()
      const range = init.headers.range ? /bytes=(\d+)-(\d+)/.exec(init.headers.range) : null
      if (range) {
        const start = Number(range[1])
        if (start >= obj.length) return response(416, '<Error><Code>InvalidRange</Code></Error>')
        return response(206, obj.slice(start, Number(range[2]) + 1))
      }
      return response(200, obj)
    }
    if (init.method === 'DELETE') {
      objects.delete(key)
      return response(204)
    }
    return response(400, '<Error><Code>Unexpected</Code></Error>')
  }
  const creds = new CredentialKeeper(async () => ({ accessKeyId: 'A', secretAccessKey: 'S', sessionToken: 'T', expiresAt: Date.now() + 3600_000 }))
  return { objects, uploads, s3: new S3Client({ region: 'ap-northeast-1', bucket: 'box-bucket' }, creds, fetchFn) }
}

function bytes(n: number): Uint8Array {
  const a = new Uint8Array(n)
  for (let i = 0; i < n; i++) a[i] = (i * 31 + 7) & 0xff
  return a
}

function memSource(data: Uint8Array) {
  return { size: data.length, read: async (o: number, l: number) => data.slice(o, o + l) }
}

function memSink() {
  const parts: Uint8Array[] = []
  return {
    sink: { write: async (c: Uint8Array) => void parts.push(c) },
    data: () => {
      const out = new Uint8Array(parts.reduce((a, b) => a + b.length, 0))
      let off = 0
      for (const p of parts) {
        out.set(p, off)
        off += p.length
      }
      return out
    },
  }
}

describe('送る・受け取る', () => {
  it('塊が 3 つになる大きさでも、行って戻る（S3 には暗号文だけ）', async () => {
    const { s3, objects } = fakeS3({ canList: false })
    const data = bytes(2 * CHUNK_SIZE + 1234)
    const ticket = await send(s3, memSource(data), { name: 'test.bin', from: 'koya-1' })
    const number = parseTicket(ticket)!.number
    expect(objects.get(dataKey(number))!.length).toBe(sealedSize(data.length))
    expect(new TextDecoder().decode(objects.get(metaKey(number))!)).not.toContain('test.bin')

    const parcel = await peek(s3, ticket)
    expect(parcel.meta).toMatchObject({ name: 'test.bin', size: data.length, from: 'koya-1' })
    const out = memSink()
    const seen: number[] = []
    await receive(s3, parcel, out.sink, (done) => seen.push(done))
    expect(out.data()).toEqual(data)
    expect(seen.at(-1)).toBe(data.length)
  })

  it('0 バイトのファイルも送れる', async () => {
    const { s3 } = fakeS3()
    const ticket = await send(s3, memSource(new Uint8Array()), { name: 'empty', from: '' })
    const out = memSink()
    await receive(s3, await peek(s3, ticket), out.sink)
    expect(out.data()).toEqual(new Uint8Array())
  })

  it('受け取り番号は合っていて秘密が違えば「引換券が違います」、番号がなければ「見つかりません」', async () => {
    const { s3 } = fakeS3({ canList: false })
    const ticket = await send(s3, memSource(bytes(10)), { name: 'a', from: '' })
    const wrong = `${ticket.slice(0, 7)}${toBase32(new Uint8Array(16))}`
    await expect(peek(s3, wrong)).rejects.toThrow('引換券が違います')
    await expect(peek(s3, formatTicket(newTicket()))).rejects.toThrow('荷物が見つかりません')
    await expect(peek(s3, 'abc')).rejects.toBeInstanceOf(BoxError)
  })

  it('途中で切られた中身は、復号で失敗する', async () => {
    const { s3, objects } = fakeS3()
    const data = bytes(CHUNK_SIZE + 10)
    const ticket = await send(s3, memSource(data), { name: 'a', from: '' })
    const number = parseTicket(ticket)!.number
    // 1 つ目の塊だけにする（「最後」の印が合わない・2 つ目がない）
    objects.set(dataKey(number), objects.get(dataKey(number))!.slice(0, CHUNK_SIZE + TAG_SIZE))
    await expect(receive(s3, await peek(s3, ticket), memSink().sink)).rejects.toBeInstanceOf(BoxError)
  })

  it('上げるのに失敗したら、分割アップロードをやめる', async () => {
    const { s3, uploads } = fakeS3()
    const source = {
      size: 10,
      read: async () => {
        throw new Error('読めない')
      },
    }
    await expect(send(s3, source, { name: 'a', from: '' })).rejects.toThrow('読めない')
    expect(uploads.size).toBe(0)
  })

  it('一覧と削除（人のロール）', async () => {
    const { s3, objects } = fakeS3()
    const t1 = await send(s3, memSource(bytes(5)), { name: 'a', from: '' })
    await send(s3, memSource(bytes(6)), { name: 'b', from: '' })
    const list = await listBox(s3)
    expect(list).toHaveLength(2)
    expect(list.every((e) => e.size !== null)).toBe(true)
    await removeParcel(s3, parseTicket(t1)!.number)
    expect(await listBox(s3)).toHaveLength(1)
    expect([...objects.keys()].some((k) => k.includes(parseTicket(t1)!.number))).toBe(false)
  })

  it('S3 のエラーは AwsError（状態とコード付き）', async () => {
    const { s3 } = fakeS3()
    const err = await s3.get('box/NOPE/meta').catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AwsError)
    expect((err as AwsError).status).toBe(404)
    expect((err as AwsError).code).toBe('NoSuchKey')
  })
})

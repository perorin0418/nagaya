/**
 * ローカル接続（LAN の https）の、自分で署名した証明書（自己署名証明書）。
 * 依存を増やさないため、X.509 の証明書を DER（ASN.1 の符号化）で自前で組み立て、node:crypto の ECDSA（P-256）で署名する。
 *
 * - 証明書に書く宛先（SAN）: localhost・ホスト名・<ホスト名>.local・127.0.0.1・::1・この PC の LAN のアドレス
 * - 有効期間は 397 日（Apple の端末は、825 日より長い TLS の証明書を受け付けないため、短めにする）
 * - 置き場所: <設定の場所>/local-tls/（key.pem は本人だけが読める 600）。
 *   LAN のアドレスが変わって宛先に入っていない、期限が 30 日を切った、などのときは作り直す
 *   （作り直すと、ブラウザでは警告の承認がもう一度要る）
 */
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { isIP } from 'node:net'
import { hostname, networkInterfaces } from 'node:os'
import { join } from 'node:path'

export const VALIDITY_DAYS = 397
/** 期限がこれより近ければ作り直す */
const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000

// ---- DER ----

function len(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n])
  const bytes: number[] = []
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff)
  return Buffer.from([0x80 | bytes.length, ...bytes])
}

function tlv(tag: number, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), len(body.length), body])
}

const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items))
const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items))
const octets = (b: Buffer): Buffer => tlv(0x04, b)
const bits = (b: Buffer): Buffer => tlv(0x03, Buffer.concat([Buffer.from([0]), b]))
const utf8 = (s: string): Buffer => tlv(0x0c, Buffer.from(s, 'utf8'))
const bool = (v: boolean): Buffer => tlv(0x01, Buffer.from([v ? 0xff : 0]))
/** [n] EXPLICIT */
const explicit = (n: number, body: Buffer): Buffer => tlv(0xa0 | n, body)

/** 正の整数（先頭のビットが立っていれば 0 を足す） */
function integer(b: Buffer): Buffer {
  let i = 0
  while (i < b.length - 1 && b[i] === 0 && (b[i + 1] & 0x80) === 0) i++
  const body = b.subarray(i)
  return tlv(0x02, (body[0] & 0x80) !== 0 ? Buffer.concat([Buffer.from([0]), body]) : body)
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number)
  const out: number[] = [parts[0] * 40 + parts[1]]
  for (const p of parts.slice(2)) {
    const enc: number[] = [p & 0x7f]
    for (let v = Math.floor(p / 128); v > 0; v = Math.floor(v / 128)) enc.unshift(0x80 | (v & 0x7f))
    out.push(...enc)
  }
  return tlv(0x06, Buffer.from(out))
}

/** UTCTime（2050 年より前）か GeneralizedTime */
function time(d: Date): Buffer {
  const p = (n: number): string => String(n).padStart(2, '0')
  const rest = `${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`
  const y = d.getUTCFullYear()
  return y < 2050 ? tlv(0x17, Buffer.from(`${String(y % 100).padStart(2, '0')}${rest}`)) : tlv(0x18, Buffer.from(`${y}${rest}`))
}

/** IP アドレスをバイト列にする（IPv4 は 4、IPv6 は 16 バイト） */
export function ipBytes(ip: string): Buffer | null {
  const kind = isIP(ip)
  if (kind === 4) return Buffer.from(ip.split('.').map(Number))
  if (kind !== 6) return null
  let s = ip.split('%')[0]
  // 末尾が IPv4 の形（::ffff:1.2.3.4）
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  let tail: number[] = []
  if (v4) {
    tail = v4[1].split('.').map(Number)
    s = s.slice(0, -v4[1].length) + '0:0'
  }
  const [head, back] = s.includes('::') ? s.split('::') : [s, null]
  const h = head ? head.split(':') : []
  const b = back === null ? [] : back ? back.split(':') : []
  const fill = back === null ? 0 : 8 - h.length - b.length
  const groups = [...h, ...Array<string>(fill).fill('0'), ...b].map((g) => parseInt(g || '0', 16))
  if (groups.length !== 8) return null
  const out = Buffer.alloc(16)
  groups.forEach((g, i) => out.writeUInt16BE(g, i * 2))
  if (v4) Buffer.from(tail).copy(out, 12)
  return out
}

// ---- 証明書 ----

export interface CertNames {
  dns: string[]
  ips: string[]
}

export interface CertPair {
  cert: string
  key: string
}

/** この PC で証明書に書く宛先（LAN のアドレスは、ループバックとリンクローカル以外） */
export function currentNames(): CertNames {
  const host = hostname().toLowerCase()
  const dns = new Set(['localhost'])
  if (/^[a-z0-9.-]+$/.test(host)) {
    dns.add(host)
    if (!host.includes('.')) dns.add(`${host}.local`)
  }
  const ips = new Set(['127.0.0.1', '::1'])
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.internal) continue
      if (a.family === 'IPv6' && /^fe80:/i.test(a.address)) continue
      ips.add(a.address.split('%')[0])
    }
  }
  return { dns: [...dns], ips: [...ips] }
}

/** 自己署名証明書を作る */
export function createSelfSigned(names: CertNames, now = new Date()): CertPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const spki = publicKey.export({ type: 'spki', format: 'der' })
  const ecdsaSha256 = seq(oid('1.2.840.10045.4.3.2'))
  const name = seq(set(seq(oid('2.5.4.3'), utf8(`nagaya (${hostname()})`))))
  const serial = randomBytes(16)
  serial[0] &= 0x7f
  const notBefore = new Date(now.getTime() - 60 * 60 * 1000)
  const notAfter = new Date(now.getTime() + VALIDITY_DAYS * 24 * 60 * 60 * 1000)
  const san = seq(
    ...names.dns.map((d) => tlv(0x82, Buffer.from(d, 'ascii'))),
    ...names.ips.map((ip) => ipBytes(ip)).filter((b): b is Buffer => b !== null).map((b) => tlv(0x87, b)),
  )
  const ext = (id: string, critical: boolean, value: Buffer): Buffer => seq(oid(id), ...(critical ? [bool(true)] : []), octets(value))
  const keyId = createHash('sha1').update(spki).digest()
  const extensions = seq(
    ext('2.5.29.19', true, seq()), // basicConstraints: CA ではない
    ext('2.5.29.15', true, tlv(0x03, Buffer.from([0x07, 0x80]))), // keyUsage: digitalSignature
    ext('2.5.29.37', false, seq(oid('1.3.6.1.5.5.7.3.1'))), // extKeyUsage: serverAuth
    ext('2.5.29.14', false, octets(keyId)), // subjectKeyIdentifier
    ext('2.5.29.17', false, san), // subjectAltName
  )
  const tbs = seq(
    explicit(0, integer(Buffer.from([2]))), // v3
    integer(serial),
    ecdsaSha256,
    name,
    seq(time(notBefore), time(notAfter)),
    name,
    spki,
    explicit(3, extensions),
  )
  const signature = sign('sha256', tbs, privateKey)
  const der = seq(tbs, ecdsaSha256, bits(signature))
  const b64 = der.toString('base64').replace(/(.{64})/g, '$1\n').replace(/\n$/, '')
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }) as string,
  }
}

/** 証明書が、宛先をすべて含み、期限までまだ余裕があるか */
export function certCovers(pem: string, names: CertNames, now = Date.now()): boolean {
  try {
    const x = new X509Certificate(pem)
    if (Date.parse(x.validTo) - now < RENEW_BEFORE_MS || Date.parse(x.validFrom) > now) return false
    return names.dns.every((d) => x.checkHost(d, { wildcards: false }) !== undefined) && names.ips.every((ip) => x.checkIP(ip) !== undefined)
  } catch {
    return false
  }
}

/** 証明書の指紋（SHA-256。ブラウザの警告の画面で見比べられるように、コロン区切りの 16 進） */
export function fingerprint(pem: string): string {
  try {
    return new X509Certificate(pem).fingerprint256
  } catch {
    return ''
  }
}

/**
 * 設定の場所の証明書を読む。なければ・宛先が足りなければ・期限が近ければ作り直す。
 * 作り直すときは、前の宛先も残す（アドレスが行ったり来たりしても、何度も作り直さないように）
 */
export function loadOrCreateCert(dataDir: string, names: CertNames = currentNames(), now = new Date()): CertPair & { created: boolean } {
  const dir = join(dataDir, 'local-tls')
  const certFile = join(dir, 'cert.pem')
  const keyFile = join(dir, 'key.pem')
  let prev: CertNames = { dns: [], ips: [] }
  if (existsSync(certFile) && existsSync(keyFile)) {
    try {
      const cert = readFileSync(certFile, 'utf8')
      const key = readFileSync(keyFile, 'utf8')
      createPrivateKey(key)
      if (certCovers(cert, names, now.getTime())) return { cert, key, created: false }
      prev = namesOf(cert)
    } catch {
      // 読めなければ作り直す
    }
  }
  const merged: CertNames = {
    dns: [...new Set([...names.dns, ...prev.dns])],
    ips: [...new Set([...names.ips, ...prev.ips])].slice(0, 32),
  }
  const pair = createSelfSigned(merged, now)
  mkdirSync(dir, { recursive: true })
  writeAtomic(keyFile, pair.key, 0o600)
  writeAtomic(certFile, pair.cert, 0o644)
  return { ...pair, created: true }
}

/** 証明書に書いてある宛先 */
export function namesOf(pem: string): CertNames {
  const out: CertNames = { dns: [], ips: [] }
  try {
    const san = new X509Certificate(pem).subjectAltName ?? ''
    for (const part of san.split(/,\s*/)) {
      const [k, v] = [part.slice(0, part.indexOf(':')), part.slice(part.indexOf(':') + 1)]
      if (k === 'DNS') out.dns.push(v)
      else if (k === 'IP Address') out.ips.push(v)
    }
  } catch {
    // 読めなければ無し
  }
  return out
}

function writeAtomic(file: string, data: string, mode: number): void {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data, { encoding: 'utf8', mode })
  renameSync(tmp, file)
}

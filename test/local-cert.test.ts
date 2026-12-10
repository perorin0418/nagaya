import { X509Certificate } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect } from 'node:tls'
import { afterEach, describe, expect, test } from 'vitest'
import { certCovers, createSelfSigned, ipBytes, loadOrCreateCert, namesOf, VALIDITY_DAYS } from '../src/main/local/cert'

const names = { dns: ['localhost', 'myhost', 'myhost.local'], ips: ['127.0.0.1', '::1', '192.168.1.20'] }

describe('ipBytes', () => {
  test('IPv4・IPv6 をバイト列にする', () => {
    expect([...ipBytes('192.168.1.20')!]).toEqual([192, 168, 1, 20])
    expect(ipBytes('::1')!.toString('hex')).toBe('00000000000000000000000000000001')
    expect(ipBytes('fd00::1:2')!.toString('hex')).toBe('fd000000000000000000000000010002')
    expect(ipBytes('::ffff:10.0.0.1')!.toString('hex')).toBe('00000000000000000000ffff0a000001')
    expect(ipBytes('fe80::1%eth0')!.toString('hex')).toBe('fe800000000000000000000000000001')
    expect(ipBytes('localhost')).toBeNull()
  })
})

describe('createSelfSigned', () => {
  test('X.509 として読め、自分の鍵で署名が確かめられ、宛先がすべて入る', () => {
    const p = createSelfSigned(names)
    const x = new X509Certificate(p.cert)
    expect(x.verify(x.publicKey)).toBe(true)
    expect(x.ca).toBe(false)
    expect(x.checkHost('myhost.local')).toBe('myhost.local')
    expect(x.checkIP('192.168.1.20')).toBe('192.168.1.20')
    expect(x.checkIP('::1')).toBe('::1')
    expect(x.checkIP('192.168.1.21')).toBeUndefined()
    const days = (Date.parse(x.validTo) - Date.parse(x.validFrom)) / 86_400_000
    expect(Math.round(days)).toBe(VALIDITY_DAYS) // 1 時間前から
    expect(certCovers(p.cert, names)).toBe(true)
    expect(certCovers(p.cert, { dns: [], ips: ['10.0.0.1'] })).toBe(false)
    expect(namesOf(p.cert)).toEqual({ dns: names.dns, ips: ['127.0.0.1', '0:0:0:0:0:0:0:1', '192.168.1.20'] })
  })

  test('期限が近ければ、覆っていないとみなす', () => {
    const p = createSelfSigned(names, new Date(Date.now() - (VALIDITY_DAYS - 10) * 86_400_000))
    expect(certCovers(p.cert, names)).toBe(false)
  })

  test('TLS で、この証明書を信頼した相手とつながる（IP の宛先でも名前でも）', async () => {
    const p = createSelfSigned(names)
    const server = createServer({ cert: p.cert, key: p.key }, (_req, res) => res.end('ok'))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as { port: number }).port
    const handshake = (servername?: string): Promise<boolean> =>
      new Promise((resolve, reject) => {
        const s = connect({ host: '127.0.0.1', port, ca: p.cert, ...(servername ? { servername } : {}) }, () => {
          resolve(s.authorized)
          s.end()
        })
        s.on('error', reject)
      })
    try {
      expect(await handshake()).toBe(true)
      expect(await handshake('myhost.local')).toBe(true)
      await expect(handshake('other.example')).rejects.toThrow()
    } finally {
      server.close()
    }
  })
})

describe('loadOrCreateCert', () => {
  let dir = ''
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true })
  })

  test('初回は作り、次は同じものを読み、宛先が増えたら前の宛先も残して作り直す', () => {
    dir = mkdtempSync(join(tmpdir(), 'nagaya-cert-'))
    const a = loadOrCreateCert(dir, names)
    expect(a.created).toBe(true)
    if (process.platform !== 'win32') expect(statSync(join(dir, 'local-tls', 'key.pem')).mode & 0o777).toBe(0o600)
    const b = loadOrCreateCert(dir, names)
    expect(b.created).toBe(false)
    expect(b.cert).toBe(a.cert)
    const c = loadOrCreateCert(dir, { dns: ['localhost'], ips: ['10.1.2.3'] })
    expect(c.created).toBe(true)
    const x = new X509Certificate(c.cert)
    expect(x.checkIP('10.1.2.3')).toBe('10.1.2.3')
    expect(x.checkIP('192.168.1.20')).toBe('192.168.1.20')
  })
})

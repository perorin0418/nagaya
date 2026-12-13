import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanupOldFiles, OLD_SUFFIX, replaceFiles } from '../src/main/selfReplace'
import { safeJoin, unzip } from '../src/main/unzip'

/** テスト用の zip を作る（method 0: 無圧縮、8: deflate。名前が / で終われば フォルダー） */
function makeZip(entries: { name: string; data?: string; method?: 0 | 8 }[]): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const raw = Buffer.from(e.data ?? '')
    const method = e.name.endsWith('/') ? 0 : (e.method ?? 8)
    const body = method === 8 ? deflateRawSync(raw) : raw
    const name = Buffer.from(e.name)
    const crc = crc32(raw)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += 30 + name.length + body.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cd, eocd])
}

let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'nagaya-selfupdate-'))
})
afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

describe('unzip（外のプログラムを使わずに展開する）', () => {
  it('無圧縮・deflate・フォルダー・空のファイルを展開する', async () => {
    const zip = join(dir, 'a.zip')
    writeFileSync(
      zip,
      makeZip([
        { name: 'nagaya-tray.exe', data: 'exe-v2', method: 0 },
        { name: 'resources/', data: '' },
        { name: 'resources/app.asar', data: 'asar-v2'.repeat(1000) },
        { name: 'empty.txt', data: '' },
      ]),
    )
    const files = await unzip(zip, join(dir, 'out'))
    expect(files).toEqual(['nagaya-tray.exe', 'resources/app.asar', 'empty.txt'])
    expect(readFileSync(join(dir, 'out', 'nagaya-tray.exe'), 'utf8')).toBe('exe-v2')
    expect(readFileSync(join(dir, 'out', 'resources', 'app.asar'), 'utf8')).toBe('asar-v2'.repeat(1000))
    expect(readFileSync(join(dir, 'out', 'empty.txt'), 'utf8')).toBe('')
  })

  it('壊れた中身（CRC が合わない）は断る', async () => {
    const buf = makeZip([{ name: 'a.txt', data: 'hello', method: 0 }])
    buf[30 + 'a.txt'.length] ^= 0xff // 中身の 1 バイトを変える
    const zip = join(dir, 'bad.zip')
    writeFileSync(zip, buf)
    await expect(unzip(zip, join(dir, 'out'))).rejects.toThrow(/CRC/)
  })

  it('展開先の外に出る名前は断る', async () => {
    const zip = join(dir, 'evil.zip')
    writeFileSync(zip, makeZip([{ name: '../evil.txt', data: 'x' }]))
    await expect(unzip(zip, join(dir, 'out'))).rejects.toThrow(/使えない名前/)
    expect(existsSync(join(dir, 'evil.txt'))).toBe(false)
  })

  it('safeJoin: 絶対パス・ドライブ・「..」を断る', () => {
    const out = join(dir, 'out')
    expect(() => safeJoin(out, '/etc/passwd')).toThrow()
    expect(() => safeJoin(out, 'C:\\Windows\\x')).toThrow()
    expect(() => safeJoin(out, 'a\\..\\..\\x')).toThrow()
    expect(safeJoin(out, 'a/b.txt')).toBe(join(out, 'a', 'b.txt'))
  })

  it('zip でないものは断る', async () => {
    const zip = join(dir, 'not.zip')
    writeFileSync(zip, 'not a zip')
    await expect(unzip(zip, join(dir, 'out'))).rejects.toThrow(/zip ではありません/)
  })
})

describe('replaceFiles（古いファイルを退けて、新しいファイルを置く）', () => {
  const put = (base: string, rel: string, text: string): void => {
    mkdirSync(join(base, rel, '..'), { recursive: true })
    writeFileSync(join(base, rel), text)
  }

  it('置き換え、古いものは .nagaya-old に退ける。同じ中身・前の版だけのものはそのまま', () => {
    const src = join(dir, 'src')
    const dest = join(dir, 'dest')
    put(src, 'nagaya-tray.exe', 'v2')
    put(src, 'resources/app.asar', 'asar-v2')
    put(src, 'same.dll', 'same')
    put(src, 'new.txt', 'new')
    put(dest, 'nagaya-tray.exe', 'v1')
    put(dest, 'resources/app.asar', 'asar-v1')
    put(dest, 'same.dll', 'same')
    put(dest, 'mine.txt', 'mine')
    const n = replaceFiles(src, dest, ['nagaya-tray.exe', 'resources/app.asar', 'same.dll', 'new.txt'])
    expect(n).toBe(3)
    expect(readFileSync(join(dest, 'nagaya-tray.exe'), 'utf8')).toBe('v2')
    expect(readFileSync(join(dest, 'nagaya-tray.exe' + OLD_SUFFIX), 'utf8')).toBe('v1')
    expect(readFileSync(join(dest, 'resources', 'app.asar'), 'utf8')).toBe('asar-v2')
    expect(readFileSync(join(dest, 'new.txt'), 'utf8')).toBe('new')
    expect(existsSync(join(dest, 'same.dll' + OLD_SUFFIX))).toBe(false)
    expect(readFileSync(join(dest, 'mine.txt'), 'utf8')).toBe('mine')
  })

  it('途中で失敗したら、置き換えたものを元に戻す', () => {
    const src = join(dir, 'src')
    const dest = join(dir, 'dest')
    put(src, 'a.txt', 'a2')
    put(dest, 'a.txt', 'a1')
    put(dest, 'b.txt', 'b1')
    // b.txt は src にないので、置くところで失敗する
    expect(() => replaceFiles(src, dest, ['a.txt', 'b.txt'])).toThrow(/b\.txt/)
    expect(readFileSync(join(dest, 'a.txt'), 'utf8')).toBe('a1')
    expect(readFileSync(join(dest, 'b.txt'), 'utf8')).toBe('b1')
    expect(existsSync(join(dest, 'a.txt' + OLD_SUFFIX))).toBe(false)
    expect(existsSync(join(dest, 'b.txt' + OLD_SUFFIX))).toBe(false)
  })

  it('cleanupOldFiles: 下のフォルダーまで .nagaya-old を消す', () => {
    const dest = join(dir, 'dest')
    put(dest, 'a.exe' + OLD_SUFFIX, 'old')
    put(dest, 'resources/app.asar' + OLD_SUFFIX, 'old')
    put(dest, 'resources/app.asar', 'keep')
    expect(cleanupOldFiles(dest)).toBe(2)
    expect(existsSync(join(dest, 'a.exe' + OLD_SUFFIX))).toBe(false)
    expect(readFileSync(join(dest, 'resources', 'app.asar'), 'utf8')).toBe('keep')
  })
})

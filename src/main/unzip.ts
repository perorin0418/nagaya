/**
 * zip を展開する（外のプログラム（PowerShell・tar.exe）を使わない）。
 * 扱うのは、無圧縮（0）と deflate（8）。zip64 も読む。暗号化したものは扱わない。
 * 展開先の外に出る名前（絶対パス・「..」）は断る。CRC-32 と大きさを確かめる。
 * ファイルの読み書きは、asar の扱いのない fs で行う（src/main/realFs.ts）。
 */
import { dirname, join, resolve, sep } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createInflateRaw, crc32 } from 'node:zlib'
import { realFs } from './realFs'

// asar の扱いのない fs を使う（Electron の中で app.asar を書き出すため。src/main/realFs.ts）
const { closeSync, createReadStream, createWriteStream, fstatSync, mkdirSync, openSync, readSync, writeFileSync } = realFs()

interface Entry {
  name: string
  method: number
  flags: number
  crc: number
  compressedSize: number
  size: number
  localOffset: number
}

function readAt(fd: number, position: number, length: number): Buffer {
  const buf = Buffer.alloc(length)
  let done = 0
  while (done < length) {
    const n = readSync(fd, buf, done, length - done, position + done)
    if (n === 0) throw new Error('zip が途中で切れています')
    done += n
  }
  return buf
}

/** 64 ビットの数（zip の大きさは 2^53 を超えない） */
const u64 = (b: Buffer, at: number): number => Number(b.readBigUInt64LE(at))

/** 中央ディレクトリを読む */
function readEntries(fd: number): Entry[] {
  const fileSize = fstatSync(fd).size
  // 終わりの記録（EOCD）は、最後の 22 バイト + コメント（最大 65535 バイト）の中にある
  const tailLen = Math.min(fileSize, 22 + 65535)
  const tail = readAt(fd, fileSize - tailLen, tailLen)
  let eocd = -1
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('zip ではありません（終わりの記録がありません）')
  let count = tail.readUInt16LE(eocd + 10)
  let cdSize = tail.readUInt32LE(eocd + 12)
  let cdOffset = tail.readUInt32LE(eocd + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    // zip64: 直前の「zip64 の終わりの記録の場所」から読む
    const locAt = fileSize - tailLen + eocd - 20
    const loc = readAt(fd, locAt, 20)
    if (loc.readUInt32LE(0) !== 0x07064b50) throw new Error('zip64 の記録が読めません')
    const rec = readAt(fd, u64(loc, 8), 56)
    if (rec.readUInt32LE(0) !== 0x06064b50) throw new Error('zip64 の記録が読めません')
    count = u64(rec, 32)
    cdSize = u64(rec, 40)
    cdOffset = u64(rec, 48)
  }
  const cd = readAt(fd, cdOffset, cdSize)
  const entries: Entry[] = []
  let p = 0
  for (let i = 0; i < count; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new Error('zip の目次が壊れています')
    const flags = cd.readUInt16LE(p + 8)
    const method = cd.readUInt16LE(p + 10)
    const crc = cd.readUInt32LE(p + 16)
    let compressedSize = cd.readUInt32LE(p + 20)
    let size = cd.readUInt32LE(p + 24)
    const nameLen = cd.readUInt16LE(p + 28)
    const extraLen = cd.readUInt16LE(p + 30)
    const commentLen = cd.readUInt16LE(p + 32)
    let localOffset = cd.readUInt32LE(p + 42)
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nameLen)
    // zip64 の追加の欄（0xFFFFFFFF の欄だけが、この順に入る）
    let e = p + 46 + nameLen
    const extraEnd = e + extraLen
    while (e + 4 <= extraEnd) {
      const id = cd.readUInt16LE(e)
      const len = cd.readUInt16LE(e + 2)
      if (id === 0x0001) {
        let q = e + 4
        if (size === 0xffffffff) (size = u64(cd, q)), (q += 8)
        if (compressedSize === 0xffffffff) (compressedSize = u64(cd, q)), (q += 8)
        if (localOffset === 0xffffffff) localOffset = u64(cd, q)
      }
      e += 4 + len
    }
    entries.push({ name, method, flags, crc, compressedSize, size, localOffset })
    p = extraEnd + commentLen
  }
  return entries
}

/** 展開先の中のパス（外に出る名前なら例外） */
export function safeJoin(dest: string, name: string): string {
  const rel = name.replace(/\\/g, '/')
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel) || rel.split('/').includes('..')) throw new Error(`zip の中に使えない名前があります: ${name}`)
  const root = resolve(dest)
  const out = resolve(root, ...rel.split('/').filter((s) => s !== '' && s !== '.'))
  if (out !== root && !out.startsWith(root + sep)) throw new Error(`zip の中に使えない名前があります: ${name}`)
  return out
}

/** zip を dest に展開する。展開したファイルの、dest からの相対パス（/ 区切り）を返す */
export async function unzip(zip: string, dest: string): Promise<string[]> {
  const fd = openSync(zip, 'r')
  let entries: Entry[]
  const starts = new Map<Entry, number>()
  try {
    entries = readEntries(fd)
    for (const en of entries) {
      if (en.name.endsWith('/')) continue
      const local = readAt(fd, en.localOffset, 30)
      if (local.readUInt32LE(0) !== 0x04034b50) throw new Error(`zip の中身が壊れています: ${en.name}`)
      starts.set(en, en.localOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28))
    }
  } finally {
    closeSync(fd)
  }
  mkdirSync(dest, { recursive: true })
  const files: string[] = []
  for (const en of entries) {
    const out = safeJoin(dest, en.name)
    if (en.name.endsWith('/')) {
      mkdirSync(out, { recursive: true })
      continue
    }
    if (en.flags & 0x1) throw new Error(`暗号化した zip は展開できません: ${en.name}`)
    if (en.method !== 0 && en.method !== 8) throw new Error(`この圧縮の形式（${en.method}）は展開できません: ${en.name}`)
    mkdirSync(dirname(out), { recursive: true })
    let crc = 0
    let size = 0
    const check = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        crc = crc32(chunk, crc)
        size += chunk.length
        cb(null, chunk)
      },
    })
    const start = starts.get(en)!
    if (en.compressedSize === 0) {
      // 空のファイル（読む範囲がない）
      writeFileSync(out, '')
    } else if (en.method === 8) {
      const input = createReadStream(zip, { start, end: start + en.compressedSize - 1 })
      await pipeline(input, createInflateRaw(), check, createWriteStream(out))
    } else {
      const input = createReadStream(zip, { start, end: start + en.compressedSize - 1 })
      await pipeline(input, check, createWriteStream(out))
    }
    if (size !== en.size) throw new Error(`大きさが合いません: ${en.name}`)
    if (crc >>> 0 !== en.crc >>> 0) throw new Error(`CRC が合いません（zip が壊れています）: ${en.name}`)
    files.push(join(...en.name.replace(/\\/g, '/').split('/').filter(Boolean)).split(sep).join('/'))
  }
  return files
}

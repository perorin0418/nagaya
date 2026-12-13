import { spawn, type ChildProcess } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateRawSync, crc32 } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import * as nodeFs from 'node:fs'
import { realFs } from '../src/main/realFs'
import { cleanupOldFiles, OLD_SUFFIX } from '../src/main/selfReplace'
import { safeJoin, unzip } from '../src/main/unzip'

// テスト自身のファイルの読み書きも asar の扱いのない fs で行う（Electron の中で app.asar を作り、読むため）
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = realFs()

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

describe('realFs（asar の扱いのない fs）', () => {
  it('Electron の中では original-fs、外では node:fs', () => {
    if (process.versions.electron) expect(realFs()).not.toBe(nodeFs)
    else expect(realFs()).toBe(nodeFs)
  })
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

const put = (base: string, rel: string, text: string): void => {
  mkdirSync(join(base, rel, '..'), { recursive: true })
  writeFileSync(join(base, rel), text)
}

describe('cleanupOldFiles（退けた古いファイルの後始末）', () => {
  it('下のフォルダーまで .nagaya-old を消す', () => {
    const dest = join(dir, 'dest')
    put(dest, 'a.exe' + OLD_SUFFIX, 'old')
    put(dest, 'resources/app.asar' + OLD_SUFFIX, 'old')
    put(dest, 'resources/app.asar', 'keep')
    expect(cleanupOldFiles(dest)).toBe(2)
    expect(existsSync(join(dest, 'a.exe' + OLD_SUFFIX))).toBe(false)
    expect(readFileSync(join(dest, 'resources', 'app.asar'), 'utf8')).toBe('keep')
  })
})

/**
 * 更新役（src/main/updateHelper.cjs）を、本物のプロセスとして動かす。
 * process.execPath で動かすので、npm test では Node、npm run test:electron では Electron（Node として）で動く
 */
describe('updateHelper（nagaya が終わってから置き換える更新役）', () => {
  const helper = join(__dirname, '..', 'src', 'main', 'updateHelper.cjs')

  /** しばらく動いて終わるプロセス（終わるのを待たれる nagaya の代わり） */
  function fakeParent(ms: number): ChildProcess {
    return spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' })
  }

  /** 起動されたら、ELECTRON_RUN_AS_NODE の値を書くだけの「nagaya」 */
  function fakeExe(): { exe: string; marker: string } {
    const marker = join(dir, 'launched.txt')
    const exe = join(dir, 'fake-nagaya.sh')
    writeFileSync(exe, `#!/bin/sh\necho "launched ELECTRON_RUN_AS_NODE=$ELECTRON_RUN_AS_NODE" > '${marker}'\n`)
    chmodSync(exe, 0o755)
    return { exe, marker }
  }

  function runHelper(args: Record<string, unknown>): Promise<number | null> {
    const argsFile = join(dir, 'args.json')
    writeFileSync(argsFile, JSON.stringify(args))
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [helper, argsFile], { stdio: 'ignore' })
      child.on('exit', (code) => resolve(code))
    })
  }

  async function waitFor(file: string, ms = 5000): Promise<void> {
    const until = Date.now() + ms
    while (!existsSync(file) && Date.now() < until) await new Promise((r) => setTimeout(r, 50))
  }

  function setup() {
    const src = join(dir, 'src')
    const dest = join(dir, 'dest')
    put(src, 'nagaya-tray.exe', 'exe-v2')
    put(src, 'resources/app.asar', 'asar-v2')
    put(src, 'same.dll', 'same')
    put(src, 'new.txt', 'new')
    put(dest, 'nagaya-tray.exe', 'exe-v1')
    put(dest, 'resources/app.asar', 'asar-v1')
    put(dest, 'same.dll', 'same')
    put(dest, 'mine.txt', 'mine')
    const { exe, marker } = fakeExe()
    return {
      src,
      dest,
      exe,
      marker,
      args: {
        src,
        dest,
        exe,
        files: ['nagaya-tray.exe', 'resources/app.asar', 'same.dll', 'new.txt'],
        resultFile: join(dir, 'result.txt'),
        logFile: join(dir, 'nagaya-tray.log'),
        startedFile: join(dir, 'started'),
        version: '9.9.9',
      },
    }
  }

  it('動き始めた印を出し、nagaya が終わるのを待ってから置き換え、nagaya を起動する', async () => {
    const t = setup()
    const parent = fakeParent(1500)
    const started = Date.now()
    const code = await runHelper({ ...t.args, parentPid: parent.pid })
    expect(code).toBe(0)
    expect(Date.now() - started).toBeGreaterThanOrEqual(1000) // 待ってから置き換えた
    expect(existsSync(t.args.startedFile)).toBe(true)
    expect(readFileSync(t.args.resultFile, 'utf8')).toBe('ok 9.9.9')
    expect(readFileSync(join(t.dest, 'nagaya-tray.exe'), 'utf8')).toBe('exe-v2')
    expect(readFileSync(join(t.dest, 'resources', 'app.asar'), 'utf8')).toBe('asar-v2')
    expect(readFileSync(join(t.dest, 'new.txt'), 'utf8')).toBe('new')
    expect(readFileSync(join(t.dest, 'mine.txt'), 'utf8')).toBe('mine')
    // 退けた古いファイルは消してある
    expect(existsSync(join(t.dest, 'nagaya-tray.exe' + OLD_SUFFIX))).toBe(false)
    expect(existsSync(join(t.dest, 'resources', 'app.asar' + OLD_SUFFIX))).toBe(false)
    // Node として動かす印を外して起動した
    await waitFor(t.marker)
    expect(readFileSync(t.marker, 'utf8').trim()).toBe('launched ELECTRON_RUN_AS_NODE=')
    const log = readFileSync(t.args.logFile, 'utf8')
    expect(log).toContain('[update-helper] 動き始めました')
    expect(log).toContain('置き換えました: resources/app.asar')
    expect(log).toContain('9.9.9 を入れました')
    expect(log).toContain('nagaya を起動しました')
  }, 15_000)

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('使われていて置き換えられない間は、待ってやり直す', async () => {
    const t = setup()
    // resources を書き込めなくして、app.asar の名前を変えられないようにする（Windows で開いたままの app.asar の代わり）
    chmodSync(join(t.dest, 'resources'), 0o555)
    setTimeout(() => chmodSync(join(t.dest, 'resources'), 0o755), 1500)
    const code = await runHelper({ ...t.args, parentPid: 999999 })
    expect(code).toBe(0)
    expect(readFileSync(t.args.resultFile, 'utf8')).toBe('ok 9.9.9')
    expect(readFileSync(join(t.dest, 'resources', 'app.asar'), 'utf8')).toBe('asar-v2')
    expect(readFileSync(t.args.logFile, 'utf8')).toMatch(/resources\/app\.asar の名前を変えられませんでした: EACCES。待ってやり直します/)
  }, 15_000)

  it('置き換えに失敗したら元に戻し、理由を書いて、元の版の nagaya を起動する', async () => {
    const t = setup()
    // src にないファイルを置こうとして失敗させる
    const code = await runHelper({ ...t.args, parentPid: 999999, files: ['nagaya-tray.exe', 'missing.dll'] })
    expect(code).toBe(0)
    expect(readFileSync(t.args.resultFile, 'utf8')).toMatch(/^error missing\.dll を置けませんでした（ENOENT/)
    expect(readFileSync(join(t.dest, 'nagaya-tray.exe'), 'utf8')).toBe('exe-v1')
    expect(existsSync(join(t.dest, 'nagaya-tray.exe' + OLD_SUFFIX))).toBe(false)
    await waitFor(t.marker)
    expect(existsSync(t.marker)).toBe(true)
    expect(readFileSync(t.args.logFile, 'utf8')).toMatch(/置き換えに失敗しました。置き換えた \d+ ファイルを元に戻します/)
  }, 15_000)
})

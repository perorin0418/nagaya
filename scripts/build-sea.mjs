#!/usr/bin/env node
// nagaya-service・nagaya-cli を、1 つの実行ファイルにする（Node の単一実行ファイル（SEA）の仕組み）。
// 先に vite build --config vite.sea.config.mts --mode <service|cli> で、束ねたプログラムを作っておく。
//
//   node scripts/build-sea.mjs service
//     Node の公式の Linux 用（LTS）に、束ねたプログラム・node-pty のビルド済みの部品（glibc 2.28 向け）・判定ルール・
//     ブラウザ用の画面（dist-web。ローカル接続で配る。先に npm run build:web で作っておく）・
//     読み上げの音声を MP3 にする小さな ffmpeg（無ければ scripts/build-ffmpeg.mjs で作る）を埋め込む。
//     出力: dist-service/nagaya-service-<版>-linux-x64
//   node scripts/build-sea.mjs cli
//     Node の公式の Linux 用と Windows 用に、束ねたプログラムだけを埋め込む（node-pty も判定ルールも要らない）。
//     出力: dist-cli/nagaya-cli-<版>-linux-x64、dist-cli/nagaya-cli-<版>-win-x64.exe（と、nagaya-tray に入れる nagaya-cli.exe）
//   node scripts/build-sea.mjs box
//     宅配ボックスのコマンド。Node の公式の Linux 用と Windows 用に、束ねたプログラムだけを埋め込む。
//     Windows 用は、nagaya-box.exe を 1 つ入れた zip にする（コマンドの名前を nagaya-box.exe にそろえるため）。
//     出力: dist-box/nagaya-box-<版>-linux-x64、dist-box/nagaya-box-<版>-win-x64.zip
//   node scripts/build-sea.mjs oya
//     大家デーモン（docs/oya.md）。cli と同じく、Linux 用と Windows 用に束ねたプログラムだけを埋め込む。
//     出力: dist-oya/nagaya-oya-<版>-linux-x64、dist-oya/nagaya-oya-<版>-win-x64.exe（と、nagaya-tray に入れる nagaya-oya.exe）
//
//   --arch <x64|arm64>  Linux 用の CPU（既定は x64）。arm64 のときは Linux 用だけを作る（Windows 用は作らない）
//     出力: dist-<service|cli|box|oya>/nagaya-<service|cli|box|oya>-<版>-linux-arm64
//
// 埋め込みのもとは、埋め込む先と同じ版の Node（ビルドする機械の CPU 用の Linux 用）で作る。コードキャッシュと
// スナップショットを使わないので、Windows 用にも、CPU の違う Linux 用にも使える（x64 の Linux で arm64 用を作れる）。
import { createHash } from 'node:crypto'
import { crc32, deflateRawSync } from 'node:zlib'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 埋め込む Node の系列（この系列の最新の LTS を使う） */
const NODE_MAJOR = 24
const POSTJECT = 'postject@1.0.0-alpha.6'
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
// 試すためのパッケージ（scripts/build-update-test.mjs --service）は、版だけを変えて作る
if (process.env.NAGAYA_BUILD_VERSION) pkg.version = process.env.NAGAYA_BUILD_VERSION
const target = process.argv[2]
if (target !== 'service' && target !== 'cli' && target !== 'box' && target !== 'oya') {
  console.error('使い方: node scripts/build-sea.mjs <service|cli|box|oya>')
  process.exit(2)
}
const ARCHES = ['x64', 'arm64']
const archArg = process.argv.indexOf('--arch')
const arch = archArg >= 0 ? process.argv[archArg + 1] : 'x64'
if (!ARCHES.includes(arch)) {
  console.error(`--arch は x64 か arm64 にしてください: ${arch}`)
  process.exit(2)
}
if (process.platform !== 'linux' || !ARCHES.includes(process.arch)) {
  console.error('Linux（x64 か arm64）で動かしてください')
  process.exit(1)
}
const name = `nagaya-${target}`
const out = join(root, `dist-${target}`)

/** ダウンロードして、公式のハッシュと合うか確かめる */
async function download(base, file) {
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text()
  const want = sums.split('\n').find((l) => l.endsWith(`  ${file}`))?.split(' ')[0]
  const buf = Buffer.from(await (await fetch(`${base}/${file}`)).arrayBuffer())
  const got = createHash('sha256').update(buf).digest('hex')
  if (!want || want !== got) throw new Error(`${file} のハッシュが合いません`)
  return buf
}

async function latestLts() {
  const index = await (await fetch('https://nodejs.org/dist/index.json')).json()
  const rel = index.find((r) => r.version.startsWith(`v${NODE_MAJOR}.`) && r.lts)
  if (!rel) throw new Error(`Node ${NODE_MAJOR} の LTS が見つかりません`)
  return rel.version
}

/** Node の公式の Linux 用（bin/node） */
async function linuxNode(version, cpu) {
  const node = join(cache, `node-${version}-linux-${cpu}`, 'bin', 'node')
  if (existsSync(node)) return node
  mkdirSync(cache, { recursive: true })
  const file = `node-${version}-linux-${cpu}.tar.xz`
  console.log(`Node ${version}（Linux ${cpu} 用）をダウンロードします…`)
  const tar = join(cache, file)
  writeFileSync(tar, await download(`https://nodejs.org/dist/${version}`, file))
  execFileSync('tar', ['-xJf', tar, '-C', cache])
  return node
}

/** Node の公式の Windows 用（node.exe） */
async function winNode(version) {
  const exe = join(cache, `node-${version}-win-x64.exe`)
  if (existsSync(exe)) return exe
  mkdirSync(cache, { recursive: true })
  console.log(`Node ${version}（Windows 用）をダウンロードします…`)
  writeFileSync(exe, await download(`https://nodejs.org/dist/${version}`, 'win-x64/node.exe'))
  return exe
}

/** 埋め込みのもとを作り、Node の実行ファイルの写しに埋め込む */
function inject(node, base, dest, assets) {
  const cfg = join(out, 'sea-config.json')
  const blob = join(out, 'sea-prep.blob')
  writeFileSync(
    cfg,
    JSON.stringify(
      {
        main: join(out, `${name}.cjs`),
        output: blob,
        disableExperimentalSEAWarning: true,
        useCodeCache: false,
        useSnapshot: false,
        ...(assets ? { assets } : {}),
      },
      null,
      2,
    ),
  )
  execFileSync(node, ['--experimental-sea-config', cfg], { stdio: 'inherit' })
  copyFileSync(base, dest)
  chmodSync(dest, 0o755)
  // Windows 用は、埋め込むと Node の署名が合わなくなる（署名のない実行ファイルになる）
  execFileSync('npx', ['--yes', POSTJECT, dest, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', FUSE], { stdio: 'inherit' })
}

/** ファイル 1 つだけの zip を作る（deflate。ZIP64 は使わないので 4 GiB 未満のファイルだけ） */
function zipOne(fileName, data) {
  const nameBuf = Buffer.from(fileName, 'utf8')
  const body = deflateRawSync(data, { level: 9 })
  const crc = crc32(data)
  // 時刻は 1980-01-01 00:00（DOS 形式の最小値。作るたびに中身が変わらないように）
  const time = 0
  const date = (0 << 9) | (1 << 5) | 1
  const local = Buffer.alloc(30)
  local.writeUInt32LE(0x04034b50, 0)
  local.writeUInt16LE(20, 4) // 展開に要る版
  local.writeUInt16LE(0x0800, 6) // 名前は UTF-8
  local.writeUInt16LE(8, 8) // deflate
  local.writeUInt16LE(time, 10)
  local.writeUInt16LE(date, 12)
  local.writeUInt32LE(crc, 14)
  local.writeUInt32LE(body.length, 18)
  local.writeUInt32LE(data.length, 22)
  local.writeUInt16LE(nameBuf.length, 26)
  local.writeUInt16LE(0, 28)
  const central = Buffer.alloc(46)
  central.writeUInt32LE(0x02014b50, 0)
  central.writeUInt16LE(20, 4) // 作った版
  central.writeUInt16LE(20, 6)
  central.writeUInt16LE(0x0800, 8)
  central.writeUInt16LE(8, 10)
  central.writeUInt16LE(time, 12)
  central.writeUInt16LE(date, 14)
  central.writeUInt32LE(crc, 16)
  central.writeUInt32LE(body.length, 20)
  central.writeUInt32LE(data.length, 24)
  central.writeUInt16LE(nameBuf.length, 28)
  central.writeUInt32LE(0, 42) // ローカルヘッダーの位置
  const centralOffset = local.length + nameBuf.length + body.length
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(1, 8)
  end.writeUInt16LE(1, 10)
  end.writeUInt32LE(central.length + nameBuf.length, 12)
  end.writeUInt32LE(centralOffset, 16)
  return Buffer.concat([local, nameBuf, body, central, nameBuf, end])
}

const version = await latestLts()
/** 埋め込みのもとを作る Node（この機械で動くもの） */
const node = await linuxNode(version, process.arch)
/** 埋め込む先の Linux 用の Node */
const base = arch === process.arch ? node : await linuxNode(version, arch)

if (target === 'service') {
  // node-pty の部品（glibc 2.28 向け）と、判定ルール
  const pty = join(root, 'build', 'native', `linux-${arch}`, 'pty.node')
  if (!existsSync(pty)) execFileSync('node', [join(root, 'scripts', 'build-pty-linux.mjs'), '--arch', arch], { stdio: 'inherit' })
  const rules = readdirSync(join(root, 'rules'))
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ name: f, content: readFileSync(join(root, 'rules', f), 'utf8') }))
  writeFileSync(join(out, 'rules.json'), JSON.stringify(rules))
  // ブラウザ用の画面（パスは / で始める）
  const webDir = join(root, 'dist-web')
  if (!existsSync(join(webDir, 'index.html'))) throw new Error('dist-web がありません。先に npm run build:web を実行してください')
  const web = []
  const walk = (dir, prefix) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name), `${prefix}/${e.name}`)
      else if (e.isFile() && !e.name.endsWith('.map')) web.push({ path: `${prefix}/${e.name}`, base64: readFileSync(join(dir, e.name)).toString('base64') })
    }
  }
  walk(webDir, '')
  writeFileSync(join(out, 'web.json'), JSON.stringify(web))
  // 読み上げの音声を MP3 にする ffmpeg と、そのライセンスの文
  const ffmpeg = join(root, 'build', 'native', `linux-${arch}`, 'ffmpeg')
  execFileSync('node', [join(root, 'scripts', 'build-ffmpeg.mjs'), '--target', `linux-${arch}`, '--if-missing'], { stdio: 'inherit' })
  const exe = join(out, `${name}-${pkg.version}-linux-${arch}`)
  inject(node, base, exe, {
    'pty.node': pty,
    'rules.json': join(out, 'rules.json'),
    'web.json': join(out, 'web.json'),
    ffmpeg,
    'FFMPEG-LICENSE.txt': join(dirname(ffmpeg), 'FFMPEG-LICENSE.txt'),
  })
  console.log(`作りました: dist-service/${exe.split('/').pop()}（Node ${version}・glibc 2.28 以上の Linux ${arch}）`)
} else if (arch !== 'x64') {
  // Windows 用は x64 だけなので、Linux 用だけを作る
  const linux = join(out, `${name}-${pkg.version}-linux-${arch}`)
  inject(node, base, linux)
  console.log(`作りました: dist-${target}/${linux.split('/').pop()}（Node ${version}）`)
} else if (target === 'box') {
  const linux = join(out, `${name}-${pkg.version}-linux-x64`)
  inject(node, base, linux)
  const exe = join(out, `${name}.exe`)
  inject(node, await winNode(version), exe)
  const zip = join(out, `${name}-${pkg.version}-win-x64.zip`)
  writeFileSync(zip, zipOne(`${name}.exe`, readFileSync(exe)))
  console.log(`作りました: dist-box/${linux.split('/').pop()}・${zip.split('/').pop()}（Node ${version}）`)
} else {
  const linux = join(out, `${name}-${pkg.version}-linux-x64`)
  inject(node, base, linux)
  const win = join(out, `${name}-${pkg.version}-win-x64.exe`)
  inject(node, await winNode(version), win)
  // nagaya-cli と大家デーモンは nagaya-tray の zip に入れる（electron-builder.yml の win.extraFiles が、版のない名前で読む）
  copyFileSync(win, join(out, `${name}.exe`))
  console.log(`作りました: dist-${target}/${linux.split('/').pop()}・${win.split('/').pop()}（Node ${version}）`)
}

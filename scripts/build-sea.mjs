#!/usr/bin/env node
// nagaya-service・nagaya-cli を、1 つの実行ファイルにする（Node の単一実行ファイル（SEA）の仕組み）。
// 先に vite build --config vite.sea.config.mts --mode <service|cli> で、束ねたプログラムを作っておく。
//
//   node scripts/build-sea.mjs service
//     Node の公式の Linux 用（LTS）に、束ねたプログラム・node-pty のビルド済みの部品（glibc 2.28 向け）・判定ルール・
//     ブラウザ用の画面（dist-web。ローカル接続で配る。先に npm run build:web で作っておく）を埋め込む。
//     出力: dist-service/nagaya-service-<版>-linux-x64
//   node scripts/build-sea.mjs cli
//     Node の公式の Linux 用と Windows 用に、束ねたプログラムだけを埋め込む（node-pty も判定ルールも要らない）。
//     出力: dist-cli/nagaya-cli-<版>-linux-x64、dist-cli/nagaya-cli-<版>-win-x64.exe
//   node scripts/build-sea.mjs box
//     宅配ボックスのコマンド（koya のコンテナの中で使う）。Node の公式の Linux 用に、束ねたプログラムだけを埋め込む。
//     出力: dist-box/nagaya-box-<版>-linux-x64（Node があるコンテナなら、dist-box/nagaya-box.cjs をそのまま node で動かしてもよい）
//
// 埋め込みのもとは、埋め込む先と同じ版の Node（Linux 用）で作る。コードキャッシュとスナップショットを使わないので、
// Windows 用にも使える。
import { createHash } from 'node:crypto'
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
const target = process.argv[2]
if (target !== 'service' && target !== 'cli' && target !== 'box') {
  console.error('使い方: node scripts/build-sea.mjs <service|cli|box>')
  process.exit(2)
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
async function linuxNode(version) {
  const node = join(cache, `node-${version}-linux-x64`, 'bin', 'node')
  if (existsSync(node)) return node
  mkdirSync(cache, { recursive: true })
  const file = `node-${version}-linux-x64.tar.xz`
  console.log(`Node ${version}（Linux 用）をダウンロードします…`)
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

const version = await latestLts()
const node = await linuxNode(version)

if (target === 'service') {
  // node-pty の部品（glibc 2.28 向け）と、判定ルール
  const pty = join(root, 'build', 'native', 'linux-x64', 'pty.node')
  if (!existsSync(pty)) execFileSync('node', [join(root, 'scripts', 'build-pty-linux.mjs')], { stdio: 'inherit' })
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
  const exe = join(out, `${name}-${pkg.version}-linux-x64`)
  inject(node, node, exe, { 'pty.node': pty, 'rules.json': join(out, 'rules.json'), 'web.json': join(out, 'web.json') })
  console.log(`作りました: dist-service/${exe.split('/').pop()}（Node ${version}・glibc 2.28 以上の Linux x64）`)
} else if (target === 'box') {
  const linux = join(out, `${name}-${pkg.version}-linux-x64`)
  inject(node, node, linux)
  console.log(`作りました: dist-box/${linux.split('/').pop()}（Node ${version}）`)
} else {
  const linux = join(out, `${name}-${pkg.version}-linux-x64`)
  inject(node, node, linux)
  const win = join(out, `${name}-${pkg.version}-win-x64.exe`)
  inject(node, await winNode(version), win)
  console.log(`作りました: dist-cli/${linux.split('/').pop()}・${win.split('/').pop()}（Node ${version}）`)
}

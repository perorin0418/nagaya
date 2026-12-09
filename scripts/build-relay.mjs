#!/usr/bin/env node
// 中継機のコマンド版を、1 つの実行ファイルにする（vite build --config vite.relay.config.mts の後に動かす）。
// Node の公式の Linux 用（LTS）をダウンロードし、Node の単一実行ファイル（SEA）の仕組みで、
// 束ねたプログラム・node-pty のビルド済みの部品（glibc 2.28 向け）・判定ルールを埋め込む。
//   出力: dist-relay/nagaya-relay-<版>-linux-x64（これ 1 つを置けば動く）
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
const out = join(root, 'dist-relay')
const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))

// 1. node-pty の部品（glibc 2.28 向け）
const pty = join(root, 'build', 'native', 'linux-x64', 'pty.node')
if (!existsSync(pty)) execFileSync('node', [join(root, 'scripts', 'build-pty-linux.mjs')], { stdio: 'inherit' })

// 2. Node の公式の Linux 用をダウンロードする（確かめてから使う）
async function officialNode() {
  const index = await (await fetch('https://nodejs.org/dist/index.json')).json()
  const rel = index.find((r) => r.version.startsWith(`v${NODE_MAJOR}.`) && r.lts)
  if (!rel) throw new Error(`Node ${NODE_MAJOR} の LTS が見つかりません`)
  const dir = join(cache, `node-${rel.version}-linux-x64`)
  const node = join(dir, 'bin', 'node')
  if (existsSync(node)) return { node, version: rel.version }
  mkdirSync(cache, { recursive: true })
  const name = `node-${rel.version}-linux-x64.tar.xz`
  const base = `https://nodejs.org/dist/${rel.version}`
  console.log(`Node ${rel.version} をダウンロードします…`)
  const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text()
  const want = sums.split('\n').find((l) => l.endsWith(`  ${name}`))?.split(' ')[0]
  const buf = Buffer.from(await (await fetch(`${base}/${name}`)).arrayBuffer())
  const got = createHash('sha256').update(buf).digest('hex')
  if (!want || want !== got) throw new Error(`${name} のハッシュが合いません`)
  const tar = join(cache, name)
  writeFileSync(tar, buf)
  execFileSync('tar', ['-xJf', tar, '-C', cache])
  return { node, version: rel.version }
}
const { node, version: nodeVersion } = await officialNode()

// 3. 埋め込むもの
const rules = readdirSync(join(root, 'rules'))
  .filter((f) => f.endsWith('.json'))
  .map((name) => ({ name, content: readFileSync(join(root, 'rules', name), 'utf8') }))
writeFileSync(join(out, 'rules.json'), JSON.stringify(rules))
writeFileSync(
  join(out, 'sea-config.json'),
  JSON.stringify(
    {
      main: join(out, 'nagaya-relay.cjs'),
      output: join(out, 'sea-prep.blob'),
      disableExperimentalSEAWarning: true,
      useCodeCache: false,
      useSnapshot: false,
      assets: { 'pty.node': pty, 'rules.json': join(out, 'rules.json') },
    },
    null,
    2,
  ),
)
// 埋め込みのもとは、埋め込む先と同じ Node で作る
execFileSync(node, ['--experimental-sea-config', join(out, 'sea-config.json')], { stdio: 'inherit' })

// 4. Node の実行ファイルに埋め込む
const exe = join(out, `nagaya-relay-${pkg.version}-linux-x64`)
copyFileSync(node, exe)
chmodSync(exe, 0o755)
execFileSync('npx', ['--yes', POSTJECT, exe, 'NODE_SEA_BLOB', join(out, 'sea-prep.blob'), '--sentinel-fuse', FUSE], { stdio: 'inherit' })
console.log(`作りました: dist-relay/${exe.split('/').pop()}（Node ${nodeVersion}・glibc 2.28 以上の Linux x64）`)

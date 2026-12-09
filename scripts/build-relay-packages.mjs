#!/usr/bin/env node
// 中継機のコマンド版の rpm と deb を作る（先に npm run build:relay で実行ファイルを作っておく）。
//   出力: dist-relay/nagaya-relay-<版>-1.x86_64.rpm、dist-relay/nagaya-relay_<版>-1_amd64.deb
// 作る道具は nfpm（Go 製）。なければ go install で ~/.cache/nagaya-build/ に入れる（Go が要る）
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const NFPM = 'github.com/goreleaser/nfpm/v2/cmd/nfpm@latest'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const exe = join(root, 'dist-relay', `nagaya-relay-${pkg.version}-linux-x64`)
if (!existsSync(exe)) {
  console.error(`先に npm run build:relay で ${exe} を作ってください`)
  process.exit(1)
}

const gobin = join(cache, 'gobin')
const nfpm = join(gobin, 'nfpm')
if (!existsSync(nfpm)) {
  console.log('nfpm を入れます（go install）…')
  execFileSync('go', ['install', NFPM], { stdio: 'inherit', env: { ...process.env, GOBIN: gobin } })
}

// 版と実行ファイルの場所を埋めた設定を作る（nfpm はファイルの場所の中の環境変数を展開しないため）
const config = join(root, 'dist-relay', 'nfpm.yaml')
writeFileSync(
  config,
  readFileSync(join(root, 'packaging', 'relay', 'nfpm.yaml'), 'utf8')
    .replaceAll('${NAGAYA_VERSION}', pkg.version)
    .replaceAll('${NAGAYA_EXE}', exe),
)
for (const packager of ['rpm', 'deb']) {
  execFileSync(nfpm, ['package', '--config', config, '--packager', packager, '--target', 'dist-relay/'], { cwd: root, stdio: 'inherit' })
}

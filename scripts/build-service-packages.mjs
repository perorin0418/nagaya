#!/usr/bin/env node
// nagaya-service の rpm と deb を作る（nagaya-cli も入れる。先に npm run build:service と npm run build:cli で実行ファイルを作っておく）。
//   出力: dist-service/nagaya-service-<版>-1.x86_64.rpm、dist-service/nagaya-service_<版>-1_amd64.deb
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
// 試すためのパッケージ（scripts/build-update-test.mjs --service）は、版だけを変えて作る
if (process.env.NAGAYA_BUILD_VERSION) pkg.version = process.env.NAGAYA_BUILD_VERSION
const exe = join(root, 'dist-service', `nagaya-service-${pkg.version}-linux-x64`)
const cli = join(root, 'dist-cli', `nagaya-cli-${pkg.version}-linux-x64`)
for (const [f, cmd] of [
  [exe, 'build:service'],
  [cli, 'build:cli'],
]) {
  if (!existsSync(f)) {
    console.error(`先に npm run ${cmd} で ${f} を作ってください`)
    process.exit(1)
  }
}

const gobin = join(cache, 'gobin')
const nfpm = join(gobin, 'nfpm')
if (!existsSync(nfpm)) {
  console.log('nfpm を入れます（go install）…')
  execFileSync('go', ['install', NFPM], { stdio: 'inherit', env: { ...process.env, GOBIN: gobin } })
}

// 版と実行ファイルの場所を埋めた設定を作る（nfpm はファイルの場所の中の環境変数を展開しないため）
const config = join(root, 'dist-service', 'nfpm.yaml')
writeFileSync(
  config,
  readFileSync(join(root, 'packaging', 'service', 'nfpm.yaml'), 'utf8')
    .replaceAll('${NAGAYA_VERSION}', pkg.version)
    .replaceAll('${NAGAYA_EXE}', exe)
    .replaceAll('${NAGAYA_CLI}', cli),
)
for (const packager of ['rpm', 'deb']) {
  execFileSync(nfpm, ['package', '--config', config, '--packager', packager, '--target', 'dist-service/'], { cwd: root, stdio: 'inherit' })
}

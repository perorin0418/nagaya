#!/usr/bin/env node
// nagaya-service の rpm と deb を作る（nagaya-cli も入れる。先に npm run build:service と npm run build:cli で実行ファイルを作っておく）。
//   --arch <x64|arm64>  CPU（既定は x64。先に同じ --arch で実行ファイルを作っておく）
//   出力: x64   dist-service/nagaya-service-<版>-1.x86_64.rpm、dist-service/nagaya-service_<版>-1_amd64.deb
//         arm64 dist-service/nagaya-service-<版>-1.aarch64.rpm、dist-service/nagaya-service_<版>-1_arm64.deb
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
/** Node の CPU の名前 → nfpm の CPU の名前（Go の名前。rpm では x86_64・aarch64、deb では amd64・arm64 になる） */
const NFPM_ARCH = { x64: 'amd64', arm64: 'arm64' }
const archArg = process.argv.indexOf('--arch')
const arch = archArg >= 0 ? process.argv[archArg + 1] : 'x64'
if (!NFPM_ARCH[arch]) {
  console.error(`--arch は x64 か arm64 にしてください: ${arch}`)
  process.exit(2)
}
const exe = join(root, 'dist-service', `nagaya-service-${pkg.version}-linux-${arch}`)
const cli = join(root, 'dist-cli', `nagaya-cli-${pkg.version}-linux-${arch}`)
const oya = join(root, 'dist-oya', `nagaya-oya-${pkg.version}-linux-${arch}`)
/** nagaya-service に埋め込んだ ffmpeg のライセンスの文（build:service が scripts/build-ffmpeg.mjs で作る） */
const ffmpegLicense = join(root, 'build', 'native', `linux-${arch}`, 'FFMPEG-LICENSE.txt')
for (const [f, cmd] of [
  [exe, 'build:service'],
  [cli, 'build:cli'],
  [oya, 'build:oya'],
  [ffmpegLicense, 'build:service'],
]) {
  if (!existsSync(f)) {
    console.error(`先に npm run ${cmd}${arch === 'x64' ? '' : ` -- --arch ${arch}`} で ${f} を作ってください`)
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
const config = join(root, 'dist-service', arch === 'x64' ? 'nfpm.yaml' : `nfpm-${arch}.yaml`)
writeFileSync(
  config,
  readFileSync(join(root, 'packaging', 'service', 'nfpm.yaml'), 'utf8')
    .replaceAll('${NAGAYA_VERSION}', pkg.version)
    .replaceAll('${NAGAYA_ARCH}', NFPM_ARCH[arch])
    .replaceAll('${NAGAYA_EXE}', exe)
    .replaceAll('${NAGAYA_CLI}', cli)
    .replaceAll('${NAGAYA_OYA}', oya)
    .replaceAll('${NAGAYA_FFMPEG_LICENSE}', ffmpegLicense),
)
for (const packager of ['rpm', 'deb']) {
  execFileSync(nfpm, ['package', '--config', config, '--packager', packager, '--target', 'dist-service/'], { cwd: root, stdio: 'inherit' })
}

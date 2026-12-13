#!/usr/bin/env node
// 再起動して更新を試すためのものを作る（npm run build:update-test）。docs/release.md の手順で使う。
//
//   node scripts/build-update-test.mjs [版]             Windows 版の zip
//   node scripts/build-update-test.mjs --service [版]   nagaya-service の rpm と deb
//
// 今のコードを、版だけを変えて（既定は package.json の版のパッチを 1 つ上げたもの）作る。
//   出力: dist-update-test/nagaya-tray-<版>-win-x64.zip
//         dist-update-test/nagaya-service-<版>-1.x86_64.rpm・nagaya-service_<版>-1_amd64.deb
// Windows: zip を NAGAYA_UPDATE_ZIP に入れて今の版の nagaya を起動すると、GitHub ではなく、この zip を最新の版として扱う。
// Linux: rpm・deb を NAGAYA_UPDATE_PACKAGE に入れる（中継機と更新のユニットの両方。docs/release.md）。
// 先に npm run build:release（か npm run build:web）で dist-web を作っておく。
// どちらも dist-cli・dist-oya を作り直す（Windows 版の zip に nagaya-cli.exe・nagaya-oya.exe を入れ、rpm・deb に nagaya-cli・nagaya-oya を入れるため）。
// --service は dist-service も作り直す（版の違うものになるので、リリースの前に npm run build:release をやり直す）。
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const [maj, min, pat] = pkg.version.split('.').map(Number)
const service = process.argv.includes('--service')
const version = process.argv.slice(2).find((a) => !a.startsWith('--')) ?? `${maj}.${min}.${pat + 1}`
if (!/^\d+\.\d+\.\d+$/.test(version)) {
  console.error(`版は x.y.z の形にしてください: ${version}`)
  process.exit(2)
}
if (!existsSync(join(root, 'dist-web', 'index.html'))) {
  console.error('dist-web がありません。先に npm run build:release か npm run build:web を実行してください')
  process.exit(1)
}
const out = join(root, 'dist-update-test')
const run = (args, env = {}) => execFileSync('npx', args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })

if (service) {
  // 版は、束ねるとき（__NAGAYA_VERSION__）・実行ファイルの名前・パッケージの版のすべてで NAGAYA_BUILD_VERSION を使う
  const env = { NAGAYA_BUILD_VERSION: version }
  for (const target of ['service', 'cli', 'oya']) {
    run(['vite', 'build', '--config', 'vite.sea.config.mts', '--mode', target], env)
    execFileSync('node', ['scripts/build-sea.mjs', target], { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  }
  execFileSync('node', ['scripts/build-service-packages.mjs'], { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } })
  mkdirSync(out, { recursive: true })
  for (const name of [`nagaya-service-${version}-1.x86_64.rpm`, `nagaya-service_${version}-1_amd64.deb`]) {
    copyFileSync(join(root, 'dist-service', name), join(out, name))
    console.log(`作りました: ${join(out, name)}（版 ${version}。今の版は ${pkg.version}）`)
  }
  process.exit(0)
}

rmSync(join(out, 'win-unpacked'), { recursive: true, force: true })
// zip に入れる nagaya-cli.exe・nagaya-oya.exe（electron-builder.yml の win.extraFiles）
for (const target of ['cli', 'oya']) {
  run(['vite', 'build', '--config', 'vite.sea.config.mts', '--mode', target], { NAGAYA_BUILD_VERSION: version })
  execFileSync('node', ['scripts/build-sea.mjs', target], { cwd: root, stdio: 'inherit', env: { ...process.env, NAGAYA_BUILD_VERSION: version } })
}
run(['electron-vite', 'build'])
// 版（app.getVersion() が読む package.json の version と、zip の名前）だけを変える
run(['electron-builder', '--win', 'zip', '--x64', `-c.extraMetadata.version=${version}`, `-c.directories.output=${out}`])
const zip = join(out, `nagaya-tray-${version}-win-x64.zip`)
if (!existsSync(zip)) {
  console.error(`zip ができませんでした: ${zip}`)
  process.exit(1)
}
console.log(`作りました: ${zip}（版 ${version}。今の版は ${pkg.version}）`)

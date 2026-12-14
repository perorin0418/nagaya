#!/usr/bin/env node
// リリースに添付するものを、まとめてビルドする（npm run build:release）。
//
//   1. 依存を入れる（npm ci）。package-lock.json が前に入れたときと同じなら省く（--ci で必ず入れる）
//   2. ブラウザ用の画面（dist-web）を 1 回だけ作る（Windows 版と nagaya-service の両方が使う）
//   3. 次の 2 つを同時に進める（--serial なら順に）
//      - Windows: electron-vite build → electron-builder（dist/nagaya-tray-<版>-win-x64.zip）
//      - Linux など: nagaya-service → nagaya-cli（arm64）→ nagaya-box → nagaya-oya（arm64）→ rpm・deb（dist-service・dist-cli・dist-box・dist-oya）を、
//        x64 と arm64 のそれぞれで作る（Windows 用の nagaya-cli・nagaya-box・nagaya-oya は x64 だけ）
//   nagaya-cli と大家デーモン（nagaya-oya）の x64 は、Windows 版（nagaya-tray の zip に入れる）と rpm・deb の両方が使うので、2 の後に 1 回だけ作る
//        （同じ Node のキャッシュ（~/.cache/nagaya-build）を使うので、この中は順に進める）
//
// どれかが失敗したら、もう一方も止めて、終了コード 1 で終わる。各行の先頭に [win]・[linux] を付けて出す。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const forceCi = process.argv.includes('--ci')
const serial = process.argv.includes('--serial')
/** 前に npm ci したときの package-lock.json の SHA-256 */
const lockStamp = join(root, 'node_modules', '.nagaya-lock-sha256')

const running = new Set()
const started = Date.now()
const secs = (ms) => `${Math.round(ms / 1000)} 秒`

/** コマンドを動かす。出力の各行に label を付ける */
function run(label, cmd, args) {
  return new Promise((resolve, reject) => {
    const t = Date.now()
    console.log(`[${label}] $ ${cmd} ${args.join(' ')}`)
    const child = spawn(cmd, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: process.env })
    running.add(child)
    for (const stream of [child.stdout, child.stderr]) {
      let rest = ''
      stream.on('data', (chunk) => {
        const lines = (rest + chunk.toString()).split('\n')
        rest = lines.pop()
        for (const line of lines) console.log(`[${label}] ${line}`)
      })
      stream.on('end', () => rest && console.log(`[${label}] ${rest}`))
    }
    child.on('error', reject)
    child.on('close', (code, signal) => {
      running.delete(child)
      if (code === 0) {
        console.log(`[${label}] 終わりました（${secs(Date.now() - t)}）: ${cmd} ${args.join(' ')}`)
        resolve()
      } else reject(new Error(`[${label}] ${cmd} ${args.join(' ')} が失敗しました（${signal ?? `終了コード ${code}`}）`))
    })
  })
}

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')

async function installDeps() {
  const lock = sha256(join(root, 'package-lock.json'))
  const same = existsSync(join(root, 'node_modules', '.package-lock.json')) && existsSync(lockStamp) && readFileSync(lockStamp, 'utf8').trim() === lock
  if (same && !forceCi) {
    console.log('[deps] package-lock.json が前に入れたときと同じなので、npm ci を省きます（必ず入れるなら --ci）')
    return
  }
  rmSync(lockStamp, { force: true })
  await run('deps', 'npm', ['ci'])
  writeFileSync(lockStamp, `${lock}\n`)
}

async function windows() {
  // 読み上げの音声を MP3 にする ffmpeg（nagaya-tray.exe の横に置く）。作ってあれば作り直さない
  await run('win', 'node', ['scripts/build-ffmpeg.mjs', '--target', 'win-x64', '--if-missing'])
  await run('win', 'npx', ['electron-vite', 'build'])
  await run('win', 'npx', ['electron-builder', '--win', 'zip', '--x64'])
}

async function linux() {
  for (const target of ['service', 'box']) {
    await run('linux', 'npx', ['vite', 'build', '--config', 'vite.sea.config.mts', '--mode', target])
    for (const arch of ['x64', 'arm64']) await run('linux', 'node', ['scripts/build-sea.mjs', target, '--arch', arch])
  }
  for (const target of ['cli', 'oya']) await run('linux', 'node', ['scripts/build-sea.mjs', target, '--arch', 'arm64'])
  for (const arch of ['x64', 'arm64']) await run('linux', 'node', ['scripts/build-service-packages.mjs', '--arch', arch])
}

try {
  await installDeps()
  // 前の版のものが混ざらないように消す（dist-web は build:web が作り直す）
  for (const d of ['dist', 'dist-service', 'dist-cli', 'dist-box', 'dist-oya']) rmSync(join(root, d), { recursive: true, force: true })
  await run('web', 'npx', ['vite', 'build', '--config', 'vite.web.config.mts'])
  for (const target of ['cli', 'oya']) {
    await run(target, 'npx', ['vite', 'build', '--config', 'vite.sea.config.mts', '--mode', target])
    await run(target, 'node', ['scripts/build-sea.mjs', target, '--arch', 'x64'])
  }
  if (serial) {
    await windows()
    await linux()
  } else await Promise.all([windows(), linux()])
  console.log(`すべて終わりました（${secs(Date.now() - started)}）`)
} catch (e) {
  for (const child of running) child.kill('SIGTERM')
  console.error(e.message)
  process.exit(1)
}

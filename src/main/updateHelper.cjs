/*
 * 再起動して更新の「更新役」（Windows の zip 版）。nagaya が終わってから、nagaya のフォルダーのファイルを置き換える。
 *
 * nagaya（src/main/selfUpdate.ts）が、展開した新しい版の nagaya-tray.exe を Node として（ELECTRON_RUN_AS_NODE=1）起動し、
 * このスクリプトを動かす。Node として動くので app.asar は開かない。Node 組み込みのモジュールだけを使う（ほかのファイルに頼らない）。
 *
 *   node updateHelper.cjs <引数の JSON ファイル>
 *   引数: { parentPid, src, dest, exe, files, resultFile, logFile, startedFile, version }
 *
 * 1. 動き始めたら、ログに書き、startedFile を作る（nagaya はこれを見てから終わる。来なければ更新をやめる）
 * 2. nagaya（parentPid）が終わるのを待つ（最大 60 秒）
 * 3. files を src から dest に置き換える。古いファイルは「<名前>.nagaya-old」に退けてから置く。
 *    使われていて置き換えられない（EBUSY・EPERM・EACCES）ときは、待ってやり直す（最大 60 秒）。
 *    それでも失敗したら、置き換えたものを元に戻す
 * 4. 退けた「.nagaya-old」を消す
 * 5. 結果（ok <版> か error <理由>）を resultFile に書く
 * 6. 成功しても失敗しても、nagaya を起動する（失敗したときは元の版のまま）
 *
 * Electron の中（Node として動いていても）の fs は「.asar」をアーカイブとして扱うので、original-fs を使う。
 */
'use strict'
const nodeFs = require('fs')
const path = require('path')
const crypto = require('crypto')
const { spawn } = require('child_process')

const fs = process.versions.electron ? require('original-fs') : nodeFs
const OLD_SUFFIX = '.nagaya-old'
const RETRY_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'])

let logFile = null
function log(level, msg) {
  const line = `${new Date().toISOString()} ${level.padEnd(5)} [update-helper] ${String(msg).replace(/\r?\n/g, '\n    ')}\n`
  try {
    if (logFile) fs.appendFileSync(logFile, line, 'utf8')
    else process.stdout.write(line)
  } catch {
    process.stdout.write(line)
  }
}
const info = (m) => log('INFO', m)
const error = (m, e) => log('ERROR', e ? `${m}\n${e && e.stack ? e.stack : String(e)}` : m)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM' // 権限がなくても、いるにはいる
  }
}

/** 使われていて失敗する間は、待ってやり直す */
async function retry(what, fn, deadline) {
  let tries = 0
  for (;;) {
    try {
      return fn()
    } catch (e) {
      tries++
      if (!RETRY_CODES.has(e.code) || Date.now() > deadline) {
        const err = new Error(`${what}（${e.code || e.message}、${tries} 回試しました）`)
        err.cause = e
        throw err
      }
      if (tries === 1 || tries % 10 === 0) info(`${what}: ${e.code}。待ってやり直します（${tries} 回目）`)
      await sleep(500)
    }
  }
}

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
function sameContent(a, b) {
  try {
    return fs.statSync(a).size === fs.statSync(b).size && sha256(a) === sha256(b)
  } catch {
    return false
  }
}

async function replaceFiles(src, dest, files) {
  const done = []
  const deadline = Date.now() + 60_000
  let same = 0
  try {
    for (const rel of files) {
      const from = path.join(src, ...rel.split('/'))
      const target = path.join(dest, ...rel.split('/'))
      if (fs.existsSync(target) && sameContent(from, target)) {
        same++
        continue
      }
      fs.mkdirSync(path.dirname(target), { recursive: true })
      let old = null
      if (fs.existsSync(target)) {
        old = target + OLD_SUFFIX
        try {
          fs.rmSync(old, { force: true })
        } catch {
          old = `${target}.${Date.now()}${OLD_SUFFIX}`
        }
        await retry(`${rel} の名前を変えられませんでした`, () => fs.renameSync(target, old), deadline)
      }
      done.push({ target, old })
      await retry(`${rel} を置けませんでした`, () => fs.copyFileSync(from, target), deadline)
      info(`置き換えました: ${rel}${old ? '' : '（新しいファイル）'}`)
    }
  } catch (e) {
    error(`置き換えに失敗しました。置き換えた ${done.length} ファイルを元に戻します`, e)
    for (const { target, old } of done.reverse()) {
      try {
        fs.rmSync(target, { force: true })
        if (old) fs.renameSync(old, target)
      } catch (re) {
        error(`元に戻せませんでした: ${target}`, re)
      }
    }
    throw e
  }
  info(`置き換えが終わりました（置き換え ${done.length}、同じ中身で触らなかったもの ${same}）`)
}

function cleanupOld(dir) {
  let n = 0
  const walk = (d) => {
    let names
    try {
      names = fs.readdirSync(d, { withFileTypes: true })
    } catch {
      return
    }
    for (const x of names) {
      const p = path.join(d, x.name)
      if (x.isDirectory()) walk(p)
      else if (x.name.endsWith(OLD_SUFFIX)) {
        try {
          fs.rmSync(p, { force: true })
          n++
        } catch (e) {
          info(`退けた古いファイルを消せませんでした（次の起動で消します）: ${p}（${e.code}）`)
        }
      }
    }
  }
  walk(dir)
  if (n) info(`退けた古いファイルを ${n} 個消しました`)
}

/** nagaya を起動する（Node として動かす印は外す） */
function launch(exe, cwd) {
  return new Promise((resolve) => {
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    let child
    try {
      child = spawn(exe, [], { cwd, env, detached: true, stdio: 'ignore', windowsHide: false })
    } catch (e) {
      error(`nagaya を起動できませんでした: ${exe}`, e)
      return resolve(false)
    }
    child.once('error', (e) => {
      error(`nagaya を起動できませんでした: ${exe}`, e)
      resolve(false)
    })
    child.once('spawn', () => {
      info(`nagaya を起動しました（pid ${child.pid}）: ${exe}`)
      child.unref()
      resolve(true)
    })
  })
}

async function main() {
  const args = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'))
  logFile = args.logFile || null
  info(`動き始めました（pid ${process.pid}、${process.execPath}、Node ${process.versions.node}${process.versions.electron ? `、Electron ${process.versions.electron}` : ''}）`)
  fs.writeFileSync(args.startedFile, String(process.pid))

  info(`nagaya（pid ${args.parentPid}）が終わるのを待ちます`)
  const waitUntil = Date.now() + 60_000
  while (alive(args.parentPid) && Date.now() < waitUntil) await sleep(200)
  if (alive(args.parentPid)) {
    const msg = `nagaya（pid ${args.parentPid}）が 60 秒たっても終わりませんでした`
    error(msg)
    fs.writeFileSync(args.resultFile, `error ${msg}`, 'utf8')
    return // nagaya は動いたままなので、起動しない
  }
  info('nagaya が終わりました。置き換えます')

  let ok = false
  try {
    await replaceFiles(args.src, args.dest, args.files)
    ok = true
  } catch (e) {
    fs.writeFileSync(args.resultFile, `error ${e.message}`, 'utf8')
  }
  if (ok) {
    cleanupOld(args.dest)
    fs.writeFileSync(args.resultFile, `ok ${args.version}`, 'utf8')
    info(`${args.version} を入れました`)
  }
  await launch(args.exe, args.dest)
}

main().catch((e) => {
  error('更新役が失敗しました', e)
  process.exitCode = 1
})

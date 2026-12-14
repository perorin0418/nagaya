#!/usr/bin/env node
// 選択範囲の読み上げで、音声（VOICEVOX の WAV）を MP3 にするための、小さな ffmpeg を作る（README の「選択範囲の読み上げ」）。
// WAV を読んで MP3（LAME）に書く機能だけを入れ、ほかは全部外す（全部入りの ffmpeg は 1 つで 150 MB ほどあるため）。
// Zig（pip の ziglang）を C のコンパイラにして、x64 の Linux から Windows・Linux（x64・arm64）向けを作る。
//   --target <win-x64|linux-x64|linux-arm64>  作るもの（既定は linux-x64）
//   --if-missing  作ってあれば何もしない
//   出力: build/native/<target>/ffmpeg（Windows は ffmpeg.exe）と、ライセンスの文（FFMPEG-LICENSE.txt）
// ソースは公式の配布物を、決めた版と SHA-256 で確かめてから使う（~/.cache/nagaya-build/src/ に置く）。
//   LAME 3.100（LGPL 2.0 以上） https://lame.sourceforge.io/
//   FFmpeg 7.1.1（LGPL 2.1 以上。GPL の部品は入れない） https://ffmpeg.org/
// 要るもの: python3（pip が使えること）、make、curl、tar（xz を展開できること）
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const GLIBC = '2.28'
const SOURCES = {
  lame: {
    url: 'https://downloads.sourceforge.net/project/lame/lame/3.100/lame-3.100.tar.gz',
    file: 'lame-3.100.tar.gz',
    dir: 'lame-3.100',
    sha256: 'ddfe36cab873794038ae2c1210557ad34857a4b6bdc515785d1da9e175b1da1e',
  },
  ffmpeg: {
    url: 'https://ffmpeg.org/releases/ffmpeg-7.1.1.tar.xz',
    file: 'ffmpeg-7.1.1.tar.xz',
    dir: 'ffmpeg-7.1.1',
    sha256: '733984395e0dbbe5c046abda2dc49a5544e7e0e1e2366bba849222ae9e3a03b1',
  },
}
/** 作るもの → Zig の target・autoconf の host・FFmpeg の target-os と arch */
const TARGETS = {
  'win-x64': { zig: 'x86_64-windows-gnu', host: 'x86_64-w64-mingw32', os: 'mingw32', arch: 'x86_64', exe: 'ffmpeg.exe' },
  'linux-x64': { zig: `x86_64-linux-gnu.${GLIBC}`, host: 'x86_64-linux-gnu', os: 'linux', arch: 'x86_64', exe: 'ffmpeg' },
  'linux-arm64': { zig: `aarch64-linux-gnu.${GLIBC}`, host: 'aarch64-linux-gnu', os: 'linux', arch: 'aarch64', exe: 'ffmpeg' },
}

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build')
const targetArg = process.argv.indexOf('--target')
const target = targetArg >= 0 ? process.argv[targetArg + 1] : 'linux-x64'
const t = TARGETS[target]
if (!t) {
  console.error(`--target は ${Object.keys(TARGETS).join('・')} のどれかにしてください: ${target}`)
  process.exit(2)
}
if (process.platform !== 'linux') {
  console.error('Linux で動かしてください')
  process.exit(1)
}
const outDir = join(root, 'build', 'native', target)
if (process.argv.includes('--if-missing') && existsSync(join(outDir, t.exe)) && existsSync(join(outDir, 'FFMPEG-LICENSE.txt'))) {
  console.log(`作ってあります: ${join(outDir, t.exe)}`)
  process.exit(0)
}
const jobs = String(Math.max(1, (await import('node:os')).availableParallelism() - 2))
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', ...opts })

// ---- ソースを取ってきて確かめる ----
const srcDir = join(cache, 'src')
mkdirSync(srcDir, { recursive: true })
for (const s of Object.values(SOURCES)) {
  const f = join(srcDir, s.file)
  if (!existsSync(f)) {
    console.log(`取ってきます: ${s.url}`)
    run('curl', ['-fsSL', '-o', `${f}.tmp`, s.url])
    const got = createHash('sha256').update(readFileSync(`${f}.tmp`)).digest('hex')
    if (got !== s.sha256) {
      rmSync(`${f}.tmp`)
      console.error(`${s.file} の SHA-256 が違います（${got}）。取ってきたものは消しました`)
      process.exit(1)
    }
    execFileSync('mv', [`${f}.tmp`, f])
  }
  const got = createHash('sha256').update(readFileSync(f)).digest('hex')
  if (got !== s.sha256) {
    console.error(`${f} の SHA-256 が違います（${got}）。消してからやり直してください`)
    process.exit(1)
  }
}

// ---- Zig を用意する（scripts/build-pty-linux.mjs と同じ置き場） ----
const venv = join(cache, 'zig')
const py = join(venv, 'bin', 'python')
if (!existsSync(py)) {
  console.log('Zig を用意します（pip install ziglang）…')
  run('python3', ['-m', 'venv', venv])
  run(py, ['-m', 'pip', 'install', '-q', 'ziglang'])
}
const bin = join(cache, `zigbin-ffmpeg-${target}`)
mkdirSync(bin, { recursive: true })
const tool = (name, body) => {
  const f = join(bin, name)
  writeFileSync(f, `#!/bin/sh\n${body}\n`)
  chmodSync(f, 0o755)
  return f
}
// FFmpeg の configure は、Windows 向けに -Wl,--pic-executable,-e,mainCRTStartup を付けるが、Zig のリンカーは
// --pic-executable を受け付けない（-e と、ASLR の --dynamicbase は受け付ける）ので、そこだけ取り除く
const cc = tool(
  'zcc',
  [
    'for a in "$@"; do',
    '  shift',
    '  case "$a" in -Wl,--pic-executable,*) a="-Wl,${a#-Wl,--pic-executable,}" ;; esac',
    '  set -- "$@" "$a"',
    'done',
    `exec "${py}" -m ziglang cc -target ${t.zig} "$@"`,
  ].join('\n'),
)
const ar = tool('zar', `exec "${py}" -m ziglang ar "$@"`)
const ranlib = tool('zranlib', `exec "${py}" -m ziglang ranlib "$@"`)

// ---- 作る（作業の場所は毎回作り直す） ----
const work = join(cache, `ffmpeg-build-${target}`)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })
const prefix = join(work, 'prefix')
for (const s of Object.values(SOURCES)) run('tar', ['xf', join(srcDir, s.file), '-C', work])
const env = { ...process.env, CC: cc, AR: ar, RANLIB: ranlib }

console.log(`LAME を ${target} 向けに作ります…`)
const lame = join(work, SOURCES.lame.dir)
run(
  './configure',
  [`--host=${t.host}`, `--prefix=${prefix}`, '--disable-shared', '--enable-static', '--disable-frontend', '--disable-decoder', '--disable-gtktest'],
  { cwd: lame, env: { ...env, CFLAGS: '-O2' } },
)
run('make', ['-j', jobs, 'install'], { cwd: lame, env })

console.log(`FFmpeg を ${target} 向けに作ります（WAV → MP3 だけ）…`)
const ff = join(work, SOURCES.ffmpeg.dir)
run(
  './configure',
  [
    `--prefix=${prefix}`,
    '--enable-cross-compile',
    `--target-os=${t.os}`,
    `--arch=${t.arch}`,
    `--cc=${cc}`,
    `--ld=${cc}`,
    `--ar=${ar}`,
    `--ranlib=${ranlib}`,
    '--pkg-config=false',
    '--disable-everything',
    '--disable-autodetect',
    '--disable-asm',
    '--disable-doc',
    '--disable-debug',
    // make の最後の strip は、この PC の strip を使うので、CPU の違うもの（arm64）を扱えない。リンクの -s で縮めるので要らない
    '--disable-stripping',
    '--disable-network',
    '--disable-ffplay',
    '--disable-ffprobe',
    '--disable-avdevice',
    '--disable-swscale',
    '--enable-ffmpeg',
    '--enable-swresample',
    '--enable-libmp3lame',
    '--enable-protocol=pipe,file',
    '--enable-demuxer=wav',
    '--enable-decoder=pcm_s16le',
    '--enable-encoder=libmp3lame',
    '--enable-muxer=mp3',
    '--enable-filter=aresample,aformat,anull,abuffer,abuffersink',
    `--extra-cflags=-I${join(prefix, 'include')} -O2`,
    `--extra-ldflags=-L${join(prefix, 'lib')} -s`,
  ],
  { cwd: ff, env },
)
// glibc 2.28 には sysctl() があるので configure は「使える」とみなすが、Zig の glibc のヘッダー（新しい版）には
// sys/sysctl.h が無く、コンパイルが止まる。使わなくても困らない（CPU の数を数える別の方法がある）ので切る
const configH = join(ff, 'config.h')
writeFileSync(configH, readFileSync(configH, 'utf8').replace(/^#define HAVE_SYSCTL 1$/m, '#define HAVE_SYSCTL 0'))
run('make', ['-j', jobs, t.exe], { cwd: ff, env })

mkdirSync(outDir, { recursive: true })
copyFileSync(join(ff, t.exe), join(outDir, t.exe))
chmodSync(join(outDir, t.exe), 0o755)
// ライセンスの文（配るときに一緒に置く）
writeFileSync(
  join(outDir, 'FFMPEG-LICENSE.txt'),
  [
    'nagaya に同梱している ffmpeg について',
    '',
    `この ffmpeg は、FFmpeg ${SOURCES.ffmpeg.dir.replace('ffmpeg-', '')} と LAME ${SOURCES.lame.dir.replace('lame-', '')} を、ソースに手を加えずに組み合わせて作ったものです`,
    '（WAV を読んで MP3 に書く機能だけを入れ、configure の結果の HAVE_SYSCTL だけを 0 にしています）。どちらも GNU LGPL で配布されています。',
    '作り方は nagaya のリポジトリの scripts/build-ffmpeg.mjs にあり、ソースは次から入手できます。',
    `  FFmpeg: ${SOURCES.ffmpeg.url}（SHA-256 ${SOURCES.ffmpeg.sha256}）`,
    `  LAME:   ${SOURCES.lame.url}（SHA-256 ${SOURCES.lame.sha256}）`,
    '',
    '===== FFmpeg: COPYING.LGPLv2.1 =====',
    readFileSync(join(ff, 'COPYING.LGPLv2.1'), 'utf8'),
    '===== LAME: COPYING =====',
    readFileSync(join(lame, 'COPYING'), 'utf8'),
  ].join('\n'),
)
console.log(`作りました: ${join(outDir, t.exe)}`)

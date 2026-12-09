#!/usr/bin/env node
// Linux 用の node-pty のビルド済みの部品（pty.node）を、古い glibc（2.28）向けに作る。
// ビルドした Linux より古い Linux（RHEL 8・Ubuntu 20.04 以降）でも動くように、Zig（pip の ziglang）で glibc の版を指定して作る。
//   出力: build/native/linux-x64/pty.node
//   --install を付けると、node_modules/node-pty/build/Release/ にも置く（node で nagaya-service.cjs を直接動かすとき）
// 要るもの: python3（pip が使えること）、make。Zig は ~/.cache/nagaya-build/ に入れる
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const GLIBC = '2.28'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const cache = join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build')
const out = join(root, 'build', 'native', 'linux-x64', 'pty.node')

if (process.platform !== 'linux' || process.arch !== 'x64') {
  console.error('Linux（x64）で動かしてください')
  process.exit(1)
}

// Zig を用意する（pip の ziglang）
const venv = join(cache, 'zig')
const py = join(venv, 'bin', 'python')
if (!existsSync(py)) {
  console.log('Zig を用意します（pip install ziglang）…')
  mkdirSync(cache, { recursive: true })
  execFileSync('python3', ['-m', 'venv', venv], { stdio: 'inherit' })
  execFileSync(py, ['-m', 'pip', 'install', '-q', 'ziglang'], { stdio: 'inherit' })
}
const bin = join(cache, 'zigbin')
mkdirSync(bin, { recursive: true })
for (const [name, tool] of [['zcc', 'cc'], ['zcxx', 'c++']]) {
  const f = join(bin, name)
  writeFileSync(f, `#!/bin/sh\nexec "${py}" -m ziglang ${tool} -target x86_64-linux-gnu.${GLIBC} "$@"\n`)
  chmodSync(f, 0o755)
}

// node-pty を写してビルドする（node_modules の中は汚さない）
const work = join(cache, 'node-pty-build')
rmSync(work, { recursive: true, force: true })
cpSync(join(root, 'node_modules', 'node-pty'), work, { recursive: true, filter: (p) => !p.includes(`${'/'}build${'/'}`) })
cpSync(join(root, 'node_modules', 'node-addon-api'), join(work, 'node_modules', 'node-addon-api'), { recursive: true })
console.log(`node-pty を glibc ${GLIBC} 向けにビルドします…`)
execFileSync('npx', ['--yes', 'node-gyp', 'rebuild'], {
  cwd: work,
  stdio: 'inherit',
  env: { ...process.env, CC: join(bin, 'zcc'), CXX: join(bin, 'zcxx'), LINK: join(bin, 'zcxx') },
})
mkdirSync(dirname(out), { recursive: true })
cpSync(join(work, 'build', 'Release', 'pty.node'), out)
console.log(`作りました: ${out}`)

if (process.argv.includes('--install')) {
  const dest = join(root, 'node_modules', 'node-pty', 'build', 'Release')
  mkdirSync(dest, { recursive: true })
  cpSync(out, join(dest, 'pty.node'))
  console.log(`置きました: ${join(dest, 'pty.node')}`)
}

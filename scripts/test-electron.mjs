#!/usr/bin/env node
// テストを、Node ではなく Electron の中で動かす（npm run test:electron）。
// 配布物の nagaya は Electron の中で動き、fs が「.asar」のファイルをアーカイブとして扱うなど、Node とふるまいが違う。
// 更新（zip の展開・ファイルの置き換え）のように、ファイルを直接扱うテストは、ここでも通ることを確かめる。
//
//   node scripts/test-electron.mjs [テストのファイル …]   （既定は test/self-update.test.ts と test/log.test.ts）
//
// Electron を Node として動かす（ELECTRON_RUN_AS_NODE=1）。この形でも asar の扱いは Electron と同じ。
// Linux で Electron の部品（GTK・NSS など）が入っていないときは、NAGAYA_ELECTRON_LIBS（既定は
// $XDG_CACHE_HOME/nagaya-build/electron-libs/root/usr/lib64）に展開したものを LD_LIBRARY_PATH で読ませる。
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const electron = require('electron') // Node から読むと、実行ファイルのパスが返る
if (!existsSync(electron)) {
  console.error(`Electron の実行ファイルがありません（${electron}）。node node_modules/electron/install.js で入れてください`)
  process.exit(1)
}
const files = process.argv.slice(2)
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
if (process.platform === 'linux') {
  const libs = process.env.NAGAYA_ELECTRON_LIBS || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'nagaya-build', 'electron-libs', 'root', 'usr', 'lib64')
  if (existsSync(libs)) env.LD_LIBRARY_PATH = [libs, process.env.LD_LIBRARY_PATH].filter(Boolean).join(':')
}
const r = spawnSync(electron, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', ...(files.length ? files : ['test/self-update.test.ts', 'test/log.test.ts'])], {
  cwd: root,
  env,
  stdio: 'inherit',
})
if (r.error) console.error(r.error.message)
process.exit(r.status ?? 1)

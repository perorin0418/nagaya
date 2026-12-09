/**
 * 中継機のコマンド版（nagaya-relay）のビルド。依存もすべて 1 つの CommonJS のファイルに束ねる（dist-relay/nagaya-relay.cjs）。
 * scripts/build-relay.mjs が、これを Node の実行ファイルに埋め込んで 1 つの実行ファイルにする。
 * node-pty のビルド済みの部品の読み込み（lib/utils.js）だけは、実行ファイルの中から取り出すもの（src/cli/native.ts）に差し替える。
 * CommonJS にするのは、Node の単一実行ファイルの入り口が CommonJS で、xterm の部品も CommonJS のため
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')) as { version: string }

/** node-pty の lib/utils.js を src/cli/native.ts に差し替える */
const ptyNative: Plugin = {
  name: 'nagaya-pty-native',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === './utils' && importer && /node-pty[\\/]lib[\\/]/.test(importer)) return resolve(import.meta.dirname, 'src/cli/native.ts')
    return null
  },
}

export default defineConfig({
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  define: { __NAGAYA_VERSION__: JSON.stringify(pkg.version) },
  plugins: [ptyNative],
  ssr: { noExternal: true },
  build: {
    ssr: resolve(import.meta.dirname, 'src/cli/relay.ts'),
    outDir: resolve(import.meta.dirname, 'dist-relay'),
    emptyOutDir: true,
    target: 'node22',
    rollupOptions: {
      external: [/^node:/],
      output: { format: 'cjs', entryFileNames: 'nagaya-relay.cjs' },
    },
  },
})

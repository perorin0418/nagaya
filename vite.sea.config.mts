/**
 * 1 つの実行ファイルにするもの（nagaya-service・nagaya-cli）のビルド。依存もすべて 1 つの CommonJS のファイルに束ねる。
 *   --mode service（既定）: src/cli/service.ts → dist-service/nagaya-service.cjs
 *   --mode cli:             src/cli/cli.ts     → dist-cli/nagaya-cli.cjs（node-pty を入れない）
 *   --mode box:             src/cli/box.ts     → dist-box/nagaya-box.cjs（宅配ボックスのコマンド。node-pty を入れない）
 *   --mode oya:             src/cli/oya.ts     → dist-oya/nagaya-oya.cjs（大家デーモン。node-pty を入れない）
 * scripts/build-sea.mjs が、これを Node の実行ファイルに埋め込んで 1 つの実行ファイルにする。
 * nagaya-service では、node-pty のビルド済みの部品の読み込み（lib/utils.js）だけを、実行ファイルの中から取り出すもの
 * （src/cli/native.ts）に差し替える。
 * CommonJS にするのは、Node の単一実行ファイルの入り口が CommonJS で、xterm の部品も CommonJS のため
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'

const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, 'package.json'), 'utf8')) as { version: string }
// 試すためのパッケージ（scripts/build-update-test.mjs --service）は、版だけを変えて作る
if (process.env.NAGAYA_BUILD_VERSION) pkg.version = process.env.NAGAYA_BUILD_VERSION

/** node-pty の lib/utils.js を src/cli/native.ts に差し替える */
const ptyNative: Plugin = {
  name: 'nagaya-pty-native',
  enforce: 'pre',
  resolveId(source, importer) {
    if (source === './utils' && importer && /node-pty[\\/]lib[\\/]/.test(importer)) return resolve(import.meta.dirname, 'src/cli/native.ts')
    return null
  },
}

export default defineConfig(({ mode }) => {
  const target = mode === 'cli' || mode === 'box' || mode === 'oya' ? mode : 'service'
  const name = `nagaya-${target}`
  return {
    resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
    define: { __NAGAYA_VERSION__: JSON.stringify(pkg.version) },
    plugins: target === 'service' ? [ptyNative] : [],
    ssr: { noExternal: true },
    build: {
      ssr: resolve(import.meta.dirname, `src/cli/${target === 'service' ? 'service' : target}.ts`),
      outDir: resolve(import.meta.dirname, `dist-${target}`),
      emptyOutDir: true,
      target: 'node22',
      rollupOptions: {
        external: [/^node:/],
        output: { format: 'cjs', entryFileNames: `${name}.cjs` },
      },
    },
  }
})

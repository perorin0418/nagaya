/**
 * ブラウザ版（リモート）の画面のビルド。出力は dist-web/（infra/deploy.sh が S3 に置く）
 */
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  root: resolve(import.meta.dirname, 'src/web'),
  base: './',
  plugins: [react()],
  resolve: { alias: { '@shared': resolve(import.meta.dirname, 'src/shared') } },
  build: {
    outDir: resolve(import.meta.dirname, 'dist-web'),
    emptyOutDir: true,
    // 小さなファイルも data: の URL に埋め込まない（音声入力の AudioWorklet。CSP の script-src 'self' で data: は読めない）
    assetsInlineLimit: (file) => (file.endsWith('.js') ? false : undefined),
  },
  server: {
    port: 5183,
    // クロスオリジン分離（音声入力の認識の部品が SharedArrayBuffer を使う。CloudFront・ローカル接続も同じものを返す）
    headers: { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' },
  },
})

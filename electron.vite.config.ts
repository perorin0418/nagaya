import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'

export default defineConfig({
  main: {
    build: {
      externalizeDeps: true,
      rollupOptions: { external: ['node-pty'] },
    },
    resolve: { alias: { '@shared': resolve('src/shared') } },
  },
  preload: {
    build: { externalizeDeps: true },
    resolve: { alias: { '@shared': resolve('src/shared') } },
  },
  // PC の nagaya の画面は、トレイから開くリモート接続の設定の窓だけ（セッションの画面はブラウザ版。vite.web.config.mts）
  renderer: {
    resolve: { alias: { '@shared': resolve('src/shared') } },
    build: { rollupOptions: { input: { settings: resolve('src/renderer/settings.html') } } },
  },
})

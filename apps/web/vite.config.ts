import react from '@vitejs/plugin-react'
import { cpSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineConfig } from 'vite'

// Trace の表示ツール(Apache-2.0)を同梱し、閉域でも画面の中で開けるようにする。配布物に含まれる UI モードは使わない
const playwright = dirname(createRequire(import.meta.url).resolve('playwright-core/package.json'))
const target = join(import.meta.dirname, 'public/trace')
rmSync(target, { recursive: true, force: true })
cpSync(join(playwright, 'lib/vite/traceViewer'), target, { recursive: true, filter: (f) => !/uiMode/.test(f) })
for (const f of ['LICENSE', 'NOTICE', 'ThirdPartyNotices.txt']) cpSync(join(playwright, f), join(target, f))

export default defineConfig(({ command }) => ({
  plugins: [react()],
  // 開発時は shared をソースから読み、ビルド時は dist を使う
  ...(command === 'serve' ? { resolve: { conditions: ['development', 'browser', 'module', 'import'] } } : {}),
  server: { port: 5173, proxy: { '/api': 'http://localhost:8080' } },
  preview: { port: 4173 },
}))

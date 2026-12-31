import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig(({ command }) => ({
  plugins: [react()],
  // 開発時は shared をソースから読み、ビルド時は dist を使う
  ...(command === 'serve' ? { resolve: { conditions: ['development', 'browser', 'module', 'import'] } } : {}),
  server: { port: 5173, proxy: { '/api': 'http://localhost:8080' } },
  preview: { port: 4173 },
}))

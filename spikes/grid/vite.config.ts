import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@pws/shared': resolve(__dirname, '../../packages/shared/src/index.ts') }, dedupe: ['react', 'react-dom'] },
  server: { fs: { allow: ['../..'] } },
})

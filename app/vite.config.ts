import react from '@vitejs/plugin-react'
import { resolve } from 'node:path'
import { defineConfig, loadEnv } from 'vite'
import { localApi } from './server/api.ts'

export default defineConfig(({ mode }) => ({
  plugins: [react(), localApi(loadEnv(mode, resolve(import.meta.dirname, '..'), ''))],
  server: { host: '127.0.0.1' },
  preview: { host: '127.0.0.1' },
}))

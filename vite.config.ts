import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  server: {
    /* 固定 5179 并显式绑 IPv4：只绑 localhost 时 Windows 会落到 ::1，
       浏览器写 127.0.0.1 就打不开（实测过） */
    host: '127.0.0.1',
    port: 5179,
    strictPort: true,
    /* 前端只写相对路径 /api/...，本地服务和以后线上服务都走这条 */
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: false,
      },
    },
  },
})

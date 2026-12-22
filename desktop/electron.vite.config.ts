import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwind from '@tailwindcss/vite'

export default defineConfig({
  main: {},
  preload: {},
  renderer: {
    server: { host: 'localhost', port: 5173, strictPort: true },
    plugins: [
      react(),
      tailwind(),
      {
        name: 'development-script-policy',
        apply: 'serve',
        // 개발 서버가 삽입하는 새로고침 스크립트에만 인라인 실행을 허용합니다.
        transformIndexHtml: (html) =>
          html.replace("script-src 'self'", "script-src 'self' 'unsafe-inline'"),
      },
    ],
  },
})

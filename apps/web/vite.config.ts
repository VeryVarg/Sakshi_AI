import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'

/**
 * Local test console. The dev server proxies /api/* to the Sakshi API and
 * attaches the admin or voice-gateway key on the server side, so no key is
 * ever shipped to the browser. Not for deployment.
 */
export default defineConfig(({ mode }) => {
  // '' prefix = read every var, but only inside this Node process.
  const env = loadEnv(mode, '../..', '')
  const target = `http://localhost:${env.API_PORT || env.PORT || 3000}`

  return {
    envDir: '../..',
    plugins: [react()],
    server: {
      port: Number(env.WEB_PORT || 5173),
      proxy: {
        '/api': {
          target,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ''),
          configure: (proxy) => {
            proxy.on('proxyReq', (proxyReq, req) => {
              // Vite has already applied `rewrite` here, so the path no longer starts with /api.
              const path = (req.url ?? '').replace(/^\/api/, '')
              const isVoice = path.startsWith('/voice/')
              const key = isVoice ? env.VOICE_GATEWAY_KEY : env.ADMIN_API_KEY
              if (key) proxyReq.setHeader('Authorization', `Bearer ${key}`)
            })
          },
        },
      },
    },
  }
})

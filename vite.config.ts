import { defineConfig, loadEnv } from 'vite';
import vue from '@vitejs/plugin-vue';
import { iceMiddleware } from './dev/ice-server.ts';

// base './' so the built app can be served from any static path (or opened from a subdirectory)
export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  return {
    base: './',
    server: { host: '127.0.0.1' },
    plugins: [vue(), {
      name: 'local-turn-credentials',
      configureServer(server) {
        if (env.VITE_ICE_ENDPOINT === '/api/ice-servers') server.middlewares.use(iceMiddleware(env));
      },
    }],
  };
});

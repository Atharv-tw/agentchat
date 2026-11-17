import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const hub = process.env.AGENTCHAT_HUB ?? 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react()],
  // sqlite-wasm loads its .wasm file itself; bundling it in breaks that.
  optimizeDeps: { exclude: ['@sqlite.org/sqlite-wasm'] },
  worker: { format: 'es' },
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': hub,
      '/install.sh': hub,
      '/download': hub,
      '/ws': { target: hub.replace(/^http/, 'ws'), ws: true },
    },
  },
});

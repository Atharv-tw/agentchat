import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const hub = process.env.AGENTCHAT_HUB ?? 'http://127.0.0.1:4100';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': hub,
      '/ws': { target: hub.replace(/^http/, 'ws'), ws: true },
    },
  },
});

import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('.', import.meta.url)) } },
  server: {
    // The Web Key is derived for the paired URL. Keep the browser and clients
    // on that origin, forwarding only the relay endpoints to Go (--port 8766).
    host: '127.0.0.1',
    port: 8765,
    strictPort: true,
    cors: false,
    hmr: { path: '/__vite_hmr' },
    proxy: {
      '/api/session': 'http://127.0.0.1:8766',
      '/ws': { target: 'ws://127.0.0.1:8766', ws: true },
    },
    // The workspace root can contain pairing profiles and local session data.
    fs: {
      allow: ['.', '../../packages/protocol', '../../node_modules'],
    },
  },
});

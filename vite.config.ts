import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', changeOrigin: true },
    },
  },
  preview: { host: '127.0.0.1', port: 4173 },
  // tesseract.js ships CommonJS source; prebundle it so the OCR worker gets an ESM build.
  optimizeDeps: { include: ['tesseract.js'] },
});

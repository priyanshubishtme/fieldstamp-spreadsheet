import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Experimental "Turbo" build. Separate ports so the stable app stays untouched.
export default defineConfig({
  plugins: [react()],
  worker: { format: 'es' },
  server: {
    host: '127.0.0.1',
    port: 5180,
    strictPort: true,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8790', changeOrigin: true },
    },
  },
  preview: { host: '127.0.0.1', port: 4180 },
  // tesseract.js ships CommonJS source; prebundle it so the OCR worker gets an ESM build.
  optimizeDeps: { include: ['tesseract.js'] },
});

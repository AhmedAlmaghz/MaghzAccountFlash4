import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

export default defineConfig({
  root: __dirname,
  cacheDir: path.resolve(__dirname, './.vite-cache'),
  plugins: [react()],
  resolve: {
    alias: {
      '@/core/database/adapters': path.resolve(__dirname, './adaptersStub.ts'),
      '@': path.resolve(rootDir, './src'),
      '@root': path.resolve(rootDir, './'),
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify('0.0.0-repro'),
  },
  server: {
    port: 5199,
    strictPort: true,
    host: '127.0.0.1',
  },
});

import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import path from 'path';

const rootDir = import.meta.dirname;

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    css: false,
    // electron/*.test.js are main-process/package gates (packaging, session,
    // IPC parity). Vitest's default include already matches them; exclude
    // release outputs explicitly so packaged copies never run as tests.
    // Phase-23: api/_lib shared cores (batchQueueCore/providerPolicy) and
    // the drizzle migration contract carry real tests too — they were
    // silently outside this include before (never ran in CI).
    include: ['src/**/*.{test,spec}.?(c|m)[jt]s?(x)', 'electron/**/*.{test,spec}.?(c|m)[jt]s?(x)', 'api/_lib/**/*.{test,spec}.?(c|m)[jt]s?(x)', 'drizzle/**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    exclude: ['node_modules', 'dist', 'e2e/**', 'test-results/**', 'playwright-report/**', 'release/**', 'release-local/**', 'release-new/**'],
  },
  resolve: {
    alias: {
      '@': path.resolve(rootDir, './src'),
      '@root': path.resolve(rootDir, './'),
    },
  },
});

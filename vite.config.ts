/// <reference types="vitest/config" />
import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [vue()],
  // Playwright runs e2e.spec.ts and backend/, which Vitest would pick up too.
  test: { include: ['src/**/*.test.ts'] },
});

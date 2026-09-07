import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';

// base './' so the built app can be served from any static path (or opened from a subdirectory)
export default defineConfig({
  base: './',
  plugins: [vue()],
});

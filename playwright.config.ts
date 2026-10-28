import { defineConfig } from '@playwright/test';

// src/core.test.ts is Vitest's, see vite.config.ts. Loaded by Playwright, its vi.mock fails the whole run.
export default defineConfig({ testIgnore: 'src/**' });

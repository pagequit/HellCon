import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('retries a failed registration and shares a successful attempt between downloads', async () => {
  const register = vi
    .fn()
    .mockRejectedValueOnce(new Error('sw.js temporarily unavailable'))
    .mockResolvedValue({ active: {} });
  vi.stubGlobal('navigator', { serviceWorker: { register } });
  const { downloadsReady } = await import('./download');
  // The eager registration failed; receiving retries without a page reload.
  await Promise.all([downloadsReady(), downloadsReady()]);
  await downloadsReady();
  expect(register).toHaveBeenCalledTimes(2);
});

it('reports a registration failure without blaming browser support and permits another try', async () => {
  const register = vi.fn().mockRejectedValue(new Error('offline'));
  vi.stubGlobal('navigator', { serviceWorker: { register } });
  const { downloadsReady } = await import('./download');
  await expect(downloadsReady()).rejects.toThrow('could not prepare downloads, try again: offline');
  register.mockResolvedValue({ active: {} });
  await expect(downloadsReady()).resolves.toBeUndefined();
});

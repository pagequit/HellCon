import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open as openFile, writeFile } from 'node:fs/promises';
import { chromium, expect, firefox, test, type Browser, type BrowserType, type Page } from '@playwright/test';
import { createServer, type ViteDevServer } from 'vite';

// Runs against the real public trackers and STUN servers from src/main.ts.
const BROWSERS: Record<string, BrowserType> = { chromium, firefox };
const SIZE = 5_000_000;
// Opt-in with LARGE=1: beyond the 2000 MiB Chromium stores in incognito-like contexts, and far
// beyond what the old in-memory receiver handled.
const LARGE_SIZE = 2.5 * 2 ** 30;

// Each mode connects a sender page that already picked a file to a receiver page.
const MODES: Record<string, (sender: Page, receiver: Page) => Promise<void>> = {
  async manual(sender, receiver) {
    await sender.click('#create-offer');
    await expect(sender.locator('#offer')).toHaveValue(/.+/, { timeout: 15_000 });
    await receiver.fill('#offer-input', await sender.inputValue('#offer'));
    await receiver.click('#create-answer');
    await expect(receiver.locator('#answer')).toHaveValue(/.+/, { timeout: 15_000 });
    await sender.fill('#answer-input', await receiver.inputValue('#answer'));
    await sender.click('#accept-answer');
  },
  async offline(sender, receiver) {
    await sender.uncheck('#stun');
    await receiver.uncheck('#stun');
    await MODES.manual!(sender, receiver);
    for (const code of [await sender.inputValue('#offer'), await receiver.inputValue('#answer')]) {
      expect(Buffer.from(code, 'base64').toString()).not.toContain('typ srflx');
    }
  },
  // 192.0.2.1 is reserved for documentation and never answers, without the early stop in
  // gatherIce Chromium would wait 40 s per side, with only the hard timeout still 10 s.
  async 'dead-stun'(sender, receiver) {
    for (const page of [sender, receiver]) {
      await page.evaluate((path) => import(path).then((core) => core.STUN_SERVERS.push('stun:192.0.2.1:3478')), '/src/main.ts');
    }
    const start = Date.now();
    await MODES.manual!(sender, receiver);
    expect(Date.now() - start).toBeLessThan(4000);
  },
  async tracker(sender, receiver) {
    await sender.click('#share');
    await expect(sender.locator('#send-code')).toHaveText(/^\d{6}$/);
    await expect(sender.locator('#log')).toContainText('waiting on');
    await receiver.fill('#receive-code', (await sender.locator('#send-code').textContent())!);
    await receiver.click('#receive');
  },
};

let server: ViteDevServer;
let url: string;
const browsers: Browser[] = [];

test.describe.configure({ mode: 'parallel' });
test.setTimeout(60_000);

test.beforeAll(async () => {
  server = await createServer({ logLevel: 'silent', server: { port: 0 } });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
});

test.afterAll(async () => {
  await Promise.all(browsers.map((browser) => browser.close()));
  await server.close();
});

async function open(name: string, sockets: string[]) {
  const browser = await BROWSERS[name]!.launch();
  browsers.push(browser);
  const page = await (await browser.newContext()).newPage();
  page.on('websocket', (ws) => sockets.push(ws.url()));
  await page.goto(url);
  return page;
}

async function hash(path: string) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest('hex');
}

const log = (page: Page) => page.locator('#log').textContent();

// Sends the file at source and verifies security check, OPFS storage and the downloaded bytes.
async function transfer(mode: string, sender: Page, receiver: Page, source: string, size: number) {
  try {
    await sender.setInputFiles('input[type=file]', source);
    await MODES[mode]!(sender, receiver);

    const check = (page: Page, side: string) => page.locator(`#check-${side}`).textContent();
    await expect(sender.locator('#check-local')).toHaveText(/^([0-9A-F]{2} ){4}[0-9A-F]{2}$/, {
      timeout: 45_000,
    });
    await expect(receiver.locator('#check-remote')).toHaveText((await check(sender, 'local'))!);
    await expect(receiver.locator('#check-local')).toHaveText((await check(sender, 'remote'))!);
    await expect(sender.locator('#log')).toContainText('waiting for the security check');
    await expect(receiver.locator('#log')).not.toContainText('receiving');
    await sender.click('#confirm');
    await expect(receiver.locator('#download')).toBeVisible({ timeout: test.info().timeout });

    // The receiver must have written the file to OPFS, not collected it in RAM.
    const stored = await receiver.evaluate(async () => {
      const sizes = [];
      const root = await navigator.storage.getDirectory();
      for await (const handle of root.values()) sizes.push((await (handle as FileSystemFileHandle).getFile()).size);
      return sizes;
    });
    expect(stored).toEqual([size]);

    const [download] = await Promise.all([receiver.waitForEvent('download'), receiver.click('#download')]);
    expect(download.suggestedFilename()).toBe(source.split('/').pop());
    expect(await hash(await download.path())).toBe(await hash(source));
  } finally {
    await test.info().attach('sender log', { body: (await log(sender)) ?? '' });
    await test.info().attach('receiver log', { body: (await log(receiver)) ?? '' });
  }
}

for (const mode of Object.keys(MODES)) {
  for (const from of Object.keys(BROWSERS)) {
    for (const to of Object.keys(BROWSERS)) {
      test(`${mode}: ${from} sends to ${to}`, async () => {
        const sockets: string[] = [];
        const [sender, receiver] = await Promise.all([open(from, sockets), open(to, sockets)]);
        const source = test.info().outputPath('payload.bin');
        await writeFile(source, randomBytes(SIZE));

        await transfer(mode, sender, receiver, source, SIZE);
        if (mode !== 'tracker') {
          expect(sockets.filter((socket) => !socket.startsWith(url.replace('http', 'ws')))).toEqual([]);
        }
      });
    }
  }
}

for (const name of Object.keys(BROWSERS)) {
  test(`large: ${name} sends 2.5 GiB`, async () => {
    test.skip(!process.env.LARGE, 'set LARGE=1');
    test.setTimeout(300_000);

    // Sparse file with a random block every 64 MiB, so the hash catches lost or reordered chunks.
    const source = test.info().outputPath('large.bin');
    const file = await openFile(source, 'w');
    await file.truncate(LARGE_SIZE);
    for (let at = 0; at < LARGE_SIZE; at += 64 * 2 ** 20) await file.write(randomBytes(16384), 0, 16384, at);
    await file.close();

    // Real profiles on disk like normal users have; downloads go there too instead of the temp dir.
    const contexts = await Promise.all(
      ['sender', 'receiver'].map((profile) =>
        BROWSERS[name]!.launchPersistentContext(test.info().outputPath(profile), {
          downloadsPath: test.info().outputPath('downloads'),
        }),
      ),
    );
    try {
      const [sender, receiver] = await Promise.all(contexts.map((context) => context.newPage()));
      await Promise.all([sender!.goto(url), receiver!.goto(url)]);
      await transfer('offline', sender!, receiver!, source, LARGE_SIZE);
    } finally {
      await Promise.all(contexts.map((context) => context.close()));
    }
  });
}

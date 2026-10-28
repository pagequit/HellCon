import { createCipheriv, createDecipheriv, createHash, hkdfSync, pbkdf2Sync, randomBytes } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { open as openFile, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { networkInterfaces } from 'node:os';
import {
  type Browser,
  type BrowserContext,
  type BrowserType,
  chromium,
  expect,
  firefox,
  type Page,
  type WebSocket as PageSocket,
  test,
  type WebSocketRoute,
} from '@playwright/test';
import { build, createServer, preview, type ViteDevServer } from 'vite';

const BROWSERS: Record<string, BrowserType> = { chromium, firefox };
// Chromium needs a permission for the copy buttons, Firefox lets the click do it and rejects the name.
const PERMISSIONS: Record<string, string[]> = { chromium: ['clipboard-write'], firefox: [] };
// The live tests use the default trackers and STUN servers in src/core.ts. The first tracker,
// HellCon's own, refuses the dev server's origin, so both sides go on to this one.
const TRACKER = 'wss://tracker.webtorrent.dev';
const SIZE = 5_000_000;
// Opt-in with LARGE=1: beyond what fits comfortably in RAM and beyond the 2000 MiB the old OPFS
// staging could store in incognito-like contexts.
const LARGE_SIZE = 2.5 * 2 ** 30;
// Big enough that the transfer still runs while a test cancels or disconnects.
const RUNNING_SIZE = 100_000_000;
// WINDOW, PROBE_TIMEOUT, PROOF_TIMEOUT and CONNECT_TIMEOUT in src/core.ts, DOWNLOAD_GRACE in
// src/download.ts.
const WINDOW = 8 * 2 ** 20;
const PROBE_TIMEOUT = 2000;
const PROOF_TIMEOUT = 10_000;
const CONNECT_TIMEOUT = 30_000;
const DOWNLOAD_GRACE = 1000;
// Every page's clock starts a second into the window from 12:00 to 12:06 UTC unless a test sets
// another time, so the test knows the salt of every code, see saltOf. SALT_WINDOW is the one in
// src/core.ts.
const TEST_TIME = Date.UTC(2026, 0, 1, 12, 0, 1);
const SALT_WINDOW = 6 * 60_000;
const CODE_CHARS = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
// When a share or search ends, in its error. The browser writes the time its own way.
const UNTIL = String.raw`until \d\d?:\d\d(?:[\u00a0\u202f][AP]M)?`;
// Enough for a transfer whose receiver holds back its reads to pause at the window.
const HELD_SIZE = 3 * WINDOW;
// What the fake STUN server reports as public address, reserved for documentation.
const PUBLIC_ADDRESS = '203.0.113.5';
// Where the browsers reach the fake STUN server. Firefox sends nothing to a loopback one, and the
// browsers gather from the network interfaces anyway, without one no test connects.
const LOCAL_ADDRESS =
  Object.values(networkInterfaces())
    .flat()
    .find((address) => address?.family === 'IPv4' && !address.internal)?.address ?? '127.0.0.1';

// Each mode connects a sender page that already picked a file to a receiver page.
const MODES: Record<string, (sender: Page, receiver: Page) => Promise<void>> = {
  async manual(sender, receiver) {
    await sender.click('#send-manual summary');
    await sender.click('#create-offer');
    await expect(sender.locator('#offer')).toHaveValue(/.+/, { timeout: 15_000 });
    await sender.click('#copy-offer');
    await expect(sender.locator('#copy-offer')).toHaveText('Copied');
    await receiver.click('#receive-manual summary');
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
  async tracker(sender, receiver) {
    await sender.click('#share');
    await expect(sender.locator('#send-code')).toHaveText(/^[0-9a-zA-Z]{11}$/);
    await sender.click('#copy-send-code');
    await expect(sender.locator('#copy-send-code')).toHaveText('Copied');
    await expect(sender.locator('#log')).toContainText('waiting on');
    await receiver.fill('#receive-code', (await sender.locator('#send-code').textContent())!);
    await receiver.click('#receive');
  },
};

let server: ViteDevServer;
let url: string;
let stun: Socket;
// Appended to sw.js, so raising it makes the browser see an update, like a deploy.
let swVersion = 0;
// Launched once per worker on first use. Every test gets fresh contexts, closed right after it.
const browsers: Record<string, Promise<Browser>> = {};
let contexts: BrowserContext[] = [];
// Uncaught errors in the test's pages, they fail it even if everything else passed.
let errors: string[] = [];
// Tracker sockets per page, the dev server's own one left out.
const sockets = new Map<Page, PageSocket[]>();

test.describe.configure({ mode: 'parallel' });
test.setTimeout(60_000);

test.beforeAll(async () => {
  server = await createServer({
    logLevel: 'silent',
    server: { port: 0 },
    plugins: [
      {
        name: 'sw-version',
        configureServer({ middlewares }) {
          middlewares.use('/sw.js', async (_, res) => {
            res.setHeader('Content-Type', 'text/javascript');
            res.end(`${await readFile('public/sw.js', 'utf8')}\n// ${swVersion}\n`);
          });
        },
      },
    ],
  });
  await server.listen();
  url = server.resolvedUrls!.local[0]!;
  stun = await fakeStun();
});

test.afterEach(async () => {
  await Promise.all(contexts.map((context) => context.close()));
  contexts = [];
  sockets.clear();
  const uncaught = errors;
  errors = [];
  expect(uncaught).toEqual([]);
});

test.afterAll(async () => {
  await Promise.all(Object.values(browsers).map(async (browser) => (await browser).close()));
  await server.close();
  stun.close();
});

// init runs in the page before the app. base is the app's URL, the dev server's by default. time is
// where the page's clock starts.
async function open(
  name: string,
  { init, base = url, time = TEST_TIME }: { init?: () => void; base?: string; time?: number } = {},
) {
  browsers[name] ??= BROWSERS[name]!.launch();
  const browser = await browsers[name];
  const context = await browser.newContext({ permissions: PERMISSIONS[name] });
  contexts.push(context);
  const page = await context.newPage();
  await page.clock.install({ time });
  const trackers: PageSocket[] = [];
  sockets.set(page, trackers);
  page.on('websocket', (ws) => ws.url().startsWith(base.replace('http', 'ws')) || trackers.push(ws));
  page.on('pageerror', (error) => errors.push(`${name}: ${error.message}`));
  await page.addInitScript(trackPeers);
  if (init) await page.addInitScript(init);
  await page.goto(base);
  return page;
}

// Answers every STUN binding request with PUBLIC_ADDRESS, instantly and without network access.
async function fakeStun() {
  const socket = createSocket('udp4');
  socket.on('message', (request, from) => {
    if (request.length < 20 || request.readUInt16BE(0) !== 0x0001) return;
    const response = Buffer.alloc(32);
    // Binding success with the request's cookie and transaction id, then XOR-MAPPED-ADDRESS.
    response.writeUInt16BE(0x0101, 0);
    response.writeUInt16BE(12, 2);
    request.copy(response, 4, 4, 20);
    response.writeUInt16BE(0x0020, 20);
    response.writeUInt16BE(8, 22);
    response.writeUInt16BE(0x0001, 24);
    response.writeUInt16BE(from.port ^ 0x2112, 26);
    const address = PUBLIC_ADDRESS.split('.').reduce((value, byte) => value * 256 + Number(byte), 0);
    response.writeUInt32BE((address ^ 0x2112a442) >>> 0, 28);
    socket.send(response, from.port, from.address);
  });
  await new Promise<void>((resolve) => socket.bind(0, LOCAL_ADDRESS, resolve));
  return socket;
}

async function hash(path: string) {
  const sha = createHash('sha256');
  for await (const chunk of createReadStream(path)) sha.update(chunk);
  return sha.digest('hex');
}

const log = (page: Page) => page.locator('#log').textContent();

// Init script for every page: keeps its peer connections in window.peers, so a test can check that
// they were closed. It runs in the hidden frames too, only the app's own window counts.
function trackPeers() {
  if (window !== window.top) return;
  const page = window as unknown as { peers: RTCPeerConnection[] };
  page.peers = [];
  const PeerConnection = RTCPeerConnection;
  window.RTCPeerConnection = class extends PeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      page.peers.push(this);
    }
  };
}

// The page's peer connections that aren't closed. The app's own check of the STUN servers closes its own.
const openPeers = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { peers: RTCPeerConnection[] }).peers.filter((pc) => pc.signalingState !== 'closed').length,
  );

// Everything the page opened for a transfer is closed again: its peer connections and tracker sockets.
async function expectClosed(page: Page) {
  await expect.poll(() => openPeers(page)).toBe(0);
  await expect.poll(() => sockets.get(page)!.filter((ws) => !ws.isClosed()).length).toBe(0);
}

// Init script for a receiver: holds back its { read } reports to the sender until release(), as if
// the download manager read nothing, and counts the bytes that arrive. It runs in the hidden frames
// too, only the app's own window counts.
function holdReads() {
  if (window !== window.top) return;
  const page = window as unknown as { received: number; release: () => void };
  const held: [RTCDataChannel, string][] = [];
  let holding = true;
  page.received = 0;
  const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void;
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
    if (holding && typeof data === 'string' && data.includes('"read"')) return void held.push([this, data]);
    send.call(this, data);
  };
  // Registered before the app's handlers, so the chunks are counted before it transfers them away.
  const PeerConnection = RTCPeerConnection;
  window.RTCPeerConnection = class extends PeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      this.addEventListener('datachannel', ({ channel }) =>
        channel.addEventListener('message', ({ data }) => (page.received += data.byteLength ?? 0)),
      );
    }
  };
  page.release = () => {
    holding = false;
    for (const [channel, data] of held) send.call(channel, data);
  };
}

// Init script: keeps the page's data channels in window.channels, its own and the peer's, so a test
// can send on them like a peer that skips the security check or breaks the protocol.
function recordChannels() {
  if (window !== window.top) return;
  const page = window as unknown as { channels: RTCDataChannel[] };
  page.channels = [];
  const create = RTCPeerConnection.prototype.createDataChannel;
  RTCPeerConnection.prototype.createDataChannel = function (this: RTCPeerConnection, ...args) {
    const channel = create.apply(this, args);
    page.channels.push(channel);
    return channel;
  };
  const PeerConnection = RTCPeerConnection;
  window.RTCPeerConnection = class extends PeerConnection {
    constructor(config?: RTCConfiguration) {
      super(config);
      this.addEventListener('datachannel', ({ channel }) => page.channels.push(channel));
    }
  };
}

// Sends on the page's first data channel, past the app: strings as they are, a number as that many bytes.
const inject = (page: Page, ...messages: (string | number)[]) =>
  page.evaluate((messages) => {
    const [channel] = (window as unknown as { channels: RTCDataChannel[] }).channels;
    for (const message of messages) {
      if (typeof message === 'string') channel!.send(message);
      else channel!.send(new Uint8Array(message));
    }
  }, messages);

const received = (page: Page) => page.evaluate(() => (window as unknown as { received: number }).received);
const release = (page: Page) => page.evaluate(() => (window as unknown as { release: () => void }).release());

// Changes sw.js and has the page's browser install it, as after a deploy while the tab is open.
async function updateWorker(page: Page) {
  await expect
    .poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('download/'))?.active))
    .toBe(true);
  swVersion++;
  await page.evaluate(async () => {
    const registration = (await navigator.serviceWorker.getRegistration('download/'))!;
    Object.assign(window, { previous: registration.active });
    await registration.update();
  });
}

// Whether the updated sw.js took over from the one that was active when updateWorker ran.
const updated = (page: Page) =>
  page.evaluate(
    async () =>
      (await navigator.serviceWorker.getRegistration('download/'))!.active !==
      (window as { previous?: ServiceWorker }).previous,
  );

// Runs fn and attaches both logs to the report, also when it fails. A closed page has none left.
async function withLogs(sender: Page, receiver: Page, fn: () => Promise<void>) {
  try {
    await fn();
  } finally {
    for (const [name, page] of [
      ['sender', sender],
      ['receiver', receiver],
    ] as const) {
      await test.info().attach(`${name} log`, { body: (await log(page).catch(() => null)) ?? '' });
    }
  }
}

// Connects and verifies that both sides show the same security check, swapped. Over a tracker the
// code proves the connection, nobody sees one.
async function connect(mode: string, sender: Page, receiver: Page, source: string) {
  await sender.setInputFiles('input[type=file]', source);
  await MODES[mode]!(sender, receiver);
  if (mode === 'tracker') return proven(sender, receiver);

  const check = (page: Page, side: string) => page.locator(`#check-${side}`).textContent();
  // Each side shows ? until it has that fingerprint, the remote one can come after the local one.
  for (const side of ['local', 'remote']) {
    await expect(sender.locator(`#check-${side}`)).toHaveText(/^([0-9A-F]{2} ){7}[0-9A-F]{2}$/, {
      timeout: 45_000,
    });
  }
  await expect(receiver.locator('#check-remote')).toHaveText((await check(sender, 'local'))!);
  await expect(receiver.locator('#check-local')).toHaveText((await check(sender, 'remote'))!);
  for (const page of [sender, receiver]) {
    await expect(page.locator('#log')).toContainText('waiting for the security check');
  }
  await expect(sender.locator('#send-status')).toHaveText('Compare the security codes above with the receiver');
  await expect(receiver.locator('#receive-status')).toHaveText('Compare the security codes above with the sender');
}

// Resolves with the download, which starts once the receiver clicked Download, and the receiver log
// at that moment.
const downloadStarts = (receiver: Page) =>
  receiver
    .waitForEvent('download', { timeout: test.info().timeout })
    .then(async (download) => ({ download, logAtStart: await log(receiver) }));

// Both sides passed the security check of tracker signaling, without showing one.
async function proven(sender: Page, receiver: Page) {
  for (const page of [sender, receiver]) {
    await expect(page.locator('#log')).toContainText('security check passed', { timeout: 45_000 });
    await expect(page.locator('#check-local')).toHaveCount(0);
  }
}

// Connects, confirms the security check on both sides unless the code proved it, and starts the download.
async function start(mode: string, sender: Page, receiver: Page, source: string) {
  await connect(mode, sender, receiver, source);
  const started = downloadStarts(receiver);
  if (mode !== 'tracker') {
    await sender.click('#confirm');
    await expect(sender.locator('#log')).toContainText("waiting for the receiver's security check");
    await expect(receiver.locator('#log')).not.toContainText('receiving');
    await receiver.click('#confirm');
  }
  // Offered, but nothing is sent before the user asks for it.
  await expect(receiver.locator('#incoming')).toContainText(source.split('/').pop()!);
  await expect(sender.locator('#log')).toContainText('waiting for the receiver to download');
  await expect(receiver.locator('#log')).not.toContainText('receiving');
  await expect(sender.locator('[data-phase=wait] #send-status')).toHaveText('Waiting for the receiver to download');
  await expect(receiver.locator('[data-phase=wait] #receive-status')).toHaveText('Click Download to save the file');
  await receiver.click('#download');
  return started;
}

// Sends the file at source and verifies the downloaded bytes. during runs once the download started.
async function transfer(
  mode: string,
  sender: Page,
  receiver: Page,
  source: string,
  size: number,
  during?: () => Promise<void>,
) {
  await withLogs(sender, receiver, async () => {
    const { download, logAtStart } = await start(mode, sender, receiver, source);
    // Streamed, not staged: 2.5 GiB can't arrive before the download manager takes over.
    if (size === LARGE_SIZE) expect(logAtStart).not.toContain('received');
    await during?.();

    expect(download.suggestedFilename()).toBe(source.split('/').pop());
    expect(await hash(await download.path())).toBe(await hash(source));
    await expect(receiver.locator('#log')).toContainText('download complete');
    await expect(sender.locator('#log')).toContainText('delivered');
    if (mode === 'tracker') {
      // The transfer used the share up, another receiver would wait for nothing.
      await expect(sender.locator('label[for=send-code]')).toHaveText('Code, no longer valid:');
      await expect(sender.locator('#copy-send-code')).toBeDisabled();
    }
    await expect(sender.locator('#send-progress')).toHaveJSProperty('value', 100);
    await expect(receiver.locator('#receive-progress')).toHaveJSProperty('value', 100);
    await expect(sender.locator('[data-phase=done] #send-status')).toHaveText('Delivered');
    await expect(receiver.locator('[data-phase=done] #receive-status')).toHaveText('Download complete');
    // Removed hidden pages release the service worker for updates.
    await expect(receiver.locator('iframe')).toHaveCount(0);
    await expectClosed(sender);
    await expectClosed(receiver);
  });
}

// A file in the test's output directory.
async function payload(content: Buffer, name = 'payload.bin') {
  const source = test.info().outputPath(name);
  await writeFile(source, content);
  return source;
}

// Interoperability and data integrity between every pair, with no server involved.
for (const from of Object.keys(BROWSERS)) {
  for (const to of Object.keys(BROWSERS)) {
    test(`offline: ${from} sends to ${to}`, async () => {
      const [sender, receiver] = await Promise.all([open(from), open(to)]);
      await transfer('offline', sender, receiver, await payload(randomBytes(SIZE)), SIZE);
      for (const page of [sender, receiver]) expect(sockets.get(page)).toEqual([]);
    });
  }
}

// Through the public STUN servers and trackers. The signaling doesn't depend on the browser pair, one
// pairing each way is enough.
for (const mode of ['manual', 'tracker']) {
  for (const [from, to] of [
    ['chromium', 'firefox'],
    ['firefox', 'chromium'],
  ] as const) {
    test(`live ${mode}: ${from} sends to ${to}`, async () => {
      const [sender, receiver] = await Promise.all([open(from), open(to)]);
      await transfer(mode, sender, receiver, await payload(randomBytes(SIZE)), SIZE);
      if (mode === 'manual') for (const page of [sender, receiver]) expect(sockets.get(page)).toEqual([]);
    });
  }
}

// The tracker from backend/, in this worker on a free port, allowing the dev server's origin.
// backend/tracker.spec.mjs tests its rules on their own.
async function ownTracker() {
  process.env.PORT = '0';
  process.env.ORIGINS = `${process.env.ORIGINS ?? ''} ${new URL(url).origin}`;
  const { server } = await import('./backend/tracker.mjs');
  if (!server.listening) await once(server, 'listening');
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

// Through the own tracker alone, without STUN. With the public ones as fallbacks, a tracker that
// doesn't understand the client would go unnoticed.
for (const [from, to] of [
  ['chromium', 'firefox'],
  ['firefox', 'chromium'],
] as const) {
  test(`own tracker: ${from} sends to ${to}`, async () => {
    const tracker = await ownTracker();
    const [sender, receiver] = await Promise.all([open(from), open(to)]);
    // With an own salt, the clock's is in the live tests.
    for (const page of [sender, receiver]) {
      await page.uncheck('#stun');
      await page.click('#servers summary');
      await page.fill('#trackers', tracker);
      await page.check('#own-salt');
      await page.fill('#salt', 'own tracker');
    }
    await transfer('tracker', sender, receiver, await payload(randomBytes(SIZE)), SIZE);
    await expect(sender.locator('#log')).toContainText(`offer via ${tracker}`);
  });

  // The code tells its window, the receiver's clock can be hours off. With the clock's salt.
  test(`own tracker: ${from} sends to ${to} with the receiver's clock 2 hours behind`, async () => {
    const tracker = await ownTracker();
    const [sender, receiver] = await Promise.all([open(from), open(to, { time: TEST_TIME - 2 * 3_600_000 })]);
    for (const page of [sender, receiver]) {
      await page.uncheck('#stun');
      await page.click('#servers summary');
      await page.fill('#trackers', tracker);
    }
    await transfer('tracker', sender, receiver, await payload(randomBytes(SIZE)), SIZE);
  });
}

test('build: chromium sends to firefox from the production build', async () => {
  const outDir = test.info().outputPath('dist');
  await build({ logLevel: 'silent', build: { outDir, emptyOutDir: true } });
  const site = await preview({ logLevel: 'silent', build: { outDir }, preview: { port: 0 } });
  try {
    const base = site.resolvedUrls!.local[0]!;
    const [sender, receiver] = await Promise.all([open('chromium', { base }), open('firefox', { base })]);
    await transfer('offline', sender, receiver, await payload(randomBytes(SIZE)), SIZE);
  } finally {
    await site.close();
  }
});

for (const name of Object.keys(BROWSERS)) {
  test(`servers: ${name} skips invalid lines, a reload brings back the defaults`, async () => {
    const page = await open(name);
    const core = () =>
      page.evaluate(
        (path) => import(path).then(({ settings }) => [settings.stunServers, settings.trackers]),
        '/src/core.ts',
      );
    await page.click('#servers summary');
    // Both would make the constructors throw.
    await page.fill('#stun-servers', 'stun:stun.example:99999');
    await page.fill('#trackers', 'tracker.example\nwss://tracker.example/#\nwss://tracker.example');
    await expect(page.locator('#servers')).toContainText('accepts: stun:stun.example:99999');
    await expect(page.locator('#servers')).toContainText('without #: tracker.example, wss://tracker.example/#');
    expect(await core()).toEqual([[], ['wss://tracker.example']]);

    await page.uncheck('#stun');
    await page.check('#own-salt');
    await page.fill('#salt', 'salt');
    await page.reload();
    await page.click('#servers summary');
    await expect(page.locator('#trackers')).toHaveValue(/^wss:\/\/tracker\.pagequit\.net\n/);
    await expect(page.locator('#stun')).toBeChecked();
    await expect(page.locator('#own-salt')).not.toBeChecked();
    await expect(page.locator('#salt')).toHaveCount(0);
    expect((await core())[1]).toContain('wss://tracker.webtorrent.dev');

    await page.fill('#receive-code', 'code');
    await page.fill('#trackers', '');
    await expect(page.locator('#receive')).toBeDisabled();
    await page.click('#reset-servers');
    await expect(page.locator('#receive')).toBeEnabled();
    expect((await core())[1]).toContain('wss://tracker.webtorrent.dev');
  });

  test(`servers: ${name} notes while no STUN server would be used`, async () => {
    const page = await open(name);
    await expect(page.locator('#no-stun')).toHaveCount(0);
    await page.uncheck('#stun');
    await expect(page.locator('#no-stun')).toHaveText(
      'STUN is off: only devices on the same network or VPN can connect.',
    );
    await page.check('#stun');
    await page.click('#servers summary');
    // A line this browser rejects is no server either.
    await page.fill('#stun-servers', 'stun:stun.example:99999');
    await expect(page.locator('#no-stun')).toHaveText(
      'No STUN server under Servers: only devices on the same network or VPN can connect.',
    );
    await page.click('#reset-servers');
    await expect(page.locator('#no-stun')).toHaveCount(0);
  });

  // Only the STUN server in use learns the address. 192.0.2.1 is reserved for documentation and never
  // answers, a connection with it would wait ICE_TIMEOUT in src/core.ts. The probe passes it over
  // once, later connections go straight to the one that answered, until it stops.
  test(`stun: ${name} uses the first STUN server that answers, the next once it stops`, async () => {
    const page = await open(name);
    const first = await fakeStun();
    const servers = [
      'stun:192.0.2.1:3478',
      ...[first, stun].map((socket) => `stun:${LOCAL_ADDRESS}:${socket.address().port}`),
    ];
    await page.click('#servers summary');
    await page.fill('#stun-servers', servers.join('\n'));
    await page.setInputFiles('input[type=file]', await payload(Buffer.alloc(1)));
    await page.click('#send-manual summary');
    // The offer's SDP, how long it took and the STUN servers of the page's open connection.
    const offer = async () => {
      const start = Date.now();
      await page.click('#create-offer');
      await expect(page.locator('#offer')).toHaveValue(/.+/, { timeout: 15_000 });
      return {
        sdp: Buffer.from(await page.inputValue('#offer'), 'base64').toString(),
        ms: Date.now() - start,
        servers: await page.evaluate(() =>
          (window as unknown as { peers: RTCPeerConnection[] }).peers
            .filter((pc) => pc.signalingState !== 'closed')
            .flatMap((pc) => pc.getConfiguration().iceServers!.flatMap(({ urls }) => urls)),
        ),
      };
    };

    const probed = await offer();
    expect(probed.ms).toBeGreaterThanOrEqual(PROBE_TIMEOUT);
    expect(probed.sdp).toContain(`${PUBLIC_ADDRESS} `);
    expect(probed.servers).toEqual([servers[1]]);
    const known = await offer();
    expect(known.ms).toBeLessThan(PROBE_TIMEOUT);
    expect(known.servers).toEqual([servers[1]]);

    first.close();
    const stopped = await offer();
    expect(stopped.sdp).not.toContain(`${PUBLIC_ADDRESS} `);
    const next = await offer();
    expect(next.sdp).toContain(`${PUBLIC_ADDRESS} `);
    expect(next.servers).toEqual([servers[2]]);
  });

  // A probe serves the sessions waiting for it. A new session takes it over, one without STUN stops
  // it: the server after the one it was at hears nothing. 192.0.2.x never answer.
  test(`stun: ${name} probing stops once no session waits for it`, async () => {
    const page = await open(name);
    const fakes = [await fakeStun(), await fakeStun()];
    const requests = [0, 0];
    for (const [i, socket] of fakes.entries()) socket.on('message', () => requests[i]!++);
    const fake = (i: number) => `stun:${LOCAL_ADDRESS}:${fakes[i]!.address().port}`;
    const offer = async () => {
      await expect(page.locator('#offer')).toHaveValue(/.+/, { timeout: 15_000 });
      return Buffer.from(await page.inputValue('#offer'), 'base64').toString();
    };
    await page.click('#servers summary');
    await page.setInputFiles('input[type=file]', await payload(Buffer.alloc(1)));
    await page.click('#send-manual summary');

    await page.fill('#stun-servers', `stun:192.0.2.1:3478\n${fake(0)}`);
    await page.click('#create-offer');
    await page.waitForTimeout(PROBE_TIMEOUT / 4);
    await page.click('#create-offer');
    expect(await offer()).toContain(`${PUBLIC_ADDRESS} `);

    await page.fill('#stun-servers', `stun:192.0.2.2:3478\n${fake(1)}`);
    await page.click('#create-offer');
    await page.waitForTimeout(PROBE_TIMEOUT / 4);
    await page.uncheck('#stun');
    await page.click('#create-offer');
    expect(await offer()).not.toContain(`${PUBLIC_ADDRESS} `);
    await page.waitForTimeout(PROBE_TIMEOUT * 1.5);
    expect(requests[1]).toBe(0);
    for (const socket of fakes) socket.close();
  });

  test(`update: ${name} receives after sw.js changed`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await updateWorker(receiver);
    await expect.poll(() => updated(receiver)).toBe(true);
    await transfer('offline', sender, receiver, source, SIZE);
  });

  test(`update: ${name} keeps a running download when sw.js changes`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name, { init: holdReads })]);
    const source = await payload(randomBytes(HELD_SIZE));

    await transfer('offline', sender, receiver, source, HELD_SIZE, async () => {
      // Paused at the window, so the transfer is guaranteed to still run during the update.
      await expect.poll(() => received(receiver)).toBe(WINDOW);
      await updateWorker(receiver);
      // The update has to wait instead of replacing the worker that feeds the download.
      await expect
        .poll(() =>
          receiver.evaluate(async () => !!(await navigator.serviceWorker.getRegistration('download/'))?.waiting),
        )
        .toBe(true);
      expect(await updated(receiver)).toBe(false);
      await release(receiver);
    });
    // Released once the download is complete, so the update takes over.
    await expect.poll(() => updated(receiver)).toBe(true);
  });

  test(`cancel: ${name} stops receiving when the download is cancelled`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(Buffer.alloc(RUNNING_SIZE));

    await withLogs(sender, receiver, async () => {
      const { download } = await start('offline', sender, receiver, source);
      await download.cancel();
      // A transfer that already finished would report no failure.
      expect(await download.failure()).toBe('canceled');
      await expect(receiver.locator('#log')).toContainText('download cancelled');
      await expect(receiver.locator('[data-phase=stopped] #receive-status')).toHaveText('Download cancelled');
      await expect(receiver.locator('iframe')).toHaveCount(0);
      expect(await log(receiver)).not.toContain('download complete');
      // The window keeps the sender from having sent everything before it hears about the cancel.
      await expect(sender.locator('#send-error')).toHaveText('receiver stopped: download cancelled');
      expect(await log(sender)).not.toMatch(/ sent$/m);
      await expectClosed(sender);
      await expectClosed(receiver);
    });
  });

  // Proves the sender's window: the receiver only holds back its { read } reports, its download
  // manager still reads. Memory bounds of a really slow disk are beyond what a test can observe.
  test(`flow: ${name} sender waits while the receiver reports no reads`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name, { init: holdReads })]);
    const source = await payload(randomBytes(HELD_SIZE));

    await transfer('offline', sender, receiver, source, HELD_SIZE, async () => {
      await expect.poll(() => received(receiver)).toBe(WINDOW);
      // Proving that nothing more comes needs a moment, the sender fills the window in milliseconds.
      await receiver.waitForTimeout(1000);
      expect(await received(receiver)).toBe(WINDOW);
      await release(receiver);
    });
  });

  test(`progress: ${name} follows the shared file, not a later pick`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(randomBytes(100_000));

    await withLogs(sender, receiver, async () => {
      await start('offline', sender, receiver, source);
      await expect(sender.locator('#log')).toContainText('delivered');
      await expect(sender.locator('#send-file')).toHaveCount(0);
      const other = { name: 'other.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(200_000) };
      await sender.setInputFiles('input[type=file]', other);
      await expect(sender.locator('#send-progress')).toHaveJSProperty('value', 100);
      // The status names the file it belongs to, not the one picked now.
      await expect(sender.locator('#send-file')).toHaveText('payload.bin');
      await expect(sender.locator('#send-status')).toHaveText('Delivered');
    });
  });

  // The edges of the chunking and the window, and a name the Content-Disposition header has to encode.
  for (const [what, file, size] of [
    // Read whole before the browser takes the download, see DOWNLOAD_GRACE in src/download.ts.
    ['an empty file', 'empty.bin', 0],
    ['a one byte file', 'one.bin', 1],
    // Firefox would save a % as _.
    ['a file one byte past the window', "l'été (1) 🚀.bin", WINDOW + 1],
  ] as const) {
    test(`boundary: ${name} sends ${what}`, async () => {
      const [sender, receiver] = await Promise.all([open(name), open(name)]);
      await transfer('offline', sender, receiver, await payload(randomBytes(size), file), size);
    });
  }

  // When the browser takes a download is beyond the test, how long the frame stays is not: on the
  // paused clock the download's frame stays, so the download has to arrive, and goes after exactly
  // DOWNLOAD_GRACE. The frame holding the worker goes right away, it would block an update.
  test(`boundary: ${name} keeps a finished download's frame for DOWNLOAD_GRACE`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);

    await withLogs(sender, receiver, async () => {
      await connect('offline', sender, receiver, await payload(Buffer.alloc(0), 'empty.bin'));
      await sender.click('#confirm');
      await receiver.click('#confirm');
      await expect(receiver.locator('#incoming')).toContainText('empty.bin');
      await receiver.clock.pauseAt(await receiver.evaluate(() => Date.now() + 1));
      const started = downloadStarts(receiver);
      await receiver.click('#download');
      await expect(receiver.locator('#log')).toContainText('download complete');
      const frames = receiver.locator('iframe');
      await expect(frames).toHaveCount(1);
      await expect(frames).toHaveAttribute('src', /^download\/./);
      const { download } = await started;
      expect(await hash(await download.path())).toBe(await hash(test.info().outputPath('empty.bin')));
      await receiver.clock.runFor(DOWNLOAD_GRACE - 1);
      await expect(frames).toHaveCount(1);
      await receiver.clock.runFor(1);
      await expect(frames).toHaveCount(0);
    });
  });

  test(`copy: ${name} selects the text when the browser blocks the clipboard`, async () => {
    const sender = await open(name, {
      init: () => {
        navigator.clipboard.writeText = () => Promise.reject(new DOMException('blocked', 'NotAllowedError'));
      },
    });

    await withLogs(sender, sender, async () => {
      await sender.uncheck('#stun');
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#send-manual summary');
      await sender.click('#create-offer');
      await expect(sender.locator('#offer')).toHaveValue(/.+/);
      await sender.click('#copy-offer');
      await expect(sender.locator('#copy-offer')).toHaveText('Copy failed');
      await expect(sender.locator('#send-manual [role=alert]')).toHaveText(
        'The browser blocked copying. The offer is selected, copy it yourself.',
      );
      const offer = sender.locator('#offer');
      expect(await offer.evaluate((area: HTMLTextAreaElement) => area.selectionEnd - area.selectionStart)).toBe(
        (await offer.inputValue()).length,
      );
    });
  });

  // Share, Receive and the manual exchange each start a session, a new one ends the one before.
  test(`session: ${name} a new operation ends the previous one`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(randomBytes(100_000));

    await withLogs(sender, receiver, async () => {
      for (const page of [sender, receiver]) await page.uncheck('#stun');
      await sender.setInputFiles('input[type=file]', source);
      await sender.click('#share');
      await expect(sender.locator('#send-code')).toHaveText(/.+/);
      const first = await sender.locator('#send-code').textContent();
      await sender.click('#share');
      await expect(sender.locator('#send-code')).not.toHaveText(first!);
      await receiver.fill('#receive-code', 'nobodyhere0');
      await receiver.click('#receive');
      await expect.poll(() => sockets.get(receiver)!.length).toBeGreaterThan(0);
      // The log tells the sessions apart.
      await expect(sender.locator('#log')).toContainText(
        /--- share payload\.bin via tracker ---[\s\S]*--- share payload/,
      );
      await expect(receiver.locator('#log')).toContainText('--- receive via tracker ---');

      // Closes all of the above, transfer checks that.
      await transfer('offline', sender, receiver, source, 100_000);
      await expect(sender.locator('#send-code')).toHaveCount(0);
    });
  });

  test(`check: ${name} accepts nothing before the receiver confirmed`, async () => {
    const [sender, receiver] = await Promise.all([open(name, { init: recordChannels }), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      let downloads = 0;
      receiver.on('download', () => downloads++);
      await connect('offline', sender, receiver, source);
      // What a man in the middle could send without waiting for anyone's confirmation.
      await inject(sender, JSON.stringify({ name: 'injected.bin', size: 4 }), 4);
      await sender.click('#confirm');
      await expect(sender.locator('#log')).toContainText("waiting for the receiver's security check");
      // Proving that nothing starts needs a moment, a download would start within milliseconds.
      await receiver.waitForTimeout(1000);
      expect(await log(receiver)).not.toContain('receiving');
      expect(await log(sender)).not.toContain('sending');
      expect(downloads).toBe(0);

      const started = downloadStarts(receiver);
      await receiver.click('#confirm');
      await receiver.click('#download');
      const { download } = await started;
      expect(download.suggestedFilename()).toBe('payload.bin');
      expect(await hash(await download.path())).toBe(await hash(source));
      await expect(sender.locator('#log')).toContainText('delivered');
      expect(downloads).toBe(1);
    });
  });

  test(`check: ${name} offers nothing before the sender confirmed`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name, { init: recordChannels })]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await connect('offline', sender, receiver, source);
      // A receiver that skips its own check and asks for the file right away.
      await inject(receiver, JSON.stringify({ ok: true }), JSON.stringify({ start: true }));
      await sender.waitForTimeout(1000);
      expect(await log(sender)).not.toContain('offered');

      await sender.click('#confirm');
      await expect(sender.locator('#log')).toContainText('waiting for the receiver to download');
      // The early start counted for nothing, the sender waits for one after its offer.
      await sender.waitForTimeout(500);
      expect(await log(sender)).not.toContain('sending');
    });
  });

  // Sealing keeps a man in the middle without the code out (see the next test), the proofs hold even
  // against one that opens and seals the signaling. They are genuine, made with the right key, only
  // the fingerprints they cover give the man in the middle away. Whoever verifies first ends its
  // connection, the other side may never get the proof then, but neither passes.
  test(`check: ${name} both sides reject a man in the middle that relays the proofs`, async () => {
    const [sender, receiver, middle] = await Promise.all([open(name), open(name), open(name, { init: middleman })]);
    const [toSender, toReceiver] = await Promise.all([announces(sender), announces(receiver)]);

    await withLogs(sender, receiver, async () => {
      for (const page of [sender, receiver]) await page.uncheck('#stun');
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      const code = (await sender.locator('#send-code').textContent())!;
      await receiver.fill('#receive-code', code);
      await receiver.click('#receive');
      await interpose(middle, code, toSender, toReceiver);

      await expect(sender.locator('#log')).toContainText('waiting for the next receiver', { timeout: 15_000 });
      await expect(receiver.locator('#log')).toContainText('looking again', { timeout: 15_000 });
      expect(await relayed(middle)).toBeGreaterThan(0);
      expect(`${await log(sender)}${await log(receiver)}`).toContain(
        'security check failed, the peer does not know the code',
      );
      for (const page of [sender, receiver]) {
        expect(await log(page)).not.toContain('security check passed');
        await expect(page.locator('#check-local')).toHaveCount(0);
      }
      expect(await log(sender)).not.toContain('offered');
    });
  });

  test(`check: ${name} sender rejects its own proof sent back`, async () => {
    const [sender, middle] = await Promise.all([open(name), open(name, { init: middleman })]);
    const toSender = await announces(sender);

    await withLogs(sender, sender, async () => {
      await sender.uncheck('#stun');
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      await interpose(middle, (await sender.locator('#send-code').textContent())!, toSender);

      await expect(sender.locator('#log')).toContainText('security check failed, the peer does not know the code', {
        timeout: 15_000,
      });
      expect(await relayed(middle)).toBe(1);
      expect(await log(sender)).not.toContain('security check passed');
      expect(await log(sender)).not.toContain('offered');
    });
  });

  // A tracker sees all signaling, without the code it can read none of it nor get anything answered:
  // not a well-formed SDP of its own, not the receiver's sealed offer passed off as an answer.
  test(`check: ${name} a man in the middle without the code learns no address and connects nobody`, async () => {
    const [sender, receiver, middle] = await Promise.all([open(name), open(name), open(name, { init: middleman })]);
    const [toSender, toReceiver] = await Promise.all([announces(sender), announces(receiver)]);
    const binary = () => randomBytes(20).toString('latin1');

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      await receiver.fill('#receive-code', (await sender.locator('#send-code').textContent())!);
      await receiver.click('#receive');

      const { msg, ws } = await first(toReceiver, (msg) => msg.offers);
      const [{ offer, offer_id }] = msg.offers;
      expect(offer.sdp).not.toContain('a=fingerprint');
      expect(offer.sdp).not.toContain('candidate');
      type Hosting = { middle: Middle };
      const own = await middle.evaluate(() => (window as unknown as Hosting).middle.offer(true));
      const answer = await middle.evaluate((sdp) => (window as unknown as Hosting).middle.answer(sdp), own);
      for (const sdp of [answer, offer.sdp]) {
        const reply = {
          action: 'announce',
          info_hash: msg.info_hash,
          peer_id: binary(),
          offer_id,
          answer: { type: 'answer', sdp },
        };
        ws.send(JSON.stringify(reply));
      }
      const started = await first(toSender, (msg) => msg.event === 'started');
      const forged = { action: 'announce', info_hash: started.msg.info_hash, peer_id: binary(), offer_id: binary() };
      started.ws.send(JSON.stringify({ ...forged, offer: { type: 'offer', sdp: own } }));

      await expect.poll(async () => (await log(receiver))!.match(/answer without the code/g)?.length ?? 0).toBe(2);
      await expect(sender.locator('#log')).toContainText('offer without the code');
      expect(await log(receiver)).not.toContain('answer via');
      expect(toSender.some(({ msg }) => msg.answer)).toBe(false);
      expect(await openPeers(sender)).toBe(0);
    });
  });

  test(`protocol: ${name} receiver refuses an offer that isn't a file`, async () => {
    const [sender, receiver] = await Promise.all([open(name, { init: recordChannels }), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await connect('offline', sender, receiver, source);
      await receiver.click('#confirm');
      await inject(sender, JSON.stringify({ name: 1, size: 2 }));
      await expect(receiver.locator('#receive-error')).toHaveText('the sender offered no valid file');
      await expect(receiver.locator('#download')).toHaveCount(0);
      await expectClosed(receiver);
    });
  });

  test(`protocol: ${name} receiver fails a download with more bytes than offered`, async () => {
    const [sender, receiver] = await Promise.all([open(name, { init: recordChannels }), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await connect('offline', sender, receiver, source);
      await receiver.click('#confirm');
      await inject(sender, JSON.stringify({ name: 'twenty.bin', size: 20_000 }));
      const started = downloadStarts(receiver);
      await receiver.click('#download');
      // The download only starts with the first bytes.
      await inject(sender, 10_000);
      const { download } = await started;
      await inject(sender, 10_001);
      await expect(receiver.locator('#receive-error')).toHaveText(
        'download failed: the sender sent more than it offered',
      );
      await expect(receiver.locator('iframe')).toHaveCount(0);
      // Firefox leaves the download stalled instead of failing it, see TODO.md.
      if (name === 'chromium') expect(await download.failure()).not.toBeNull();
      await expectClosed(receiver);
    });
  });

  test(`protocol: ${name} manual exchange reports a broken offer and answer`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
    await sender.uncheck('#stun');
    await sender.click('#send-manual summary');
    await sender.click('#create-offer');
    await expect(sender.locator('#offer')).toHaveValue(/.+/);
    await sender.fill('#answer-input', 'not an answer');
    await sender.click('#accept-answer');
    await expect(sender.locator('#send-error')).toHaveText(/^not a valid answer/);

    await receiver.click('#receive-manual summary');
    await receiver.fill('#offer-input', btoa('v=0 but nothing else'));
    await receiver.click('#create-answer');
    await expect(receiver.locator('#receive-error')).toHaveText('not a valid offer, copy all of it');
    await expectClosed(receiver);
  });

  // An offer that can't be answered used to keep the share busy forever.
  test(`live tracker: ${name} sender goes on after an unusable offer`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', source);
      await sender.click('#share');
      await expect(sender.locator('#log')).toContainText(`waiting on ${TRACKER}`);
      const code = (await sender.locator('#send-code').textContent())!;
      const garbage = await announceGarbage(code);
      await expect(sender.locator('#log')).toContainText('unusable offer');
      await expect(sender.locator('#log')).toContainText('waiting for the next receiver');
      garbage.close();

      await receiver.fill('#receive-code', code);
      await receiver.click('#receive');
      await proven(sender, receiver);
      const started = downloadStarts(receiver);
      await receiver.click('#download');
      const { download } = await started;
      expect(await hash(await download.path())).toBe(await hash(source));
      await expect(sender.locator('#log')).toContainText('delivered');
    });
  });

  // The 6 minutes only limit finding each other, a receiver connected by then still gets the file.
  test(`live tracker: ${name} a receiver connected before the expiry downloads after it`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', source);
      await MODES.tracker!(sender, receiver);
      await proven(sender, receiver);
      await Promise.all([sender, receiver].map((page) => page.clock.fastForward('06:00')));
      for (const page of [sender, receiver]) {
        await expect.poll(() => sockets.get(page)!.filter((ws) => !ws.isClosed()).length).toBe(0);
      }
      await expect(sender.locator('label[for=send-code]')).toHaveText('Code, no longer valid:');

      const started = downloadStarts(receiver);
      await receiver.click('#download');
      const { download } = await started;
      expect(await hash(await download.path())).toBe(await hash(source));
      await expect(sender.locator('#log')).toContainText('delivered');
      await expect(sender.locator('#send-error')).toHaveCount(0);
      await expect(receiver.locator('#receive-error')).toHaveCount(0);
    });
  });

  // Trackers that keep the socket open but turn the announcement down used to leave both sides waiting.
  test(`tracker: ${name} reports trackers that reject the announcement`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const trackers = await Promise.all(
      [sender, receiver].map((page) => mockTrackers(page, () => ({ 'failure reason': 'not here' }))),
    );
    const rejected =
      /^no tracker accepted it \((wss:\S+: not here; ){2}wss:\S+: not here\), check the list under Servers/;

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      await expect(sender.locator('#send-error')).toHaveText(rejected);
      await receiver.fill('#receive-code', (await sender.locator('#send-code').textContent())!);
      await receiver.click('#receive');
      await expect(receiver.locator('#receive-error')).toHaveText(rejected);
      await expect
        .poll(() => trackers.map(({ sockets, open }) => [sockets.length, open]))
        .toEqual([
          [3, 0],
          [3, 0],
        ]);
    });
  });

  // Only the tracker in use learns about the share, the next one only once that one failed it.
  test(`tracker: ${name} sender stays on the first tracker that accepts it`, async () => {
    const sender = await open(name);
    const urls = ['wss://one.test', 'wss://two.test', 'wss://three.test'];
    const trackers: Awaited<ReturnType<typeof mockTrackers>> = await mockTrackers(sender, ({ info_hash }, ws) =>
      ws === trackers.sockets[0] ? { 'failure reason': 'not here' } : { action: 'announce', interval: 120, info_hash },
    );

    await withLogs(sender, sender, async () => {
      await sender.click('#servers summary');
      await sender.fill('#trackers', urls.join('\n'));
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      await expect(sender.locator('#log')).toContainText(`rejected by ${urls[0]}: not here`);
      await expect(sender.locator('#log')).toContainText(`waiting on ${urls[1]}`);
      // A third one would come within milliseconds.
      await sender.waitForTimeout(1000);
      expect(trackers.sockets.length).toBe(2);

      trackers.sockets[1]!.close();
      await expect(sender.locator('#log')).toContainText(`waiting on ${urls[2]}`);
      await expect(sender.locator('#send-error')).toHaveCount(0);
    });
  });

  // The sender is on the first tracker that accepted it, the receiver goes on until it finds it there.
  // The trackers it passed keep its offer, in case the sender comes.
  test(`tracker: ${name} receiver walks the trackers until one has a seeder`, async () => {
    const receiver = await open(name);
    const urls = ['wss://one.test', 'wss://two.test', 'wss://three.test'];
    const trackers: Awaited<ReturnType<typeof mockTrackers>> = await mockTrackers(receiver, ({ info_hash }, ws) => ({
      action: 'announce',
      interval: 120,
      info_hash,
      complete: ws === trackers.sockets[1] ? 1 : 0,
    }));

    await withLogs(receiver, receiver, async () => {
      await receiver.uncheck('#stun');
      await receiver.click('#servers summary');
      await receiver.fill('#trackers', urls.join('\n'));
      await receiver.fill('#receive-code', 'somecode123');
      await receiver.click('#receive');
      await expect(receiver.locator('#log')).toContainText(`looking on ${urls[1]}`);
      // A third one would come within milliseconds.
      await receiver.waitForTimeout(1000);
      expect([trackers.sockets.length, trackers.open]).toEqual([2, 2]);

      // The sender lost the second one, its next reply has no seeder.
      trackers.sockets[1]!.send(JSON.stringify({ action: 'announce', interval: 120, complete: 0 }));
      await expect(receiver.locator('#log')).toContainText(`looking on ${urls[2]}`);
      expect([trackers.sockets.length, trackers.open]).toEqual([3, 3]);
      await expect(receiver.locator('#receive-error')).toHaveCount(0);
      // None has it any more, the search goes on but says so.
      await expect(receiver.locator('[data-phase=retry] #receive-status')).toHaveText(
        'No sender with this code on any tracker. Check the code, still looking',
      );
      // A sender showed up, busy with another receiver maybe: the code was right.
      trackers.sockets[2]!.send(JSON.stringify({ action: 'announce', interval: 120, complete: 1 }));
      await expect(receiver.locator('[data-phase=wait] #receive-status')).toHaveText(
        'Found the share on three.test, waiting for the sender to answer',
      );
    });
  });

  // Anyone with the code can send offers no browser can parse, as many as they like. The share lets
  // go of each one's connection and keeps using the tracker. Without the code they get no connection.
  test(`tracker: ${name} sender keeps nothing of repeated unusable offers`, async () => {
    const sender = await open(name, { init: countAbortListeners });
    const trackers = await mockTrackers(sender, ({ info_hash }) => ({ action: 'announce', interval: 120, info_hash }));
    const listeners = () =>
      sender.evaluate(() => (window as unknown as { abortListeners: () => number }).abortListeners());
    const unusable = async () => (await log(sender))!.match(/unusable offer/g)?.length ?? 0;

    await withLogs(sender, sender, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      const code = (await sender.locator('#send-code').textContent())!;
      await expect.poll(() => trackers.sockets.length).toBe(1);
      for (let offers = 1; offers <= 25; offers++) {
        trackers.sockets[0]!.send(garbageOffer(code));
        await expect.poll(unusable).toBe(offers);
        // Once it accepted the announcement, a failure only concerns that one message.
        if (offers === 1) trackers.sockets[0]!.send(JSON.stringify({ 'failure reason': 'slow down' }));
      }
      for (let offers = 0; offers < 5; offers++) trackers.sockets[0]!.send(garbageOffer());
      await expect.poll(async () => (await log(sender))!.match(/offer without the code/g)?.length ?? 0).toBe(5);
      expect(await unusable()).toBe(25);
      await expect(sender.locator('#log')).toContainText(': slow down');
      await expect(sender.locator('#log')).not.toContainText('rejected by');
      await expect(sender.locator('#send-error')).toHaveCount(0);
      // The tracker socket's and the expiry's, none for the closed connections.
      expect(await listeners()).toBe(2);
    });
  });

  // The info_hash tells which salt a share took: the window its code ends with, or that and the own
  // salt, trimmed and NFC. A code made late in a window still lasts 6 minutes. The salt stays as it is
  // while a share runs, a search lets it be fixed for the next Receive.
  test(`salt: ${name} a share takes the clock's salt or the own one, which stays while it runs`, async () => {
    const sender = await open(name);
    const hashes: string[] = [];
    await mockTrackers(sender, (msg) => {
      if (msg.event === 'started') hashes.push(msg.info_hash as string);
      return { action: 'announce', interval: 120, info_hash: msg.info_hash };
    });
    const label = sender.locator('label[for=send-code]');
    const valid = /^\s*Code, give this to the receiver, valid until .+:\s*$/;
    // The time as the label writes it, in the page's locale and time zone.
    const time = (at: number) =>
      sender.evaluate(
        (at) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }).replaceAll(' ', '\u00a0'),
        at,
      );
    // The code and info_hash of the share start begins, by default a click on Share.
    const share = async (start = () => sender.click('#share')) => {
      const count = hashes.length;
      await start();
      await expect.poll(() => hashes.length).toBe(count + 1);
      return { code: (await sender.locator('#send-code').textContent())!, hash: hashes.at(-1) };
    };

    await withLogs(sender, sender, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      const first = await share();
      expect(first.hash).toBe(swarm(first.code));
      await expect(label).toHaveText(valid);
      // toHaveText takes a no-break space for any space, the text itself has to have it.
      expect(await label.textContent()).toMatch(new RegExp(`${UNTIL}:`));

      // 12:05:30, half a minute before the window ends. Still valid for 6 minutes, until 12:11.
      await sender.clock.fastForward('05:29');
      const late = await share();
      expect(late.code.at(-1)).toBe(first.code.at(-1));
      expect(late.hash).toBe(swarm(late.code));
      await expect(label).toHaveText(valid);
      expect(await label.textContent()).toContain(`until ${await time(Date.UTC(2026, 0, 1, 12, 11, 30))}:`);

      await sender.clock.fastForward('06:00');
      await expect(label).toHaveText('Code, no longer valid:');
      const next = await share();
      expect(next.code.at(-1)).not.toBe(first.code.at(-1));
      expect(next.hash).toBe(swarm(next.code));

      // The switch, and the salt with Generate while it's on.
      const locked = async (disabled: boolean) => {
        const ids = (await sender.isChecked('#own-salt')) ? ['#own-salt', '#salt', '#generate-salt'] : ['#own-salt'];
        for (const id of ids) await expect(sender.locator(id)).toBeEnabled({ enabled: !disabled });
      };
      await locked(true);
      await sender.clock.fastForward('06:00');
      await expect(label).toHaveText('Code, no longer valid:');
      await locked(false);

      await sender.check('#own-salt');
      await expect(sender.locator('#share')).toBeDisabled();
      await sender.fill('#salt', '  ');
      await expect(sender.locator('#salt')).toHaveAttribute('aria-invalid', 'true');
      await expect(sender.locator('#share')).toBeDisabled();
      // ü decomposed, u and a combining diaeresis.
      await sender.fill('#salt', ' Gru\u0308ße ');
      await expect(sender.locator('#salt')).toHaveAttribute('aria-invalid', 'false');
      const own = await share();
      expect(own.hash).toBe(swarm(own.code, 'Grüße'));
      await expect(label).toHaveText(/^\s*Code, give this and your salt to the receiver, valid until .+:\s*$/);
      await locked(true);

      // 16 of the code's characters.
      await sender.clock.fastForward('06:00');
      await locked(false);
      await sender.click('#generate-salt');
      const generated = await sender.inputValue('#salt');
      expect(generated).toMatch(/^[0-9a-zA-Z]{16}$/);
      const resalted = await share();
      expect(resalted.hash).toBe(swarm(resalted.code, generated));

      // What can't be a code is told right away, that search is over.
      await sender.fill('#receive-code', 'abcdefghij');
      await sender.click('#receive');
      await expect(sender.locator('#receive-error')).toHaveText('a code has 11 letters and digits, check it');
      await locked(false);

      await sender.fill('#receive-code', 'abcdefghijk');
      await sender.click('#receive');
      await expect.poll(() => hashes).toContain(swarm('abcdefghijk', generated));
      await locked(false);
      await sender.fill('#salt', 'fixed');
      await sender.click('#receive');
      await expect.poll(() => hashes).toContain(swarm('abcdefghijk', 'fixed'));
    });
  });

  // On the sender until the transfer is over. The receiver's search is over once connected, so its
  // salt can always change.
  test(`salt: ${name} stays on the sender while the peers are connected`, async () => {
    const tracker = await ownTracker();
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    for (const page of [sender, receiver]) {
      await page.uncheck('#stun');
      await page.click('#servers summary');
      await page.fill('#trackers', tracker);
      await page.check('#own-salt');
      await page.fill('#salt', 'salt');
    }
    const locked = (pages: Page[], disabled: boolean) =>
      Promise.all(
        pages.flatMap((page) =>
          ['#own-salt', '#salt', '#generate-salt'].map((id) =>
            expect(page.locator(id)).toBeEnabled({ enabled: !disabled }),
          ),
        ),
      );

    await withLogs(sender, receiver, async () => {
      await connect('tracker', sender, receiver, await payload(randomBytes(1000)));
      await expect(sender.locator('#send-status')).toHaveText('Waiting for the receiver to download');
      await expect(receiver.locator('#receive-status')).toHaveText('Click Download to save the file');
      await locked([sender], true);
      await locked([receiver], false);

      const started = downloadStarts(receiver);
      await receiver.click('#download');
      await started;
      await expect(sender.locator('#send-status')).toHaveText('Delivered');
      await expect(receiver.locator('#receive-status')).toHaveText('Download complete');
      await locked([sender, receiver], false);
    });
  });

  // Trackers drop a peer that doesn't announce again on their interval, the defaults after 2 to 3
  // minutes. A code nobody uses still ends after 6 minutes, on both sides.
  test(`tracker: ${name} both sides announce again until they give up after 6 minutes`, async () => {
    const pages = await Promise.all([open(name), open(name)]);
    const [sender, receiver] = pages as [Page, Page];
    // biome-ignore lint/suspicious/noExplicitAny: raw tracker messages, the test reads nested fields as it needs them
    const announced = pages.map(() => [] as Record<string, any>[]);
    // 0 would announce in a loop, the app waits 30 s at least.
    const trackers = await Promise.all(
      pages.map(async (page, i) => {
        return mockTrackers(page, (msg) => {
          announced[i]!.push(msg);
          return { action: 'announce', interval: 0, info_hash: msg.info_hash };
        });
      }),
    );
    const again = () => announced.map((msgs) => msgs.filter((msg) => !msg.event));
    const fastForward = (ms: number) => Promise.all(pages.map((page) => page.clock.fastForward(ms)));

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      await expect(sender.locator('label[for=send-code]')).toHaveText(/valid until \d/);
      await receiver.fill('#receive-code', (await sender.locator('#send-code').textContent())!);
      await receiver.click('#receive');
      // The sender on the first tracker, the receiver on all of them: the mocks report no seeder.
      await expect.poll(() => announced.map((msgs) => msgs.length)).toEqual([1, 3]);
      // Until the replies with the interval reached the pages, and any early announce the test.
      await sender.waitForTimeout(500);
      await fastForward(25_000);
      await sender.waitForTimeout(500);
      expect(again().map((msgs) => msgs.length)).toEqual([0, 0]);
      await fastForward(5_000);
      await expect.poll(() => again().map((msgs) => msgs.length)).toEqual([1, 3]);
      // The receiver's offers again, a busy sender may have dropped them.
      const offers = announced[1]!.filter((msg) => msg.event === 'started').map((msg) => msg.offers[0].offer_id);
      expect(
        again()[1]!
          .map((msg) => msg.offers[0].offer_id)
          .sort(),
      ).toEqual(offers.sort());

      await fastForward(330_000);
      await expect(sender.locator('#send-error')).toHaveText(
        new RegExp(`^nobody received the file ${UNTIL}, share it again$`),
      );
      await expect(sender.locator('label[for=send-code]')).toHaveText('Code, no longer valid:');
      await expect(sender.locator('#copy-send-code')).toBeDisabled();
      await expect(receiver.locator('#receive-error')).toHaveText(
        new RegExp(`^no sender answered ${UNTIL}, ask the sender for a new code$`),
      );
      await expect.poll(() => trackers.map(({ open }) => open)).toEqual([0, 0]);
      await expectClosed(sender);
      await expectClosed(receiver);
    });
  });

  // Each expiry used to hold its session until it ran out, a failed receiver its connections.
  test(`tracker: ${name} sessions that ended keep no expiry and no connection`, async () => {
    const pages = await Promise.all([open(name, { init: countDeadlines }), open(name, { init: countDeadlines })]);
    const [sender, receiver] = pages as [Page, Page];
    let rejecting = false;
    await Promise.all(
      pages.map((page) =>
        mockTrackers(page, ({ info_hash }) =>
          rejecting ? { 'failure reason': 'not here' } : { action: 'announce', interval: 120, info_hash },
        ),
      ),
    );
    const deadlines = () =>
      Promise.all(
        pages.map((page) => page.evaluate(() => (window as unknown as { deadlines: () => number }).deadlines())),
      );

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      for (let session = 0; session < 5; session++) {
        await sender.click('#share');
        await receiver.fill('#receive-code', `nobodyhere${session}`);
        await receiver.click('#receive');
      }
      await expect.poll(deadlines).toEqual([1, 1]);

      rejecting = true;
      await sender.click('#share');
      await receiver.click('#receive');
      await expect(sender.locator('#send-error')).toHaveText(/^no tracker accepted it/);
      await expect(receiver.locator('#receive-error')).toHaveText(/^no tracker accepted it/);
      await expect.poll(deadlines).toEqual([0, 0]);
      await expectClosed(sender);
      await expectClosed(receiver);
    });
  });

  // Opening an offer takes a moment, the share may expire meanwhile. Expired is expired, that offer
  // gets no turn either.
  test(`tracker: ${name} an offer still being opened gets no turn after the expiry`, async () => {
    const sender = await open(name, { init: holdDecrypts });
    const trackers = await mockTrackers(sender, ({ info_hash }) => ({ action: 'announce', interval: 120, info_hash }));
    const decrypts = () =>
      sender.evaluate(() => (window as unknown as { decrypts: { held: number; done: number } }).decrypts);

    await withLogs(sender, sender, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await sender.click('#share');
      const code = (await sender.locator('#send-code').textContent())!;
      await expect.poll(() => trackers.sockets.length).toBe(1);
      trackers.sockets[0]!.send(garbageOffer(code));
      await expect.poll(decrypts).toEqual({ held: 1, done: 0 });
      await sender.clock.fastForward('06:00');
      await expect(sender.locator('#send-error')).toHaveText(
        new RegExp(`^nobody received the file ${UNTIL}, share it again$`),
      );

      await sender.evaluate(() => (window as unknown as { releaseDecrypts: () => void }).releaseDecrypts());
      // The handler goes on right after the decryption, before anything else the page does.
      await expect.poll(decrypts).toEqual({ held: 0, done: 1 });
      expect(await log(sender)).not.toContain('offer via');
      await expectClosed(sender);
    });
  });

  // Between networks a side without a public address connects nobody. Chromium never fails such a
  // connection, the timeouts end it. The sender has one from the fake STUN server, the receiver has
  // STUN off.
  test(`hint: ${name} manual exchange names the side without a public address`, async () => {
    const [sender, receiver] = await apart(name);

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await MODES.manual!(sender, receiver);
      // The timeout starts once the answer is set.
      await expect
        .poll(() =>
          sender.evaluate(() =>
            (window as unknown as { peers: RTCPeerConnection[] }).peers.some((pc) => pc.signalingState === 'stable'),
          ),
        )
        .toBe(true);
      await sender.clock.fastForward(CONNECT_TIMEOUT);
      await expect(sender.locator('#send-error')).toHaveText(`could not connect: the receiver ${NO_PUBLIC}`);
      await receiver.clock.fastForward('06:00');
      await expect(receiver.locator('#receive-error')).toHaveText(`could not connect: this side ${NO_PUBLIC}`);
      await expectClosed(sender);
      await expectClosed(receiver);
    });
  });

  // Each failed connection says why in the log, the expiry repeats the last reason.
  test(`hint: ${name} tracker signaling names the side without a public address`, async () => {
    const tracker = await ownTracker();
    const [sender, receiver] = await apart(name);
    const fastForward = (time: number | string) =>
      Promise.all([sender, receiver].map((page) => page.clock.fastForward(time)));

    await withLogs(sender, receiver, async () => {
      for (const page of [sender, receiver]) await page.fill('#trackers', tracker);
      await sender.setInputFiles('input[type=file]', await payload(randomBytes(1000)));
      await MODES.tracker!(sender, receiver);
      await expect(receiver.locator('#log')).toContainText(`answer via ${tracker}`);
      await fastForward(CONNECT_TIMEOUT);
      await expect(sender.locator('#log')).toContainText(`receiver did not connect: the receiver ${NO_PUBLIC}`);
      await expect(receiver.locator('#log')).toContainText(
        `sender via ${tracker} did not connect: this side ${NO_PUBLIC}`,
      );
      // Both keep trying, and say why the last attempt failed.
      await expect(sender.locator('[data-phase=retry] #send-status')).toContainText(
        `could not connect to the receiver: the receiver ${NO_PUBLIC}`,
      );
      await expect(receiver.locator('[data-phase=retry] #receive-status')).toContainText(
        `could not connect to the sender: this side ${NO_PUBLIC}`,
      );
      // Then once more for the turn a new offer may have taken meanwhile.
      await fastForward('06:00');
      await fastForward(CONNECT_TIMEOUT);
      await expect(sender.locator('#send-error')).toHaveText(
        new RegExp(`^no receiver connected ${UNTIL}: the receiver ${NO_PUBLIC}$`),
      );
      await expect(receiver.locator('#receive-error')).toHaveText(
        new RegExp(`^no sender connected ${UNTIL}: this side ${NO_PUBLIC}$`),
      );
      await expectClosed(sender);
      await expectClosed(receiver);
    });
  });

  // A peer that found the swarm without the code, here one that announces another code on the
  // sender's info_hash. Its offer isn't sealed with the code, the sender doesn't even answer it.
  test(`live check: ${name} sender shares on after a peer without the code`, async () => {
    const [sender, intruder, receiver] = await Promise.all([open(name), open(name), open(name)]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', source);
      await sender.click('#share');
      await expect(sender.locator('#log')).toContainText(`waiting on ${TRACKER}`);
      const code = (await sender.locator('#send-code').textContent())!;
      await intrude(intruder, swarm(code));
      await intruder.fill('#receive-code', 'notthecode0');
      await intruder.click('#receive');
      await expect(sender.locator('#log')).toContainText(`offer without the code via ${TRACKER}`, { timeout: 45_000 });
      await intruder.context().close();
      expect(await log(sender)).not.toContain('connected');
      expect(await openPeers(sender)).toBe(0);

      await receiver.fill('#receive-code', code);
      await receiver.click('#receive');
      await proven(sender, receiver);
      const started = downloadStarts(receiver);
      await receiver.click('#download');
      const { download } = await started;
      expect(await hash(await download.path())).toBe(await hash(source));
      await expect(sender.locator('#log')).toContainText('delivered');
    });
  });

  test(`live check: ${name} sender gives up on a peer that proves nothing`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name, { init: withholdProof })]);
    const source = await payload(randomBytes(SIZE));

    await withLogs(sender, receiver, async () => {
      await sender.setInputFiles('input[type=file]', source);
      await MODES.tracker!(sender, receiver);
      // The sender's proof still reaches the receiver.
      await expect(receiver.locator('#log')).toContainText('security check passed', { timeout: 45_000 });
      await expect(sender.locator('#log')).toContainText('waiting for the security check');
      await sender.clock.fastForward(PROOF_TIMEOUT);
      await expect(sender.locator('#log')).toContainText('the peer proved no code');
      await expect(sender.locator('#log')).toContainText('waiting for the next receiver');
      expect(await log(sender)).not.toContain('offered');
      await expect(sender.locator('#send-error')).toHaveCount(0);
    });
  });

  test(`disconnect: ${name} fails the download when the sender vanishes`, async () => {
    const [sender, receiver] = await Promise.all([open(name), open(name)]);
    const source = await payload(Buffer.alloc(RUNNING_SIZE));

    await withLogs(sender, receiver, async () => {
      const { download } = await start('offline', sender, receiver, source);
      await sender.context().close();
      // Chromium only notices once the connection counts as failed, after ~16 s.
      await expect(receiver.locator('#receive-error')).toHaveText('download failed: connection lost', {
        timeout: 30_000,
      });
      await expect(receiver.locator('iframe')).toHaveCount(0);
      // Firefox leaves the download stalled instead of failing it, see TODO.md.
      if (name === 'chromium') expect(await download.failure()).not.toBeNull();
    });
  });
}

// Makes the page a tracker intruder: it announces its offers on the info_hash hash instead of its own,
// on TRACKER only and just the first offer. A later one could still take the sender's turn after the
// test closed the page.
async function intrude(page: Page, hash: string) {
  let offered = false;
  await page.routeWebSocket(/^wss:/, (ws) => {
    if (!ws.url().startsWith(TRACKER)) return ws.close();
    const server = ws.connectToServer();
    ws.onMessage((data) => {
      const msg = JSON.parse(String(data));
      if (msg.offers && offered) return;
      offered ||= !!msg.offers;
      server.send(JSON.stringify({ ...msg, info_hash: hash }));
    });
  });
}

// Init script: the page never sends a proof of the code, everything else as usual. It runs in the
// hidden frames too, only the app's own window counts.
function withholdProof() {
  if (window !== window.top) return;
  const send = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: unknown) => void;
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
    if (typeof data === 'string' && data.includes('"proof"')) return;
    send.call(this, data);
  };
}

type Middle = {
  // Proofs that passed through.
  relayed: number;
  answer: (sdp: string) => Promise<string>;
  offer: (reflect: boolean) => Promise<string>;
  accept: (sdp: string) => Promise<void>;
};

// Init script for a man in the middle, driven by interpose: it answers the receiver's offer and
// offers to the sender itself, with its own certificate towards each, and relays every message
// between the two. With reflect it only connects to the sender and sends everything back. It runs
// in the hidden frames too, only the app's own window counts.
function middleman() {
  if (window !== window.top) return;
  type Side = 'sender' | 'receiver';
  const channels: Partial<Record<Side, RTCDataChannel>> = {};
  // What waits for that side's channel to open.
  const queues: Record<Side, string[]> = { sender: [], receiver: [] };
  const flush = (side: Side) => {
    const channel = channels[side];
    while (channel?.readyState === 'open' && queues[side].length) channel.send(queues[side].shift()!);
  };
  const attach = (side: Side, channel: RTCDataChannel, to: Side) => {
    channels[side] = channel;
    channel.addEventListener('message', ({ data }) => {
      if (String(data).includes('"proof"')) middle.relayed++;
      queues[to].push(data);
      flush(to);
    });
    channel.addEventListener('open', () => flush(side));
    flush(side);
  };
  const localSdp = async (pc: RTCPeerConnection) => {
    await pc.setLocalDescription();
    while (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => pc.addEventListener('icegatheringstatechange', resolve, { once: true }));
    }
    return pc.localDescription!.sdp;
  };
  let toSender: RTCPeerConnection;
  const middle: Middle = {
    relayed: 0,
    async answer(sdp) {
      const pc = new RTCPeerConnection();
      pc.ondatachannel = ({ channel }) => attach('receiver', channel, 'sender');
      await pc.setRemoteDescription({ type: 'offer', sdp });
      return localSdp(pc);
    },
    offer(reflect) {
      toSender = new RTCPeerConnection();
      attach('sender', toSender.createDataChannel('file'), reflect ? 'sender' : 'receiver');
      return localSdp(toSender);
    },
    accept: (sdp) => toSender.setRemoteDescription({ type: 'answer', sdp }),
  };
  (window as unknown as { middle: Middle }).middle = middle;
}

const relayed = (page: Page) => page.evaluate(() => (window as unknown as { middle: Middle }).middle.relayed);

// biome-ignore lint/suspicious/noExplicitAny: raw tracker messages, the test reads nested fields as it needs them
type Announce = { msg: Record<string, any>; ws: WebSocketRoute };

// Mocks the page's trackers and keeps what it announces, with the socket to answer on.
async function announces(page: Page) {
  const announced: Announce[] = [];
  await mockTrackers(page, (msg, ws) => {
    announced.push({ msg, ws });
    return { action: 'announce', interval: 120, info_hash: msg.info_hash };
  });
  return announced;
}

// The first announcement that matches, once there is one.
async function first(announced: Announce[], match: (msg: Announce['msg']) => unknown) {
  await expect.poll(() => announced.some(({ msg }) => match(msg))).toBe(true);
  return announced.find(({ msg }) => match(msg))!;
}

// Puts the middleman page between the sender and the receiver on their mocked trackers, as a tracker
// that knows the code could: it opens and seals the signaling, only the proofs can give it away.
// Without a receiver it reflects, see middleman.
async function interpose(middle: Page, code: string, toSender: Announce[], toReceiver?: Announce[]) {
  const binary = () => randomBytes(20).toString('latin1');
  const peerId = binary();
  type Hosting = { middle: Middle };

  if (toReceiver) {
    const { msg, ws } = await first(toReceiver, (msg) => msg.offers);
    const [{ offer, offer_id }] = msg.offers;
    const sdp = await middle.evaluate(
      (sdp) => (window as unknown as Hosting).middle.answer(sdp),
      unseal(code, 'offer', offer.sdp),
    );
    const answer = { type: 'answer', sdp: seal(code, 'answer', sdp) };
    ws.send(JSON.stringify({ action: 'announce', info_hash: msg.info_hash, peer_id: peerId, offer_id, answer }));
  }
  const { msg, ws } = await first(toSender, (msg) => msg.event === 'started');
  const sdp = await middle.evaluate((reflect) => (window as unknown as Hosting).middle.offer(reflect), !toReceiver);
  const offer = { type: 'offer', sdp: seal(code, 'offer', sdp) };
  ws.send(JSON.stringify({ action: 'announce', info_hash: msg.info_hash, peer_id: peerId, offer_id: binary(), offer }));
  const { msg: reply } = await first(toSender, (msg) => msg.answer);
  await middle.evaluate(
    (sdp) => (window as unknown as Hosting).middle.accept(sdp),
    unseal(code, 'answer', reply.answer.sdp),
  );
}

// The salt src/core.ts derives with for a code made or entered around TEST_TIME: the start of the window
// the code's last character tells, the one nearest TEST_TIME's, then own if given.
function saltOf(code: string, own?: string) {
  const now = Math.floor(TEST_TIME / SALT_WINDOW);
  const cycle = CODE_CHARS.length;
  const ahead = (((CODE_CHARS.indexOf(code.at(-1)!) - now) % cycle) + cycle) % cycle;
  const salt = new Date((now + (ahead < cycle / 2 ? ahead : ahead - cycle)) * SALT_WINDOW).toISOString().slice(0, 16);
  return own === undefined ? salt : `${salt} ${own}`;
}

// What secrets in src/core.ts derives from the code and own salt for info, PBKDF2 once per pair.
const masters = new Map<string, Buffer>();
function secret(code: string, info: string, length: number, own?: string) {
  const salt = saltOf(code, own);
  const pair = JSON.stringify([code, salt]);
  if (!masters.has(pair)) masters.set(pair, pbkdf2Sync(code, `hellcon ${salt}`, 600_000, 32, 'sha256'));
  return Buffer.from(hkdfSync('sha256', masters.get(pair)!, '', info, length));
}

// The info_hash of the code with the own salt, if any.
const swarm = (code: string, own?: string) => secret(code, 'swarm', 20, own).toString('latin1');

// Seals and opens SDP like seal and unseal in src/core.ts. unseal throws on what wasn't sealed with the code.
function seal(code: string, type: 'offer' | 'answer', sdp: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret(code, 'signaling', 32), iv).setAAD(Buffer.from(type));
  return Buffer.concat([iv, cipher.update(sdp), cipher.final(), cipher.getAuthTag()]).toString('base64');
}

function unseal(code: string, type: 'offer' | 'answer', sealed: string) {
  const bytes = Buffer.from(sealed, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', secret(code, 'signaling', 32), bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(type)).setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString();
}

// What a broken or hostile receiver could announce with the code: an offer no browser can parse.
async function announceGarbage(code: string) {
  const ws = new WebSocket(TRACKER);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  const binary = (bytes: Buffer) => bytes.toString('latin1');
  ws.send(
    JSON.stringify({
      action: 'announce',
      info_hash: swarm(code),
      peer_id: binary(randomBytes(20)),
      numwant: 1,
      uploaded: 0,
      downloaded: 0,
      left: 1,
      event: 'started',
      offers: [{ offer_id: binary(randomBytes(20)), offer: { type: 'offer', sdp: seal(code, 'offer', 'garbage') } }],
    }),
  );
  return ws;
}

// Stands in for every tracker the page connects to from now on: reply answers each message the page
// sends, on the socket it came from. The sockets let a test send what a tracker relays from other
// peers, open counts those the page didn't close yet. They don't show up in sockets.
async function mockTrackers(page: Page, reply: (msg: Record<string, unknown>, ws: WebSocketRoute) => object) {
  const trackers = { sockets: [] as WebSocketRoute[], open: 0 };
  await page.routeWebSocket(/^wss:/, (ws) => {
    trackers.sockets.push(ws);
    trackers.open++;
    ws.onMessage((data) => ws.send(JSON.stringify(reply(JSON.parse(String(data)), ws))));
    ws.onClose(() => trackers.open--);
  });
  return trackers;
}

// What a tracker relays from a receiver: an offer no browser can parse, sealed with code if given.
const garbageOffer = (code?: string) =>
  JSON.stringify({
    action: 'announce',
    peer_id: randomBytes(20).toString('latin1'),
    offer_id: randomBytes(20).toString('latin1'),
    offer: { type: 'offer', sdp: code ? seal(code, 'offer', 'garbage') : 'garbage' },
  });

const NO_PUBLIC = 'has no public address, between different networks both sides need STUN';

// A sender and a receiver as if on different networks, with the servers open.
// Only the sender has a public address, from the fake STUN server, it answers nobody though.
async function apart(name: string) {
  const pages = await Promise.all([open(name, { init: dropHosts }), open(name, { init: dropHosts })]);
  for (const page of pages) await page.click('#servers summary');
  await pages[0]!.fill('#stun-servers', `stun:${LOCAL_ADDRESS}:${stun.address().port}`);
  await pages[1]!.uncheck('#stun');
  return pages as [Page, Page];
}

// Init script: drops the local addresses from every description the peer sends, as if it were on
// another network. It runs in the hidden frames too, only the app's own window counts.
function dropHosts() {
  if (window !== window.top) return;
  const set = RTCPeerConnection.prototype.setRemoteDescription as (
    this: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ) => Promise<void>;
  RTCPeerConnection.prototype.setRemoteDescription = function (
    this: RTCPeerConnection,
    description: RTCSessionDescriptionInit,
  ) {
    const lines = description.sdp?.split('\r\n').filter((line) => !/^a=candidate:.* typ host\b/.test(line));
    return set.call(this, { ...description, sdp: lines?.join('\r\n') });
  };
}

// Init script: window.abortListeners() counts the abort listeners on every signal. A session's signal
// holds one for each thing it still has to close. It runs in the hidden frames too, only the app's
// own window counts.
function countAbortListeners() {
  if (window !== window.top) return;
  const listeners = new Set<unknown>();
  const { addEventListener, removeEventListener } = EventTarget.prototype;
  const signal = AbortSignal.prototype as EventTarget;
  signal.addEventListener = function (this: AbortSignal, ...args: Parameters<EventTarget['addEventListener']>) {
    if (args[0] === 'abort') listeners.add(args[1]);
    addEventListener.apply(this, args);
  };
  signal.removeEventListener = function (this: AbortSignal, ...args: Parameters<EventTarget['removeEventListener']>) {
    if (args[0] === 'abort') listeners.delete(args[1]);
    removeEventListener.apply(this, args);
  };
  (window as unknown as { abortListeners: () => number }).abortListeners = () => listeners.size;
}

// Init script: holds every decryption back until window.releaseDecrypts(), as if it took that long.
// window.decrypts counts those held and those done. It runs in the hidden frames too, only the app's
// own window counts.
function holdDecrypts() {
  if (window !== window.top) return;
  const decrypts = { held: 0, done: 0 };
  const waiting: (() => void)[] = [];
  const decrypt = crypto.subtle.decrypt.bind(crypto.subtle);
  crypto.subtle.decrypt = (...args) =>
    new Promise((resolve, reject) => {
      decrypts.held++;
      waiting.push(() =>
        decrypt(...args).then((result) => {
          decrypts.done++;
          resolve(result);
        }, reject),
      );
    });
  const page = window as unknown as { decrypts: typeof decrypts; releaseDecrypts: () => void };
  page.decrypts = decrypts;
  page.releaseDecrypts = () => {
    decrypts.held = 0;
    for (const release of waiting.splice(0)) release();
  };
}

// Init script: window.deadlines() counts the core's pending expiry timers, see deadline in
// src/core.ts. It runs in the hidden frames too, only the app's own window counts.
function countDeadlines() {
  if (window !== window.top) return;
  const pending = new Set<number>();
  const { setTimeout: set, clearTimeout: clear } = window;
  window.setTimeout = ((handler: () => void, ms?: number) => {
    if (!/\bdeadline\b.*\/src\/core\.ts/.test(new Error().stack ?? '')) return set(handler, ms);
    const id = set(() => {
      pending.delete(id);
      handler();
    }, ms);
    pending.add(id);
    return id;
  }) as typeof setTimeout;
  window.clearTimeout = ((id?: number) => {
    pending.delete(id!);
    clear(id);
  }) as typeof clearTimeout;
  (window as unknown as { deadlines: () => number }).deadlines = () => pending.size;
}

for (const name of Object.keys(BROWSERS)) {
  test(`large: ${name} survives a 40 s stall`, async () => {
    test.skip(!process.env.LARGE, 'set LARGE=1');
    test.setTimeout(120_000);
    const [sender, receiver] = await Promise.all([open(name), open(name, { init: holdReads })]);
    const source = await payload(randomBytes(HELD_SIZE));

    await transfer('offline', sender, receiver, source, HELD_SIZE, async () => {
      await expect.poll(() => received(receiver)).toBe(WINDOW);
      // Past the 30 s after which Firefox stops a service worker without events.
      await receiver.waitForTimeout(40_000);
      await release(receiver);
    });
  });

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
    const profiles = await Promise.all(
      ['sender', 'receiver'].map((profile) =>
        BROWSERS[name]!.launchPersistentContext(test.info().outputPath(profile), {
          downloadsPath: test.info().outputPath('downloads'),
          permissions: PERMISSIONS[name],
        }),
      ),
    );
    try {
      const [sender, receiver] = await Promise.all(profiles.map((profile) => profile.newPage()));
      for (const page of [sender!, receiver!]) {
        sockets.set(page, []);
        await page.addInitScript(trackPeers);
      }
      await Promise.all([sender!.goto(url), receiver!.goto(url)]);
      await transfer('offline', sender!, receiver!, source, LARGE_SIZE);
    } finally {
      await Promise.all(profiles.map((profile) => profile.close()));
    }
  });
}

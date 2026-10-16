import test, { type TestContext } from 'node:test';
import type { TransferChannel, TransferOptions, TransferResult } from '../src/lib/transfer.ts';
import assert from 'node:assert/strict';
import { Transfer, MEMORY_LIMIT, validateMetadata } from '../src/lib/transfer.ts';
import { CHUNK_SIZE, MAX_BUFFERED } from '../src/lib/webrtc.ts';

class Channel extends EventTarget implements TransferChannel {
  binaryType: BinaryType = 'arraybuffer';
  bufferedAmountLowThreshold = 0;
  peer: Channel | null = null;
  onopen: TransferChannel['onopen'] = null;
  onmessage: TransferChannel['onmessage'] = null;
  onclose: TransferChannel['onclose'] = null;
  onerror: (() => void) | null = null;
  readyState: RTCDataChannelState = 'open';
  bufferedAmount = 0;
  frames: (string | ArrayBuffer)[] = [];
  send(data: string | ArrayBuffer) {
    if (this.readyState !== 'open') throw new Error('closed');
    this.frames.push(data);
    queueMicrotask(() => this.peer?.onmessage?.(new MessageEvent('message', { data })));
  }
  close() { this.readyState = 'closed'; this.dispatchEvent(new Event('close')); }
}
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
async function until(check: () => boolean) {
  for (let i = 0; i < 500; i++) { if (check()) return; await tick(); }
  assert.fail('Condition did not become true');
}
const message = (transfer: Transfer, type: string, data: Record<string, unknown> = {}) => transfer.enqueue(JSON.stringify({ v: 2, type, ...data }));
const meta = (size = 1) => ({ name: 'example.txt', size, mime: 'text/plain' });
function receiver(t: TestContext, options: TransferOptions = {}) {
  const dc = new Channel();
  const errors: string[] = [];
  const r = new Transfer(dc, { onError: err => errors.push(err.message), ...options });
  t.after(() => r.close());
  return { r, dc, errors };
}
async function prepared(t: TestContext, size = 1, options: TransferOptions = {}) {
  const result = receiver(t, options);
  result.r.verify(); message(result.r, 'ready'); message(result.r, 'meta', meta(size));
  await result.r.queue;
  assert.equal(result.r.state, 'choose-storage');
  return result;
}
function pair(t: TestContext, size = CHUNK_SIZE * 80 + 3, receiverOptions: TransferOptions = {}) {
  const a = new Channel(), b = new Channel(); a.peer = b; b.peer = a;
  const source = new Uint8Array(size); source.fill(123);
  const file = new File([source], 'payload.bin');
  const errors: string[] = [];
  const sender = new Transfer(a, { file, onError: err => errors.push(err.message) });
  const receiver = new Transfer(b, { onError: err => errors.push(err.message), ...receiverOptions });
  t.after(() => { sender.close(); receiver.close(); });
  return { sender, receiver, a, b, source, errors };
}

test('no filename or contents before both explicit verification confirmations', async t => {
  const { sender, receiver, a } = pair(t);
  await tick(); assert.equal(a.frames.length, 0);
  sender.verify(); await tick();
  assert.deepEqual(a.frames.map(frame => { assert.equal(typeof frame, 'string'); return JSON.parse(frame as string); }).map(m => m.type), ['ready']);
  receiver.verify(); await until(() => receiver.state === 'choose-storage');
  assert.deepEqual(a.frames.map(frame => { assert.equal(typeof frame, 'string'); return JSON.parse(frame as string); }).map(m => m.type), ['ready', 'meta']);
  assert.equal(sender.sent, 0);
});

test('verified, accepted memory transfer preserves bytes and requires receipt ACK', async t => {
  let result: TransferResult | undefined;
  const { sender, receiver, source, errors } = pair(t, undefined, { onComplete: value => { result = value; } });
  sender.verify(); receiver.verify();
  await until(() => receiver.state === 'choose-storage'); receiver.accept();
  await until(() => sender.state === 'done');
  assert.deepEqual(errors, []);
  assert.ok(result?.blob);
  assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), source);
  assert.equal(sender.acked, source.length);
  assert.equal(result.blob.type, 'application/octet-stream');
});

test('empty file still requires acceptance and completion ACK', async t => {
  const { sender, receiver } = pair(t, 0);
  sender.verify(); receiver.verify(); await until(() => receiver.state === 'choose-storage');
  assert.equal(sender.state, 'waiting-accept');
  receiver.accept(); await until(() => sender.state === 'done');
});

test('disk transfer waits for storage close before acknowledging completion', async t => {
  let release: (() => void) | undefined, saved = 0;
  const { sender, receiver, source } = pair(t);
  sender.verify(); receiver.verify(); await until(() => receiver.state === 'choose-storage');
  receiver.accept({ async write(bytes) { saved += bytes.byteLength; }, close() { return new Promise<void>(resolve => { release = resolve; }); }, async abort() {} });
  await until(() => receiver.state === 'saving');
  assert.equal(sender.state, 'awaiting-receipt'); assert.equal(saved, source.length);
  assert.ok(release); release(); await until(() => sender.state === 'done');
});

test('slow storage bounds the sender to its acknowledged window', async t => {
  let release: (() => void) | undefined;
  const { sender, receiver } = pair(t);
  sender.verify(); receiver.verify(); await until(() => receiver.state === 'choose-storage');
  receiver.accept({ write() { return new Promise<void>(resolve => { release = resolve; }); }, async close() {}, async abort() { release?.(); } });
  await until(() => sender.sent === MAX_BUFFERED);
  await tick(); assert.equal(sender.acked, 0); assert.equal(sender.sent, MAX_BUFFERED);
  receiver.close(); sender.close(); release?.();
});

for (const [name, input] of [
  ['malformed JSON', '{broken'],
  ['null JSON', 'null'],
  ['binary data before verification', new ArrayBuffer(1)],
  ['oversized binary message', new ArrayBuffer(CHUNK_SIZE + 1)],
  ['oversized control message', ' '.repeat(2049)],
  ['metadata before verification', JSON.stringify({ v: 2, type: 'meta', ...meta() })],
  ['unsupported message object', {}],
]) {
  test(`rejects ${name}`, async t => {
    const { r, errors } = receiver(t); r.enqueue(input); await r.queue;
    assert.equal(r.closed, true); assert.equal(errors.length, 1);
  });
}

test('rejects duplicate metadata without retaining bytes from another file', async t => {
  const { r } = await prepared(t); r.accept(); r.enqueue(new ArrayBuffer(1));
  message(r, 'meta', meta()); await r.queue;
  assert.equal(r.closed, true); assert.equal(r.chunks.length, 0);
});

test('rejects excess bytes and premature end', async t => {
  const first = await prepared(t); first.r.accept(); first.r.enqueue(new ArrayBuffer(2)); await first.r.queue;
  assert.equal(first.r.closed, true);
  const second = await prepared(t, 2); second.r.accept(); second.r.enqueue(new ArrayBuffer(1)); message(second.r, 'end'); await second.r.queue;
  assert.equal(second.r.closed, true);
});

test('completed files cannot be extended by later frames', async t => {
  let completes = 0;
  const { r } = await prepared(t, 1, { onComplete: () => completes++ });
  r.accept(); r.enqueue(new ArrayBuffer(1)); message(r, 'end'); await r.queue;
  assert.equal(r.state, 'done'); r.enqueue(new ArrayBuffer(1)); await r.queue;
  assert.equal(r.closed, true); assert.equal(completes, 1);
});

test('post-completion transport errors preserve the received file (Firefox shutdown)', async t => {
  let result: TransferResult | undefined;
  const { r, dc, errors } = await prepared(t, 1, { onComplete: value => { result = value; } });
  r.accept(); r.enqueue(Uint8Array.of(123).buffer); message(r, 'end'); await r.queue;
  assert.equal(r.state, 'done');
  dc.onerror?.();
  assert.equal(r.state, 'done'); assert.equal(r.closed, true);
  assert.deepEqual(errors, []);
  assert.ok(result?.blob);
  assert.deepEqual(new Uint8Array(await result.blob.arrayBuffer()), Uint8Array.of(123));
});

test('transport errors before receipt completion remain fatal', async t => {
  const { r, dc, errors } = await prepared(t, 1);
  r.accept(); r.enqueue(new ArrayBuffer(1)); await r.queue;
  dc.onerror?.();
  assert.equal(r.state, 'closed'); assert.equal(r.chunks.length, 0);
  assert.deepEqual(errors, ['Data channel failed.']);
});

test('memory limit requires an explicit disk destination for larger files', async t => {
  const { r } = await prepared(t, MEMORY_LIMIT + 1);
  assert.throws(() => r.accept(), /direct-to-disk/);
  assert.equal(r.state, 'choose-storage');
});

test('metadata rejects invalid sizes, misleading names and invalid types', () => {
  for (const size of [-1, 0.5, '10', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => validateMetadata({ ...meta(), size }));
  for (const name of ['', '../secret', 'a\\b', 'bad\u202efile.exe', 'a'.repeat(256)]) assert.throws(() => validateMetadata({ ...meta(), name }));
  assert.throws(() => validateMetadata({ ...meta(), mime: {} }));
});

test('cancellation aborts pending disk writes and drops retained buffers', async t => {
  let aborted = false;
  let release: (() => void) | undefined;
  const { r } = await prepared(t);
  r.accept({ write() { return new Promise<void>(resolve => { release = resolve; }); }, async close() {}, async abort() { aborted = true; release?.(); } });
  r.enqueue(new ArrayBuffer(1)); await tick(); r.close(); await r.queue;
  assert.equal(aborted, true); assert.equal(r.chunks.length, 0); assert.equal(r.received, 0);
});

test('peer flooding exceeds bounded queue and aborts storage', async t => {
  let release: (() => void) | undefined;
  const { r } = await prepared(t, MEMORY_LIMIT);
  r.accept({ write() { return new Promise<void>(resolve => { release = resolve; }); }, async close() {}, async abort() { release?.(); } });
  r.enqueue(new ArrayBuffer(CHUNK_SIZE)); await tick();
  for (let i = 0; i < 130; i++) r.enqueue(new ArrayBuffer(CHUNK_SIZE));
  assert.equal(r.closed, true); release?.(); await r.queue;
});

test('stalled transfers time out rather than reporting completion', async t => {
  const { r, errors } = await prepared(t, 1, { timeout: 10 });
  r.accept(); await new Promise<void>(resolve => setTimeout(resolve, 30));
  assert.equal(r.closed, true); assert.match(errors[0], /timed out/);
});

test('storage failure never sends successful receipt', async t => {
  const { r, dc } = await prepared(t);
  r.accept({ async write() { throw new Error('Disk full'); }, async close() {}, async abort() {} });
  r.enqueue(new ArrayBuffer(1)); message(r, 'end'); await r.queue;
  assert.equal(r.closed, true); assert.equal(dc.frames.some(frame => typeof frame === 'string' && JSON.parse(frame).type === 'complete'), false);
});

test('tiny chunks cannot bypass the memory cap through per-chunk overhead', async t => {
  const { r, errors } = await prepared(t, CHUNK_SIZE * 2);
  r.accept(); r.enqueue(new ArrayBuffer(1)); await r.queue;
  assert.equal(r.closed, true); assert.match(errors[0], /chunk size/);
});

test('forged completion or invalid byte acknowledgments cannot report success', async t => {
  const first = pair(t);
  first.sender.verify(); first.receiver.verify();
  await until(() => first.receiver.state === 'choose-storage');
  message(first.sender, 'complete', { bytes: first.source.length }); await first.sender.queue;
  assert.equal(first.sender.state, 'closed');
  const second = pair(t);
  second.sender.verify(); second.receiver.verify();
  await until(() => second.receiver.state === 'choose-storage');
  // Accept without allowing the real receiver to process file data, then forge an ACK.
  second.b.onmessage = null;
  message(second.sender, 'accept');
  await until(() => second.sender.sent >= CHUNK_SIZE);
  message(second.sender, 'ack', { bytes: 1 }); await second.sender.queue;
  assert.equal(second.sender.state, 'closed');
});

test('metadata accepts files above 64 GiB while preserving exact byte counts', () => {
  for (const size of [64 * 1024 ** 3 + 1, 1024 ** 4, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validateMetadata({ ...meta(), size }).size, size);
  }
});

test('consecutive files reuse verification, reset counts, and require separate acceptance', async t => {
  const results: TransferResult[] = [];
  const { sender, receiver, a, errors } = pair(t, 33, { onComplete: result => results.push(result) });
  sender.verify(); receiver.verify();
  await until(() => receiver.state === 'choose-storage'); receiver.accept();
  await until(() => sender.state === 'done');
  assert.equal(sender.canSendAnother, true);
  for (const bytes of [new Uint8Array(0), Uint8Array.of(1, 2, 3)]) {
    sender.sendAnother(new File([bytes], 'next.bin'));
    await until(() => receiver.state === 'choose-storage');
    assert.equal(sender.sent, 0); assert.equal(sender.acked, 0); assert.equal(receiver.received, 0);
    assert.throws(() => sender.sendAnother(new File([], 'early.bin')), /new connection/);
    receiver.accept(); await until(() => sender.state === 'done');
    assert.deepEqual(new Uint8Array(await results.at(-1)!.blob!.arrayBuffer()), bytes);
  }
  assert.equal(results.length, 3);
  assert.equal(a.frames.filter(frame => typeof frame === 'string' && JSON.parse(frame).type === 'ready').length, 1);
  assert.deepEqual(errors, []);
});

test('legacy readiness retains single-file sender behavior', async t => {
  const { sender, b } = pair(t, 0);
  b.onmessage = null;
  sender.verify(); message(sender, 'ready'); await sender.queue;
  message(sender, 'accept'); await sender.queue;
  message(sender, 'complete', { bytes: 0 }); await sender.queue;
  assert.equal(sender.state, 'done'); assert.equal(sender.closed, true);
  assert.equal(sender.canSendAnother, false);
});

test('next disk transfer never reuses or aborts the completed destination', async t => {
  let writes = 0, closes = 0, aborts = 0;
  const { sender, receiver } = pair(t, 1);
  sender.verify(); receiver.verify();
  await until(() => receiver.state === 'choose-storage');
  receiver.accept({ async write() { writes++; }, async close() { closes++; }, async abort() { aborts++; } });
  await until(() => sender.state === 'done');
  sender.sendAnother(new File([Uint8Array.of(9)], 'next.bin'));
  await until(() => receiver.state === 'choose-storage');
  receiver.accept({ async write() { throw new Error('Disk full'); }, async close() { assert.fail('Must not close failed storage'); }, async abort() {} });
  await until(() => receiver.closed);
  assert.equal(writes, 1); assert.equal(closes, 1); assert.equal(aborts, 0);
  assert.notEqual(sender.state, 'done');
});

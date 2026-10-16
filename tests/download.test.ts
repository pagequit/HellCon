import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const source = readFileSync(new URL('../public/download/worker.js', import.meta.url), 'utf8');
function worker() {
  const listeners: Record<string, (event: any) => void> = {};
  const scope = 'https://example.test/app/download/';
  const messages: Array<{ type: string; message?: string; url?: string }> = [];
  const port = { postMessage: (message: typeof messages[number]) => messages.push(message), close() {}, onmessage: null as null | ((event: any) => void) };
  new Function('self', source)({ registration: { scope }, addEventListener(type: string, listener: (event: any) => void) { listeners[type] = listener; } });
  function start(stream: ReadableStream, size: number) {
    listeners.message({ data: { type: 'download', id: 'a'.repeat(32), name: "report 'test'.bin", size, stream }, ports: [port] });
    assert.equal(messages[0]?.type, 'ready');
  }
  async function fetch(url = messages[0]?.url) {
    let response: Response | undefined;
    listeners.fetch({ request: new Request(url!), respondWith(value: Response) { response = value; } });
    assert.ok(response);
    return response;
  }
  return { start, fetch, messages, port };
}

test('download worker streams exact bytes, uses attachment headers, and consumes URLs once', async () => {
  const w = worker();
  const stream = new TransformStream();
  w.start(stream.readable, 3);
  const response = await w.fetch();
  assert.equal(response.headers.get('Content-Length'), '3');
  assert.match(response.headers.get('Content-Disposition')!, /attachment; filename\*=UTF-8''report%20%27test%27.bin/);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal((await w.fetch()).status, 404);
  const bytes = response.arrayBuffer();
  const writer = stream.writable.getWriter();
  await writer.write(Uint8Array.of(1, 2, 3));
  assert.equal(w.messages.some(message => message.type === 'complete'), false);
  await writer.close();
  assert.deepEqual(new Uint8Array(await bytes), Uint8Array.of(1, 2, 3));
  assert.equal(w.messages.at(-1)?.type, 'complete');
});

test('download backpressure blocks writes until the browser reads', async () => {
  const w = worker();
  const stream = new TransformStream();
  w.start(stream.readable, 1);
  const response = await w.fetch();
  let written = false;
  const writer = stream.writable.getWriter();
  const write = writer.write(Uint8Array.of(7)).then(() => { written = true; });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(written, false);
  const bytes = response.arrayBuffer();
  await write; await writer.close(); await bytes;
});

for (const size of [0, 2]) test(`download rejects byte count mismatch (declared ${size})`, async () => {
  const w = worker();
  w.start(new ReadableStream({ start(controller) { controller.enqueue(Uint8Array.of(7)); controller.close(); } }), size);
  const response = await w.fetch();
  await assert.rejects(response.arrayBuffer());
  assert.equal(w.messages.at(-1)?.type, 'error');
  assert.equal(w.messages.some(message => message.type === 'complete'), false);
});

test('browser cancellation cancels the source and never reports completion', async () => {
  const w = worker();
  let canceled = false;
  w.start(new ReadableStream({ cancel() { canceled = true; } }), 100);
  const response = await w.fetch();
  await response.body!.cancel();
  assert.equal(canceled, true);
  assert.equal(w.messages.at(-1)?.type, 'error');
});

test('app cancellation errors the browser response and cancels pending source reads', async () => {
  const w = worker();
  let canceled = false;
  w.start(new ReadableStream({ cancel() { canceled = true; } }), 100);
  const response = await w.fetch();
  const read = response.arrayBuffer();
  w.port.onmessage!({ data: { type: 'abort' } });
  await assert.rejects(read, /canceled/);
  assert.equal(canceled, true);
  assert.equal(w.messages.at(-1)?.type, 'error');
});

test('download worker accepts sizes above 64 GiB without allocating the file', async () => {
  const w = worker();
  const size = 64 * 1024 ** 3 + 1;
  w.start(new ReadableStream(), size);
  const response = await w.fetch();
  assert.equal(response.headers.get('Content-Length'), String(size));
  await response.body!.cancel();
});

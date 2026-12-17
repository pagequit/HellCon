// Streams received files into the browser's download manager. It is the only script besides the app
// because service workers can only be registered from a same-origin script URL. Registered with the
// scope download/ by src/download.ts, its counterpart in the page, it sees no other requests.

// Of the messages with the page, see VERSION in src/download.ts.
const VERSION = 1;

// Downloads by id while the page sends chunks: the queue, the stream controller, its wake up, the
// reply port and how many bytes the download manager has read.
const downloads = new Map();
// Responses by download id, until the download navigation fetches them. Each is served only once.
const responses = new Map();
// The page pings every KEEPALIVE while a transfer stalls, see src/download.ts. Silent for this long,
// it is gone, e.g. its tab was closed: Firefox would stop this worker 30 s after the last event and
// save the truncated file as complete. A failed stream leaves the download failed instead. A page
// that is still there, only late, e.g. throttled in the background, is told with silent.
const SILENCE = 20_000;

function watch(id, download) {
  clearTimeout(download.watchdog);
  download.watchdog = setTimeout(() => {
    download.controller.error(new Error('the page is gone'));
    forget(id);
    download.port.postMessage('silent');
  }, SILENCE);
}

function forget(id) {
  clearTimeout(downloads.get(id)?.watchdog);
  downloads.delete(id);
  // A failure can precede the download navigation, which would otherwise remove this response.
  responses.delete(id);
}

function open(id, { version, name, size }, port) {
  if (version !== VERSION) return port.postMessage('outdated');
  // The page checks the sender's offer already. Anything else would throw below or lie to the browser.
  if (typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) return port.postMessage('failed');
  const download = { chunks: [], wake: () => {}, port, read: 0, reported: 0 };
  const body = new ReadableStream(
    {
      start: (controller) => (download.controller = controller),
      // With highWaterMark 0 the download manager pulls only when it wants more, so reaching the end
      // marker here means it has read every byte.
      async pull(controller) {
        while (!download.chunks.length) await new Promise((resolve) => (download.wake = resolve));
        const chunk = download.chunks.shift();
        if (chunk) {
          download.read += chunk.byteLength;
          // Every MiB, the receiver forwards it to the sender for its flow control window.
          if (download.read - download.reported >= 2 ** 20) {
            download.reported = download.read;
            port.postMessage(download.read);
          }
          return controller.enqueue(chunk);
        }
        controller.close();
        forget(id);
        port.postMessage('finished');
      },
      // The user cancelled the download.
      cancel: () => {
        forget(id);
        port.postMessage('cancelled');
      },
    },
    { highWaterMark: 0 },
  );
  downloads.set(id, download);
  watch(id, download);

  // RFC 8187 encoding, which leaves nothing in the name that could end the header value.
  const encoded = encodeURIComponent(name.toWellFormed()).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16)}`,
  );
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(size),
    'Content-Disposition': `attachment; filename*=UTF-8''${encoded}`,
  };
  responses.set(id, new Response(body, { headers }));
  port.postMessage('ready');
}

// The page posts its version and the metadata with a reply port first, then every chunk as its own
// message and finally done (queued as the end marker null) or an error. Pings come in between.
self.addEventListener('message', ({ data, ports: [port] }) => {
  if (port) return open(data.id, data, port);
  const download = downloads.get(data.id);
  if (!download) return;
  watch(data.id, download);
  // Only keeps this worker alive while a transfer stalls, see KEEPALIVE in src/download.ts.
  if (data.ping) return;
  if (data.error) {
    download.controller.error(new Error(data.error));
    forget(data.id);
    download.port.postMessage('failed');
  } else {
    download.chunks.push(data.chunk ? new Uint8Array(data.chunk) : null);
    download.wake();
  }
});

self.addEventListener('fetch', (event) => {
  const id = new URL(event.request.url).pathname.split('/').pop();
  // download/ itself is the empty page src/download.ts keeps open to hold this worker during a transfer.
  if (!id)
    return event.respondWith(
      new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    );
  const response = responses.get(id);
  responses.delete(id);
  event.respondWith(response ?? new Response('download expired', { status: 404 }));
});

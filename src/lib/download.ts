import type { FileDestination, FileMetadata } from './transfer.ts';

export function supportsStreamingDownload() {
  if (!['https:', 'http:'].includes(location.protocol) || !isSecureContext ||
      !navigator.serviceWorker || typeof TransformStream === 'undefined') return false;
  const channel = new MessageChannel();
  const stream = new ReadableStream({ start(controller) { controller.close(); } });
  try { channel.port1.postMessage(stream, [stream]); return true; }
  catch { return false; }
  finally { channel.port1.close(); channel.port2.close(); }
}

export async function createDownloadDestination(meta: FileMetadata, signal: AbortSignal): Promise<FileDestination> {
  if (!supportsStreamingDownload()) throw new Error('Streaming downloads require a supported browser and HTTPS or localhost.');
  signal.throwIfAborted();
  const stream = new TransformStream<Uint8Array, Uint8Array>();
  const writer = stream.writable.getWriter();
  const channel = new MessageChannel();
  const frame = document.createElement('iframe');
  frame.hidden = true; frame.title = 'File download';
  let finished = false;
  let stopWatchingWorker = () => {};
  let resolveReady!: () => void, rejectReady!: (error: Error) => void;
  let resolveComplete!: () => void, rejectComplete!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  const complete = new Promise<void>((resolve, reject) => { resolveComplete = resolve; rejectComplete = reject; });
  void ready.catch(() => {}); void complete.catch(() => {}); void writer.closed.catch(() => {});
  const cleanup = () => {
    clearTimeout(timer);
    stopWatchingWorker();
    signal.removeEventListener('abort', canceled);
    window.removeEventListener('pagehide', canceled);
    channel.port1.close(); frame.remove();
  };
  const fail = (error: Error) => {
    if (finished) return;
    finished = true;
    channel.port1.postMessage({ type: 'abort' });
    rejectReady(error); rejectComplete(error);
    void writer.abort(error).catch(() => {});
    cleanup();
  };
  const canceled = () => fail(new DOMException('Transfer canceled.', 'AbortError'));
  const timer = setTimeout(() => fail(new Error('Streaming download did not start. Check browser download permissions and try again.')), 30000);
  signal.addEventListener('abort', canceled, { once: true });
  window.addEventListener('pagehide', canceled);
  try {
    const registration = await Promise.race([
      navigator.serviceWorker.register(new URL('./download/worker.js', location.href).href),
      ready.then(() => { throw new Error('Unexpected download state.'); }),
    ]);
    const worker = registration.active || registration.installing || registration.waiting;
    if (!worker) throw new Error('Download service worker is unavailable.');
    if (worker.state !== 'activated') await Promise.race([
      new Promise<void>((resolve, reject) => {
        const changed = () => {
          if (worker.state === 'activated' || worker.state === 'redundant') {
            worker.removeEventListener('statechange', changed);
            worker.state === 'activated' ? resolve() : reject(new Error('Download service worker could not activate.'));
          }
        };
        stopWatchingWorker = () => worker.removeEventListener('statechange', changed);
        worker.addEventListener('statechange', changed); changed();
      }), ready,
    ]);
    signal.throwIfAborted();
    if (finished) await ready;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    const url = new URL(`file-${id}`, registration.scope).href;
    channel.port1.onmessage = event => {
      if (event.data?.type === 'ready' && event.data.url === url) {
        frame.src = url; document.body.append(frame);
      }
      if (event.data?.type === 'started') { clearTimeout(timer); resolveReady(); }
      if (event.data?.type === 'error') fail(new Error(event.data.message || 'Download failed.'));
      if (event.data?.type === 'complete' && !finished) {
        finished = true; resolveComplete(); cleanup();
      }
    };
    worker.postMessage({ type: 'download', id, name: meta.name, size: meta.size, stream: stream.readable }, [channel.port2, stream.readable]);
    await ready;
    return {
      async write(data) { await writer.write(new Uint8Array(data)); },
      async close() { await writer.close(); await complete; },
      async abort() { canceled(); },
    };
  } catch (error) { fail(error instanceof Error ? error : new Error('Could not start download.')); throw error; }
}

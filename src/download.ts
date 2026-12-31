// Received files are streamed into the browser's download manager by public/sw.js, so a file never
// has to fit in RAM or site storage. Its scope is only the download URLs, it sees no app requests.
// This is the page's half of it. The receiver in src/core.ts only sees startDownload, so it can be
// tested against a download in memory, and another way of saving could take this one's place.

// Firefox stops a service worker after 30 s without events, also in the middle of a download, and
// then saves the truncated file as complete. A stalled transfer sends no chunks, so the receiver pings.
// Without either for longer, public/sw.js takes the page for gone and fails the download, see SILENCE.
const KEEPALIVE = 10_000;
// The browser may read all of a small file, e.g. an empty one, before it hands the navigation to its
// download manager. Its frame removed before that, the download never shows up, though the worker
// reported it finished. No event tells when the browser took it, 1 s was always enough in the tests.
const DOWNLOAD_GRACE = 1000;
// Of the messages between this page and public/sw.js, which has it too. A page can talk to a worker
// of another version: a new page while another tab's download holds the old worker, or an old page
// once an update took over. The worker refuses a version it doesn't speak with outdated, each change
// to the messages takes a new one, in both files.
const VERSION = 1;

let downloads: Promise<void> | undefined;
// Warm up on the first visit. A transient failure can be retried when the user receives.
void downloadsReady().catch(() => {});

// Only the first visit has to wait here, updates are picked up per transfer by holdWorker.
async function registerDownloads() {
  const registration = await navigator.serviceWorker.register('./sw.js', { scope: './download/' });
  const pending = registration.installing ?? registration.waiting;
  if (!registration.active && pending) {
    await new Promise((resolve) =>
      pending.addEventListener('statechange', () => ['activated', 'redundant'].includes(pending.state) && resolve(0)),
    );
  }
  if (!registration.active) throw new Error('service worker did not activate');
}

// Awaited before receiving starts, so a browser without service workers fails before connecting.
export function downloadsReady() {
  downloads ??= registerDownloads().catch((error) => {
    downloads = undefined;
    throw new Error(`could not prepare downloads, try again: ${error instanceof Error ? error.message : error}`);
  });
  return downloads;
}

// A hidden page in the service worker's scope, open for the whole transfer. The worker controlling
// it gets the chunks, and while it is open the browser can't activate an updated sw.js and stop that
// worker in the middle of the download.
async function holdWorker() {
  await downloadsReady();
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.src = 'download/';
  document.body.append(frame);
  await new Promise((resolve) => frame.addEventListener('load', resolve, { once: true }));
  const worker = frame.contentWindow!.navigator.serviceWorker.controller;
  if (!worker) {
    frame.remove();
    throw new Error('service worker did not take over');
  }
  return { frame, worker };
}

// What the download manager does with a download, see startDownload. Each one but read ends it, only
// the first of them comes, and none after fail.
export type DownloadEvents = {
  // How many bytes it has read so far, every MiB.
  read: (bytes: number) => void;
  // It has read the last byte.
  finished: () => void;
  // The user cancelled it.
  cancelled: () => void;
  // Something else than fail ended it: no worker, the worker refused it or stopped.
  failed: (reason: string) => void;
};

// The receiver writes every chunk, then ends it once all arrived, or fails it.
export type Download = {
  write: (chunk: ArrayBuffer) => void;
  end: () => void;
  fail: (reason: string) => void;
};

// Starts saving file in the browser's download manager. Writes can come before the worker is held,
// they wait for it in order. Once it ended, its frames go and the worker is free for an update.
export function startDownload(file: { name: string; size: number }, events: DownloadEvents): Download {
  const id = crypto.randomUUID();
  const frames: HTMLIFrameElement[] = [];
  let keepalive: ReturnType<typeof setInterval> | undefined;
  // By whatever came first: the worker's answer, its stop or fail.
  let ended = false;
  // Chaining every post on this keeps them in order.
  const worker: Promise<ServiceWorker | undefined> = holdWorker().then(
    ({ frame, worker }) => {
      frames.push(frame);
      keepalive = setInterval(() => post({ ping: true }), KEEPALIVE);
      // An update takes over only once the frames are released, then this changes nothing. Else
      // something stopped it in the middle, e.g. clearing the site data, it can't answer then.
      worker.addEventListener('statechange', () => {
        if (worker.state !== 'redundant') return;
        if (!ended) events.failed('service worker stopped');
        ended = true;
        release();
      });
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = ({ data }) => {
        if (typeof data === 'number') return ended || events.read(data);
        if (data === 'ready') {
          if (ended) return;
          // A navigation, not fetch(): only navigations hand the response to the download manager.
          const download = document.createElement('iframe');
          download.hidden = true;
          download.src = `download/${id}`;
          document.body.append(download);
          frames.push(download);
          return;
        }
        if (!ended) {
          if (data === 'finished') events.finished();
          if (data === 'cancelled') events.cancelled();
          if (data === 'failed') events.failed('the service worker refused it');
          if (data === 'silent') events.failed('the service worker heard nothing from this page for too long');
          if (data === 'outdated') {
            events.failed('this page and its service worker are different versions, reload once no tab receives');
          }
        }
        ended = true;
        release(data === 'finished');
      };
      worker.postMessage({ id, version: VERSION, ...file }, [port2]);
      return worker;
    },
    (error) => {
      if (!ended) events.failed(String(error));
      ended = true;
      return undefined;
    },
  );
  const post = (message: object, transfer: Transferable[] = []) =>
    void worker.then((worker) => worker?.postMessage({ id, ...message }, transfer));

  // Not before the last post went out: posts use the hold frame's ServiceWorker, whose postMessage
  // throws once that frame is removed. The error lost, the worker never fails the stream and Chromium
  // keeps the download running. A finished download keeps its own frame for DOWNLOAD_GRACE, that one
  // doesn't hold the worker. Only the first call counts, a later one would take that frame right away.
  let released = false;
  function release(finished = false) {
    if (released) return;
    released = true;
    clearInterval(keepalive);
    const [hold, download] = frames;
    hold?.remove();
    if (finished) setTimeout(() => download?.remove(), DOWNLOAD_GRACE);
    else download?.remove();
  }

  return {
    write: (chunk) => post({ chunk }, [chunk]),
    end: () => post({ done: true }),
    // The worker answers with failed, only then the frames go. A worker that restarted lost the
    // download, and its stream with it, it never answers: they go after KEEPALIVE anyway.
    fail: (reason) => {
      if (ended) return;
      ended = true;
      post({ error: reason });
      void worker.then(() => setTimeout(release, KEEPALIVE));
    },
  };
}

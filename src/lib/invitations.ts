import { CODE_PREFIX } from './codes.ts';
import { isRecord } from './validation.ts';

// Invitation links carry a code in the fragment, which browsers never send to
// the host. Answers opened in another tab reach the waiting sender over a
// same-origin BroadcastChannel; pasting stays the fallback.
const CHANNEL = 'hellcon-answers';
export type Delivery = 'delivered' | 'used';

// Returns a code from the URL fragment and removes it from the address bar.
// Other fragments, such as the skip link's, are left alone.
export function takeFragment() {
  const code = location.hash.slice(1);
  if (!code.startsWith(CODE_PREFIX)) return '';
  history.replaceState(history.state, '', location.href.split('#')[0]);
  return code;
}

// Resolves null when no waiting tab answers in time, for example in a
// messenger's in-app browser or another browser.
export function deliverAnswer(ref: string, code: string, timeout = 1000): Promise<Delivery | null> {
  if (typeof BroadcastChannel === 'undefined') return Promise.resolve(null);
  const channel = new BroadcastChannel(CHANNEL), id = crypto.randomUUID();
  return new Promise(resolve => {
    const done = (result: Delivery | null) => { clearTimeout(timer); channel.close(); resolve(result); };
    const timer = setTimeout(() => done(null), timeout);
    channel.onmessage = ({ data }: MessageEvent) => {
      if (isRecord(data) && data.kind === 'ack' && data.id === id && (data.status === 'delivered' || data.status === 'used')) done(data.status);
    };
    channel.postMessage({ kind: 'answer', id, ref, code });
  });
}

// `receive` returns false when the offer no longer waits for an answer.
export function listenForAnswers(ref: string, receive: (code: string) => boolean) {
  if (typeof BroadcastChannel === 'undefined') return () => {};
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent) => {
    if (!isRecord(data) || data.kind !== 'answer' || data.ref !== ref || typeof data.id !== 'string' || typeof data.code !== 'string') return;
    channel.postMessage({ kind: 'ack', id: data.id, status: receive(data.code) ? 'delivered' : 'used' });
  };
  return () => channel.close();
}

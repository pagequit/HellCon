import test from 'node:test';
import assert from 'node:assert/strict';
import { deliverAnswer, listenForAnswers, takeFragment } from '../src/lib/invitations.ts';

test('answers reach the waiting offer once and report later deliveries as used', async () => {
  let waiting = true;
  const received: string[] = [];
  const stop = listenForAnswers('ref-a', code => {
    if (!waiting) return false;
    waiting = false; received.push(code);
    return true;
  });
  const other = listenForAnswers('ref-b', () => assert.fail('another offer must ignore this answer'));
  try {
    assert.equal(await deliverAnswer('ref-a', 'HC1.answer'), 'delivered');
    assert.equal(await deliverAnswer('ref-a', 'HC1.answer'), 'used');
    assert.deepEqual(received, ['HC1.answer']);
  } finally { stop(); other(); }
});

test('answers without a waiting tab fall back to manual pasting', async () => {
  assert.equal(await deliverAnswer('nobody', 'HC1.answer', 50), null);
  const stop = listenForAnswers('ref-a', () => true);
  stop();
  assert.equal(await deliverAnswer('ref-a', 'HC1.answer', 50), null);
});

test('only code fragments are taken from the URL', () => {
  const replaced: string[] = [];
  const url = { href: 'https://example.test/app/?x=1#HC1.abc', hash: '#HC1.abc' };
  Object.assign(globalThis, { location: url, history: { state: null, replaceState: (_: unknown, __: string, next: string) => replaced.push(next) } });
  try {
    assert.equal(takeFragment(), 'HC1.abc');
    assert.deepEqual(replaced, ['https://example.test/app/?x=1']);
    Object.assign(url, { href: 'https://example.test/app/#main-content', hash: '#main-content' });
    assert.equal(takeFragment(), '');
    assert.equal(replaced.length, 1);
  } finally { Reflect.deleteProperty(globalThis, 'location'); Reflect.deleteProperty(globalThis, 'history'); }
});

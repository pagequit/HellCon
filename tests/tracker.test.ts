import test from 'node:test';
import assert from 'node:assert/strict';
import { ReconnectAttempt, TrackerClient, RETRY_INTERVAL, MAX_SIGNALS, type AttemptHooks } from '../src/lib/tracker.ts';
import { derivePairing, discoveryId, pairingNonce, sealSignal, signalingKey } from '../src/lib/reconnect.ts';

// An in-memory tracker with the routing of webtorrent/bittorrent-tracker:
// counts include the announcing peer, offers go to other registered peers,
// answers go to to_peer_id. Messages are delivered asynchronously.
class FakeTracker {
  peers = new Map<string, FakeSocket>();
  frames: Record<string, unknown>[] = [];
  refuse = '';
  holdAnswers = false;
  answers: (() => void)[] = [];
  connect = (_url: string) => new FakeSocket(this) as unknown as WebSocket;
  handle(socket: FakeSocket, data: Record<string, unknown>) {
    this.frames.push(data);
    const reply = (target: FakeSocket, message: object) => target.deliver({ action: 'announce', info_hash: data.info_hash, ...message });
    if (this.refuse) { reply(socket, { 'failure reason': this.refuse }); return; }
    const peerId = data.peer_id as string;
    if (data.event === 'stopped') { this.peers.delete(peerId); return; }
    this.peers.set(peerId, socket);
    if (data.answer) {
      const target = this.peers.get(data.to_peer_id as string);
      if (target) {
        const deliver = () => reply(target, { peer_id: peerId, offer_id: data.offer_id, answer: data.answer });
        if (this.holdAnswers) this.answers.push(deliver); else deliver();
      }
      return;
    }
    reply(socket, { interval: 120, complete: 0, incomplete: this.peers.size });
    const others = [...this.peers].filter(([id]) => id !== peerId).map(([, peer]) => peer);
    for (const [index, item] of ((data.offers ?? []) as { offer_id: string; offer: unknown }[]).entries()) {
      const target = others[index];
      if (target) reply(target, { peer_id: peerId, offer_id: item.offer_id, offer: item.offer });
    }
  }
}
class FakeSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  tracker: FakeTracker;
  constructor(tracker: FakeTracker) { this.tracker = tracker; setTimeout(() => { if (this.readyState !== 0) return; this.readyState = 1; this.onopen?.(); }); }
  send(text: string) { const data = JSON.parse(text); setTimeout(() => this.tracker.handle(this, data)); }
  deliver(message: object) { setTimeout(() => { if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(message) }); }); }
  close() { this.readyState = 3; }
}

async function pairing() {
  const key = await derivePairing({
    proposerNonce: pairingNonce(), acceptorNonce: pairingNonce(), proposerKey: '04' + 'a'.repeat(128), acceptorKey: '04' + 'b'.repeat(128),
    offerFingerprint: Array(32).fill('AA').join(' '), answerFingerprint: Array(32).fill('BB').join(' '), tracker: 'wss://tracker.test/',
  });
  return { infoHash: await discoveryId(key), key: await signalingKey(key) };
}
function peer(tracker: FakeTracker, shared: { infoHash: string; key: CryptoKey }, initiator: boolean, overrides: Partial<AttemptHooks> = {}) {
  const log = { offers: 0, answered: [] as string[], accepted: [] as string[], errors: [] as string[] };
  let done: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const hooks: AttemptHooks = {
    createOffer: async () => `HC1.offer-${++log.offers}`,
    createAnswer: async offer => { log.answered.push(offer); return `HC1.answer-to-${offer}`; },
    acceptAnswer: async answer => { log.accepted.push(answer); done(); },
    onPeers: () => {},
    onError: error => { log.errors.push(error.message); done(); },
    ...overrides,
  };
  const attempt = new ReconnectAttempt({ url: 'wss://tracker.test/', ...shared, initiator, hooks, connectSocket: tracker.connect });
  return { attempt, log, finished };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
async function until(check: () => boolean) {
  for (let n = 0; n < 100; n++) { if (check()) return; await settle(); }
  assert.fail('Expected tracker activity did not arrive');
}

for (const initiatorFirst of [true, false]) {
  test(`peers connect when the ${initiatorFirst ? 'initiator' : 'responder'} arrives first`, { timeout: 5000 }, async t => {
    const tracker = new FakeTracker(), shared = await pairing();
    const initiator = peer(tracker, shared, true), responder = peer(tracker, shared, false);
    t.after(() => { initiator.attempt.close(); responder.attempt.close(); });
    const [first, second] = initiatorFirst ? [initiator, responder] : [responder, initiator];
    await first.attempt.start(); await settle();
    await second.attempt.start();
    await initiator.finished;
    assert.equal(initiator.log.offers, 1, 'One offer without waiting for a retry');
    assert.deepEqual(responder.log.answered, ['HC1.offer-1']);
    assert.deepEqual(initiator.log.accepted, ['HC1.answer-to-HC1.offer-1']);
    // Routing data only: no codes in clear on the tracker.
    assert.ok(tracker.frames.every(frame => !JSON.stringify(frame).includes('HC1.')));
    initiator.attempt.close(); responder.attempt.close();
    await settle();
    assert.equal(tracker.peers.size, 0, 'Both peers send stopped on close');
  });
}

test('a client with another key in the swarm is ignored', async t => {
  const tracker = new FakeTracker(), shared = await pairing(), other = await pairing();
  const stranger = peer(tracker, { ...other, infoHash: shared.infoHash }, false);
  const initiator = peer(tracker, shared, true);
  t.after(() => { initiator.attempt.close(); stranger.attempt.close(); });
  await stranger.attempt.start(); await settle();
  await initiator.attempt.start(); await settle(); await settle();
  // The stranger's wake does not open, so it never prompts an offer by itself;
  // the count alone does, and the stranger cannot open that offer.
  assert.equal(initiator.log.offers, 1);
  assert.deepEqual(stranger.log.answered, []);
  assert.deepEqual(initiator.log.errors, []);
  initiator.attempt.close(); stranger.attempt.close();
});

test('tracker refusals and invalid frames end the attempt', { timeout: 5000 }, async t => {
  const tracker = new FakeTracker(), shared = await pairing();
  tracker.refuse = 'swarm limit';
  const refused = peer(tracker, shared, true);
  t.after(() => refused.attempt.close());
  await refused.attempt.start();
  await refused.finished;
  assert.match(refused.log.errors[0]!, /refused the request: swarm limit/);

  const errors: string[] = [];
  let socket: FakeSocket | undefined;
  const client = new TrackerClient('wss://tracker.test/', shared.infoHash, { onPeers: () => {}, onOffer: () => {}, onAnswer: () => {}, onError: error => errors.push(error.message) },
    () => (socket = new FakeSocket(new FakeTracker())) as unknown as WebSocket);
  t.after(() => client.close());
  await client.connect();
  socket!.onmessage?.({ data: 'not json' });
  assert.deepEqual(errors, ['The tracker sent an invalid message.']);
  assert.throws(() => new TrackerClient('wss://tracker.test/', 'short', { onPeers: () => {}, onOffer: () => {}, onAnswer: () => {}, onError: () => {} }));
});

test('cancelling a connecting socket settles immediately and clears its timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const socket = new FakeSocket(new FakeTracker());
  const errors: string[] = [];
  const client = new TrackerClient('wss://tracker.test/', 'h'.repeat(20), {
    onPeers() {}, onOffer() {}, onAnswer() {}, onError: error => errors.push(error.message),
  }, () => socket as unknown as WebSocket);
  const outcome = client.connect().then(() => 'opened', error => error.message);
  let settled = false;
  void outcome.then(() => { settled = true; });
  client.close();
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, true, 'Cancel must settle the pending connect without waiting 15 seconds');
  assert.match(await outcome, /cancelled/i);
  t.mock.timers.tick(30000);
  assert.equal(socket.readyState, 3);
  assert.deepEqual(errors, []);
  await assert.rejects(client.connect(), /closed/i);
});

for (const failure of ['timeout', 'close', 'send'] as const) {
  test(`tracker ${failure} failure rejects the handshake and reports one error`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const socket = new FakeSocket(new FakeTracker()), errors: string[] = [];
    const client = new TrackerClient('wss://tracker.test/', 'h'.repeat(20), {
      onPeers() {}, onOffer() {}, onAnswer() {}, onError: error => errors.push(error.message),
    }, () => socket as unknown as WebSocket);
    t.after(() => client.close());
    const connecting = client.connect();
    const expected = failure === 'timeout' ? /did not respond/ : failure === 'close' ? /closed the connection/ : /Could not send/;
    const rejected = assert.rejects(connecting, expected);
    if (failure === 'timeout') {
      // Keep the fake handshake pending rather than letting its open timer fire.
      socket.readyState = 2;
      t.mock.timers.tick(15000);
    } else if (failure === 'close') socket.onclose?.();
    else {
      socket.send = () => { throw new Error('Socket send failed'); };
      t.mock.timers.tick(0);
    }
    await rejected;
    t.mock.timers.tick(30000);
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, expected);
    assert.equal(socket.readyState, 3);
  });
}

test('a late answer cannot be applied while a replacement offer is gathering', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const tracker = new FakeTracker(), shared = await pairing();
  tracker.holdAnswers = true;
  let offers = 0, release!: () => void;
  const gathering = new Promise<void>(resolve => { release = resolve; });
  const initiator = peer(tracker, shared, true, { createOffer: async () => {
    offers++;
    if (offers === 2) await gathering;
    return `HC1.offer-${offers}`;
  } });
  const responder = peer(tracker, shared, false);
  t.after(() => { release(); initiator.attempt.close(); responder.attempt.close(); });
  await responder.attempt.start(); await settle(); await initiator.attempt.start();
  await until(() => tracker.answers.length === 1);
  const offer = tracker.frames.find(frame => (frame.offers as unknown[])?.length)!;
  const socket = tracker.peers.get(offer.peer_id as string)!;
  t.mock.timers.tick(RETRY_INTERVAL);
  socket.deliver({ action: 'announce', info_hash: shared.infoHash, complete: 0, incomplete: 2 });
  await until(() => offers === 2);
  tracker.answers.shift()!(); await settle();
  assert.deepEqual(initiator.log.accepted, [], 'The old peer connection has already been disposed');
  tracker.holdAnswers = false; release();
  await until(() => initiator.log.accepted.length === 1);
  assert.deepEqual(initiator.log.accepted, ['HC1.answer-to-HC1.offer-2']);
  assert.deepEqual(initiator.log.errors, []);
});

test('unauthenticated frames cannot poison or evict the offer replay cache', async t => {
  const tracker = new FakeTracker(), shared = await pairing();
  const responder = peer(tracker, shared, false);
  t.after(() => responder.attempt.close());
  await responder.attempt.start(); await until(() => tracker.peers.size === 1);
  const socket = [...tracker.peers.values()][0]!;
  const route = { role: 'offer' as const, infoHash: shared.infoHash, offerId: 'o'.repeat(20), from: 'p'.repeat(20), to: '' };
  const sdp = await sealSignal(shared.key, route, 'HC1.valid');
  const deliver = (id: string, text: string) => socket.deliver({ action: 'announce', info_hash: shared.infoHash, peer_id: route.from, offer_id: id, offer: { type: 'offer', sdp: text } });
  deliver(route.offerId, 'HCR1.o.invalid'); await settle();
  deliver(route.offerId, sdp);
  await until(() => responder.log.answered.length === 1);
  for (let n = 0; n < 70; n++) deliver(String(n).padStart(20, 'x'), 'HCR1.o.invalid');
  await settle(); deliver(route.offerId, sdp); await settle();
  assert.deepEqual(responder.log.answered, ['HC1.valid']);
  assert.deepEqual(responder.log.errors, []);
});

test('unanswered offers stop at the retry limit and closing stops further work', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const tracker = new FakeTracker(), shared = await pairing();
  const initiator = peer(tracker, shared, true);
  t.after(() => initiator.attempt.close());
  await initiator.attempt.start(); await until(() => tracker.peers.size === 1);
  const socket = [...tracker.peers.values()][0]!;
  const count = () => socket.deliver({ action: 'announce', info_hash: shared.infoHash, complete: 0, incomplete: 2 });
  for (let n = 1; n <= MAX_SIGNALS; n++) {
    count(); await until(() => tracker.frames.filter(frame => (frame.offers as unknown[])?.length).length === n);
    t.mock.timers.tick(RETRY_INTERVAL);
  }
  count(); await until(() => initiator.log.errors.length === 1);
  assert.match(initiator.log.errors[0]!, /did not respond/);
  count(); await settle();
  assert.equal(initiator.log.offers, MAX_SIGNALS);
  assert.equal(socket.readyState, 3);
});

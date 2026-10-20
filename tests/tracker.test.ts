import test from 'node:test';
import assert from 'node:assert/strict';
import { ReconnectAttempt, TrackerClient, type AttemptHooks } from '../src/lib/tracker.ts';
import { derivePairing, discoveryId, pairingNonce, signalingKey } from '../src/lib/reconnect.ts';

// An in-memory tracker with the routing of webtorrent/bittorrent-tracker:
// counts include the announcing peer, offers go to other registered peers,
// answers go to to_peer_id. Messages are delivered asynchronously.
class FakeTracker {
  peers = new Map<string, FakeSocket>();
  frames: Record<string, unknown>[] = [];
  refuse = '';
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
      if (target) reply(target, { peer_id: peerId, offer_id: data.offer_id, answer: data.answer });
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
  constructor(tracker: FakeTracker) { this.tracker = tracker; setTimeout(() => { this.readyState = 1; this.onopen?.(); }); }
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
function peer(tracker: FakeTracker, shared: { infoHash: string; key: CryptoKey }, initiator: boolean) {
  const log = { offers: 0, answered: [] as string[], accepted: [] as string[], errors: [] as string[] };
  let done: () => void;
  const finished = new Promise<void>(resolve => { done = resolve; });
  const hooks: AttemptHooks = {
    createOffer: async () => `HC1.offer-${++log.offers}`,
    createAnswer: async offer => { log.answered.push(offer); return `HC1.answer-to-${offer}`; },
    acceptAnswer: async answer => { log.accepted.push(answer); done(); },
    onPeers: () => {},
    onError: error => { log.errors.push(error.message); done(); },
  };
  const attempt = new ReconnectAttempt({ url: 'wss://tracker.test/', ...shared, initiator, hooks, connectSocket: tracker.connect });
  return { attempt, log, finished };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));

for (const initiatorFirst of [true, false]) {
  test(`peers connect when the ${initiatorFirst ? 'initiator' : 'responder'} arrives first`, async () => {
    const tracker = new FakeTracker(), shared = await pairing();
    const initiator = peer(tracker, shared, true), responder = peer(tracker, shared, false);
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

test('a client with another key in the swarm is ignored', async () => {
  const tracker = new FakeTracker(), shared = await pairing(), other = await pairing();
  const stranger = peer(tracker, { ...other, infoHash: shared.infoHash }, false);
  const initiator = peer(tracker, shared, true);
  await stranger.attempt.start(); await settle();
  await initiator.attempt.start(); await settle(); await settle();
  // The stranger's wake does not open, so it never prompts an offer by itself;
  // the count alone does, and the stranger cannot open that offer.
  assert.equal(initiator.log.offers, 1);
  assert.deepEqual(stranger.log.answered, []);
  assert.deepEqual(initiator.log.errors, []);
  initiator.attempt.close(); stranger.attempt.close();
});

test('tracker refusals and invalid frames end the attempt', async () => {
  const tracker = new FakeTracker(), shared = await pairing();
  tracker.refuse = 'swarm limit';
  const refused = peer(tracker, shared, true);
  await refused.attempt.start();
  await refused.finished;
  assert.match(refused.log.errors[0]!, /refused the request: swarm limit/);

  const errors: string[] = [];
  let socket: FakeSocket | undefined;
  const client = new TrackerClient('wss://tracker.test/', shared.infoHash, { onPeers: () => {}, onOffer: () => {}, onAnswer: () => {}, onError: error => errors.push(error.message) },
    () => (socket = new FakeSocket(new FakeTracker())) as unknown as WebSocket);
  await client.connect();
  socket!.onmessage?.({ data: 'not json' });
  assert.deepEqual(errors, ['The tracker sent an invalid message.']);
  assert.throws(() => new TrackerClient('wss://tracker.test/', 'short', { onPeers: () => {}, onOffer: () => {}, onAnswer: () => {}, onError: () => {} }));
});

import { MAX_ENVELOPE_LENGTH, openSignal, sealSignal, signalRole, type SignalRoute } from './reconnect.ts';
import { asError, isRecord } from './validation.ts';

// A minimal WebTorrent WebSocket tracker client: announce, offers routed by the
// tracker to registered peers, and answers addressed with to_peer_id. It never
// carries file data. Identifiers are 20-character binary strings, as on the wire.
const ID_LENGTH = 20;
const MAX_FRAME = MAX_ENVELOPE_LENGTH + 4096;
// Re-announce while waiting so the swarm count stays current; trackers drop
// peers whose socket closes, so this is not needed to stay registered.
const KEEPALIVE = 15_000;
export const randomId = () => String.fromCharCode(...crypto.getRandomValues(new Uint8Array(ID_LENGTH)));
const isId = (value: unknown): value is string => typeof value === 'string' && value.length === ID_LENGTH && !/[^\x00-\xff]/.test(value);

export interface TrackerSignal { peerId: string; offerId: string; sdp: string }
export interface TrackerEvents {
  // Other peers currently announced in this swarm.
  onPeers(count: number): void;
  onOffer(signal: TrackerSignal): void;
  onAnswer(signal: TrackerSignal): void;
  onError(error: Error): void;
}
export type SocketFactory = (url: string) => WebSocket;

export class TrackerClient {
  readonly peerId = randomId();
  private socket: WebSocket | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private connectTimer?: ReturnType<typeof setTimeout>;
  private rejectConnect?: (error: Error) => void;
  private closed = false;
  private readonly url: string;
  private readonly infoHash: string;
  private readonly events: TrackerEvents;
  private readonly connectSocket: SocketFactory;
  constructor(url: string, infoHash: string, events: TrackerEvents, connectSocket: SocketFactory = url => new WebSocket(url)) {
    if (!isId(infoHash)) throw new Error('Invalid tracker swarm.');
    this.url = url; this.infoHash = infoHash; this.events = events; this.connectSocket = connectSocket;
  }
  connect() {
    if (this.closed) return Promise.reject(new Error('The tracker connection is closed.'));
    if (this.socket) return Promise.reject(new Error('The tracker connection has already started.'));
    return new Promise<void>((resolve, reject) => {
      let socket: WebSocket;
      try { socket = this.connectSocket(this.url); }
      catch { reject(new Error('Could not open the tracker connection. Check the tracker address and the site’s connect-src policy.')); return; }
      this.socket = socket;
      this.rejectConnect = reject;
      this.connectTimer = setTimeout(() => this.fail(new Error('The tracker did not respond.')), 15_000);
      socket.onopen = () => {
        clearTimeout(this.connectTimer);
        this.announce('started');
        this.rejectConnect = undefined;
        resolve();
      };
      socket.onclose = () => {
        if (this.closed) return;
        const error = new Error('Could not reach the tracker, or it closed the connection.');
        this.fail(error);
      };
      socket.onmessage = event => this.receive(event.data);
    });
  }
  announce(event?: 'started' | 'stopped', offers: { offerId: string; sdp: string }[] = []) {
    this.send({
      ...(event ? { event } : {}), numwant: offers.length, uploaded: 0, downloaded: 0, left: 1,
      ...(event === 'stopped' ? {} : { offers: offers.map(item => ({ offer_id: item.offerId, offer: { type: 'offer', sdp: item.sdp } })) }),
    });
    clearTimeout(this.timer);
    if (!this.closed) this.timer = setTimeout(() => this.announce(), KEEPALIVE);
  }
  answer(to: string, offerId: string, sdp: string) {
    if (!isId(to) || !isId(offerId)) throw new Error('Invalid tracker route.');
    this.send({ to_peer_id: to, offer_id: offerId, answer: { type: 'answer', sdp }, uploaded: 0, downloaded: 0, left: 1 });
  }
  close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.timer); clearTimeout(this.connectTimer);
    this.rejectConnect?.(new Error('Tracker connection cancelled.'));
    this.rejectConnect = undefined;
    const socket = this.socket;
    if (!socket) return;
    socket.onopen = socket.onclose = socket.onmessage = null;
    try { if (socket.readyState === WebSocket.OPEN) this.send({ event: 'stopped', numwant: 0, uploaded: 0, downloaded: 0, left: 1 }, true); } catch { /* best effort */ }
    socket.close();
  }
  private send(data: object, closing = false) {
    if ((this.closed && !closing) || this.socket?.readyState !== WebSocket.OPEN) return;
    try { this.socket.send(JSON.stringify({ action: 'announce', info_hash: this.infoHash, peer_id: this.peerId, ...data })); }
    catch { this.fail(new Error('Could not send to the tracker.')); }
  }
  private fail(error: Error) {
    if (this.closed) return;
    this.rejectConnect?.(error);
    this.rejectConnect = undefined;
    this.close(); this.events.onError(error);
  }
  private receive(raw: unknown) {
    if (this.closed) return;
    let data: unknown;
    try {
      if (typeof raw !== 'string' || raw.length > MAX_FRAME) throw new Error();
      data = JSON.parse(raw);
    } catch { this.fail(new Error('The tracker sent an invalid message.')); return; }
    if (!isRecord(data)) { this.fail(new Error('The tracker sent an invalid message.')); return; }
    if (typeof data['failure reason'] === 'string') { this.fail(new Error(`The tracker refused the request: ${data['failure reason'].slice(0, 200)}`)); return; }
    // Scrapes and other swarms on a shared socket are not ours to handle.
    if (data.action !== 'announce' || data.info_hash !== this.infoHash) return;
    const { complete, incomplete } = data;
    if (Number.isSafeInteger(complete) && Number.isSafeInteger(incomplete)) this.events.onPeers(Math.max(0, (complete as number) + (incomplete as number) - 1));
    if (!isId(data.peer_id) || data.peer_id === this.peerId || !isId(data.offer_id)) return;
    const signal = (value: unknown, type: string) => isRecord(value) && value.type === type && typeof value.sdp === 'string' ? value.sdp : null;
    const offer = signal(data.offer, 'offer'), answer = signal(data.answer, 'answer');
    if (offer !== null) this.events.onOffer({ peerId: data.peer_id, offerId: data.offer_id, sdp: offer });
    else if (answer !== null) this.events.onAnswer({ peerId: data.peer_id, offerId: data.offer_id, sdp: answer });
  }
}

export interface AttemptHooks {
  // Each call replaces the previous local peer connection.
  createOffer(): Promise<string>;
  createAnswer(offer: string): Promise<string>;
  acceptAnswer(answer: string): Promise<void>;
  onPeers(count: number): void;
  onError(error: Error): void;
}
export interface AttemptOptions {
  url: string; infoHash: string; key: CryptoKey;
  // The device with the lower public key offers; the other wakes it.
  initiator: boolean;
  hooks: AttemptHooks;
  connectSocket?: SocketFactory;
}
// Spacing and cap for offers or wakes, so a missing or misbehaving peer cannot
// cause unbounded peer connections or tracker traffic.
export const RETRY_INTERVAL = 15_000;
export const MAX_SIGNALS = 12;
const SEEN_LIMIT = 64;

// One reconnect attempt over one tracker. Whoever arrives second signals at
// once: the initiator with an offer, the other device with a sealed wake that
// prompts the initiator to offer. Envelopes that do not open are ignored, since
// other clients may share a swarm.
export class ReconnectAttempt {
  private readonly tracker: TrackerClient;
  private readonly options: AttemptOptions;
  private offerId = '';
  private lastSignal = 0;
  private signals = 0;
  private working = false;
  private answered = false;
  private closed = false;
  private readonly seen = new Set<string>();
  constructor(options: AttemptOptions) {
    this.options = options;
    this.tracker = new TrackerClient(options.url, options.infoHash, {
      onPeers: count => { if (!this.closed) { options.hooks.onPeers(count); if (count > 0) void this.signal(); } },
      onOffer: signal => void this.receiveOffer(signal),
      onAnswer: signal => void this.receiveAnswer(signal),
      onError: error => this.fail(error),
    }, options.connectSocket);
  }
  start() { return this.tracker.connect(); }
  close() { this.closed = true; this.tracker.close(); }
  private fail(error: unknown) {
    if (this.closed) return;
    this.close(); this.options.hooks.onError(asError(error));
  }
  private route(role: SignalRoute['role'], offerId: string, from: string, to = ''): SignalRoute {
    return { role, infoHash: this.options.infoHash, offerId, from, to };
  }
  private async signal(force = false) {
    // Signaling stops once an answer was sent or applied. If the responder's
    // answer is lost, the initiator is still unanswered and offers again.
    if (this.closed || this.working || this.answered) return;
    if (!force && Date.now() - this.lastSignal < RETRY_INTERVAL) return;
    if (this.signals >= MAX_SIGNALS) { this.fail(new Error('Your peer did not respond. Check that both people pressed Reconnect, or exchange codes manually.')); return; }
    this.signals++; this.working = true; this.lastSignal = Date.now();
    try {
      const { initiator, key } = this.options, offerId = randomId();
      // createOffer replaces the local peer immediately. Its previous answer
      // must stop being eligible before gathering or encryption yields.
      if (initiator) this.offerId = '';
      const code = initiator ? await this.options.hooks.createOffer() : '';
      if (this.closed) return;
      const sdp = await sealSignal(key, this.route(initiator ? 'offer' : 'wake', offerId, this.tracker.peerId), code);
      if (this.closed) return;
      if (initiator) this.offerId = offerId;
      this.tracker.announce(undefined, [{ offerId, sdp }]);
    } catch (error) { this.fail(error); }
    finally { this.working = false; }
  }
  private fresh(offerId: string) {
    if (this.seen.has(offerId)) return false;
    if (this.seen.size >= SEEN_LIMIT) this.seen.delete(this.seen.values().next().value!);
    this.seen.add(offerId);
    return true;
  }
  private async receiveOffer({ peerId, offerId, sdp }: TrackerSignal) {
    const role = signalRole(sdp);
    if (this.closed || this.seen.has(offerId) || (role === 'wake') !== this.options.initiator || role === 'answer' || !role) return;
    let code: string;
    try { code = await openSignal(this.options.key, this.route(role, offerId, peerId), sdp); }
    catch { return; }
    // Only authenticated messages consume replay slots. Invalid tracker
    // traffic must not suppress a valid offer or evict previously seen ones.
    if (this.closed || this.working || !this.fresh(offerId)) return;
    // A wake means the peer just arrived: offer now unless an offer is very recent.
    if (role === 'wake') { if (Date.now() - this.lastSignal > 3000) void this.signal(true); return; }
    this.working = true;
    try {
      const answer = await this.options.hooks.createAnswer(code);
      if (this.closed) return;
      const sealed = await sealSignal(this.options.key, this.route('answer', offerId, this.tracker.peerId, peerId), answer);
      if (this.closed) return;
      this.tracker.answer(peerId, offerId, sealed);
      this.answered = true;
    } catch (error) { this.fail(error); }
    finally { this.working = false; }
  }
  private async receiveAnswer({ peerId, offerId, sdp }: TrackerSignal) {
    if (this.closed || !this.options.initiator || !this.offerId || offerId !== this.offerId) return;
    let code: string;
    try { code = await openSignal(this.options.key, this.route('answer', offerId, peerId, this.tracker.peerId), sdp); }
    catch { return; }
    if (this.closed || offerId !== this.offerId) return;
    this.offerId = '';
    this.answered = true;
    try { await this.options.hooks.acceptAnswer(code); }
    catch (error) { this.fail(error); }
  }
}

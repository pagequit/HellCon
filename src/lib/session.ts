import { Transfer, validateMetadata, type TransferChannel, type FileDestination, type FileMetadata, type TransferState, type TransferResult } from './transfer.ts';
import { CHUNK_SIZE } from './webrtc.ts';
import { asError, isRecord } from './validation.ts';

export const QUEUE_LIMIT = 32;
export interface QueueItem { id: number; file: File }
export interface SessionCallbacks {
  onReady(): void;
  onQueue(items: QueueItem[]): void;
  onState(direction: 'send' | 'receive', state: TransferState, meta: FileMetadata): void;
  onProgress(direction: 'send' | 'receive', bytes: number, size: number): void;
  onComplete(direction: 'send' | 'receive', result: TransferResult): void;
  onDecline(direction: 'send' | 'receive', meta: FileMetadata): void;
  onError(error: Error): void;
  onClose(): void;
  // Reconnect setup messages, delivered only after both peers verified.
  onPairing?(message: Record<string, unknown>): void;
}
export interface SessionAuthentication { sign(): Promise<string>; verify(proof: unknown): Promise<void> }
interface Active { id: number; transfer: Transfer; meta: FileMetadata }

// One sequential queue per direction. At most two active transfers share the
// transport, with separate bounded Transfer windows and unique session IDs.
export class FileSession {
  private pending: QueueItem[] = [];
  private outgoing: Active | null = null;
  private incoming: Active | null = null;
  private nextId: number;
  private lastRemoteId = 0;
  private verified = false;
  private peerReady = false;
  private readySent = false;
  private started = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout>;
  private authentication?: SessionAuthentication;
  private proofSent = false;
  private incomingBytes = 0;
  private processing = Promise.resolve();
  private readonly dc: TransferChannel;
  private readonly initiator: boolean;
  private readonly callbacks: SessionCallbacks;
  constructor(dc: TransferChannel, initiator: boolean, callbacks: SessionCallbacks) {
    this.dc = dc; this.initiator = initiator; this.callbacks = callbacks;
    this.nextId = initiator ? 1 : 2;
    dc.binaryType = 'arraybuffer';
    dc.onopen = () => this.ready();
    dc.onmessage = event => {
      if (this.closed) return;
      const data: unknown = event.data;
      if (!this.verified) {
        try {
          if (typeof data !== 'string' || data.length > 4096 || JSON.parse(data)?.type !== 'ready') throw new Error('File data arrived before verification.');
        } catch (error) { this.fail(error); return; }
      }
      const size = typeof data === 'string' ? data.length * 2 : data instanceof ArrayBuffer ? data.byteLength : 0;
      this.incomingBytes += size;
      if (!size || this.incomingBytes > 2 * 1024 * 1024) { this.fail(new Error('Session receive queue exceeded.')); return; }
      this.processing = this.processing.then(() => this.message(data)).catch(error => this.fail(error)).finally(() => { this.incomingBytes -= size; });
    };
    dc.onclose = () => this.outgoing || this.incoming ? this.fail(new Error('Connection closed. Unfinished files were cancelled.')) : this.close();
    dc.onerror = () => this.fail(new Error('Connection failed. Exchange fresh codes.'));
    this.timer = setTimeout(() => this.fail(new Error('Verification timed out.')), 5 * 60 * 1000);
  }
  private control(data: object) { this.dc.send(JSON.stringify({ v: 3, ...data })); }
  authenticate(authentication: SessionAuthentication) {
    if (this.readySent || this.closed) throw new Error('Identity setup is too late.');
    this.authentication = authentication;
  }
  verify() { this.verified = true; this.ready(); }
  private ready() { void this.sendReady().catch(error => this.fail(error)); }
  private async sendReady() {
    if (this.closed || !this.verified || this.dc.readyState !== 'open') return;
    try {
      if (!this.readySent) {
        this.readySent = true;
        const proof = await this.authentication?.sign();
        if (this.closed) return;
        this.control({ type: 'ready', ...(proof ? { proof } : {}) });
        this.proofSent = true;
      }
      if (!this.proofSent) return;
      if (this.peerReady && !this.started) {
        this.started = true; clearTimeout(this.timer); this.callbacks.onReady(); this.pump();
      }
    } catch (error) { this.fail(error); }
  }
  add(files: File[]) {
    if (this.closed) throw new Error('Connection ended.');
    if (files.length + this.pending.length + (this.outgoing ? 1 : 0) > QUEUE_LIMIT) throw new Error(`Queue up to ${QUEUE_LIMIT} files at a time.`);
    for (const file of files) validateMetadata({ name: file.name, size: file.size, mime: file.type || '' });
    if (this.nextId + files.length * 2 > 0xffffffff) throw new Error('Start a new session.');
    for (const file of files) { this.pending.push({ id: this.nextId, file }); this.nextId += 2; }
    this.callbacks.onQueue([...this.pending]); this.pump();
  }
  sendPairing(message: Record<string, unknown>) {
    if (!this.started || this.closed) throw new Error('Connection ended.');
    this.control({ ...message, type: 'pairing' });
  }
  remove(id: number) { this.pending = this.pending.filter(item => item.id !== id); this.callbacks.onQueue([...this.pending]); }
  accept(destination: FileDestination | null = null) {
    if (!this.incoming) throw new Error('File is no longer available.');
    this.incoming.transfer.accept(destination);
  }
  decline() {
    const item = this.incoming;
    if (!item || item.transfer.state !== 'choose-storage') return;
    this.control({ type: 'decline', id: item.id });
    this.incoming = null; item.transfer.close(); this.callbacks.onDecline('receive', item.meta);
  }
  private pump() {
    if (!this.started || this.closed || this.outgoing || !this.pending.length) return;
    const item = this.pending.shift()!;
    this.callbacks.onQueue([...this.pending]);
    const meta = validateMetadata({ name: item.file.name, size: item.file.size, mime: item.file.type || '' });
    this.control({ type: 'start', id: item.id });
    this.outgoing = this.create(item.id, item.file, meta);
    this.outgoing.transfer.verify();
  }
  private create(id: number, file: File | null, meta: FileMetadata): Active {
    const raw = this.dc;
    const channel = new EventTarget() as TransferChannel;
    channel.binaryType = 'arraybuffer'; channel.bufferedAmountLowThreshold = 0;
    channel.onopen = channel.onmessage = channel.onclose = channel.onerror = null;
    let ended = false;
    Object.defineProperties(channel, {
      readyState: { get: () => ended ? 'closed' : raw.readyState },
      bufferedAmount: { get: () => raw.bufferedAmount },
      bufferedAmountLowThreshold: { get: () => raw.bufferedAmountLowThreshold, set: value => { raw.bufferedAmountLowThreshold = value; } },
    });
    const drain = () => channel.dispatchEvent(new Event('bufferedamountlow'));
    const close = () => channel.dispatchEvent(new Event('close'));
    raw.addEventListener('bufferedamountlow', drain);
    raw.addEventListener('close', close);
    channel.close = () => { ended = true; raw.removeEventListener('bufferedamountlow', drain); raw.removeEventListener('close', close); channel.dispatchEvent(new Event('close')); };
    channel.send = data => {
      if (ended || this.closed) throw new Error('Connection ended.');
      if (typeof data === 'string') this.control({ type: 'frame', id, data });
      else {
        const packet = new Uint8Array(data.byteLength + 4);
        new DataView(packet.buffer).setUint32(0, id);
        packet.set(new Uint8Array(data), 4); raw.send(packet.buffer);
      }
    };
    const direction = file ? 'send' : 'receive';
    const item: Active = { id, meta, transfer: new Transfer(channel, {
      file,
      onState: state => this.callbacks.onState(direction, state, item.meta),
      onMeta: metadata => { item.meta = metadata; this.callbacks.onState(direction, 'choose-storage', metadata); },
      onProgress: (bytes, size) => this.callbacks.onProgress(direction, bytes, size),
      onComplete: result => {
        if (this.closed) return;
        if (direction === 'send') this.outgoing = null; else this.incoming = null;
        item.transfer.close(); this.callbacks.onComplete(direction, result);
        queueMicrotask(() => { try { this.pump(); } catch (error) { this.fail(error); } });
      },
      onError: error => this.fail(error),
    }) };
    return item;
  }
  private async message(data: unknown) {
    if (this.closed) return;
    if (data instanceof ArrayBuffer) {
      if (!this.started || data.byteLength <= 4 || data.byteLength > CHUNK_SIZE + 4) throw new Error('Invalid file packet.');
      const id = new DataView(data).getUint32(0);
      if (!this.incoming || this.incoming.id !== id) throw new Error('Unexpected file ID.');
      this.incoming.transfer.enqueue(data.slice(4)); return;
    }
    if (typeof data !== 'string' || data.length > 4096) throw new Error('Invalid session message.');
    const msg: unknown = JSON.parse(data);
    if (!isRecord(msg) || msg.v !== 3) throw new Error('Unsupported session protocol.');
    if (msg.type === 'ready' && !this.peerReady) {
      if (this.authentication) await this.authentication.verify(msg.proof);
      else if (msg.proof !== undefined) throw new Error('Unexpected device proof.');
      if (this.closed) return;
      this.peerReady = true; this.ready(); return;
    }
    if (!this.started) throw new Error('File data arrived before verification.');
    if (msg.type === 'pairing' && this.callbacks.onPairing) { this.callbacks.onPairing(msg); return; }
    if (typeof msg.id !== 'number' || !Number.isInteger(msg.id) || msg.id <= 0 || msg.id > 0xffffffff) throw new Error('Invalid file ID.');
    if (msg.type === 'start') {
      if (this.incoming || msg.id % 2 !== (this.initiator ? 0 : 1) || msg.id <= this.lastRemoteId) throw new Error('Unexpected file offer.');
      this.lastRemoteId = msg.id;
      this.incoming = this.create(msg.id, null, { name: '', size: 0, mime: '' });
      this.incoming.transfer.verify(); return;
    }
    if (msg.type === 'decline') {
      const item = this.outgoing;
      if (!item || item.id !== msg.id || item.transfer.state !== 'waiting-accept') throw new Error('Unexpected decline.');
      this.outgoing = null; item.transfer.close(); this.callbacks.onDecline('send', item.meta); this.pump(); return;
    }
    if (msg.type === 'frame' && typeof msg.data === 'string') {
      const item = [this.incoming, this.outgoing].find(item => item?.id === msg.id);
      if (!item) throw new Error('Unexpected file ID.');
      item.transfer.enqueue(msg.data); return;
    }
    throw new Error('Unexpected session message.');
  }
  private fail(error: unknown) { if (!this.closed) { this.callbacks.onError(asError(error)); this.close(); } }
  close() {
    if (this.closed) return;
    this.closed = true; clearTimeout(this.timer);
    this.outgoing?.transfer.close(); this.incoming?.transfer.close(); this.pending = [];
    this.dc.onmessage = this.dc.onopen = this.dc.onclose = this.dc.onerror = null;
    this.dc.close(); this.callbacks.onQueue([]); this.callbacks.onClose();
  }
}

import { fromBase64Url, MAX_CODE_LENGTH, toBase64Url } from './codes.ts';
import { isRecord } from './validation.ts';

// Tracker reconnect for paired devices. Both peers contribute a nonce over an
// authenticated session; HKDF turns them into a stored base key, from which a
// daily swarm identifier and a signaling key are derived. Trackers only see
// sealed envelopes; device proofs still authenticate every reconnected session.
export const RECONNECT_VERSION = 1;
export interface ReconnectPairing {
  version: 1;
  // Agreed at pairing time, in order. The first release contacts only the first.
  trackers: string[];
  // Non-extractable HKDF base key.
  key: CryptoKey;
  localKey: string;
  peerKey: string;
}
export interface PairingContext {
  proposerNonce: string; acceptorNonce: string;
  proposerKey: string; acceptorKey: string;
  offerFingerprint: string; answerFingerprint: string;
  tracker: string;
}
export type SignalRole = 'wake' | 'offer' | 'answer';
// Tracker routing fields as 20-character binary strings; `to` is empty for offers.
export interface SignalRoute { role: SignalRole; infoHash: string; offerId: string; from: string; to: string }

const PREFIX = 'HCR1.';
const ROLES: Record<SignalRole, string> = { wake: 'w', offer: 'o', answer: 'a' };
// Envelopes expire quickly; the tolerance absorbs clock differences between devices.
export const SIGNAL_LIFETIME = 2 * 60 * 1000;
export const CLOCK_TOLERANCE = 5 * 60 * 1000;
export const MAX_ENVELOPE_LENGTH = Math.ceil((MAX_CODE_LENGTH + 256) * 4 / 3) + 64;
const INVALID = 'Invalid reconnect message.';

const encoder = new TextEncoder();
const label = (...parts: (string | number)[]) => encoder.encode(JSON.stringify(['HellCon reconnect', RECONNECT_VERSION, ...parts]));
const hex = (bytes: Uint8Array) => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
const binaryHex = (text: string) => hex(Uint8Array.from(text, char => char.charCodeAt(0)));
function unhex(value: unknown, length: number) {
  if (typeof value !== 'string' || value.length !== length * 2 || !/^[0-9a-f]+$/.test(value)) throw new Error('Invalid reconnect setup.');
  return Uint8Array.from(value.match(/../g)!, n => parseInt(n, 16));
}

export function pairingNonce() { return hex(crypto.getRandomValues(new Uint8Array(32))); }
export function parseNonce(value: unknown) { unhex(value, 32); return value as string; }
export const utcDay = (time = Date.now()) => Math.floor(time / 86_400_000);

// Accepts one secure WebSocket URL; plain ws:// only for this machine.
export function trackerUrl(value: unknown) {
  if (typeof value !== 'string' || value.length > 1024) throw new Error('Enter a tracker address starting with wss://.');
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('Enter a tracker address starting with wss://.'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'wss:' && !(url.protocol === 'ws:' && loopback)) throw new Error('Enter a tracker address starting with wss://.');
  if (url.username || url.password || url.hash) throw new Error('Tracker addresses cannot contain credentials or a fragment.');
  return url.href;
}

export async function derivePairing(context: PairingContext) {
  const ikm = new Uint8Array(64);
  ikm.set(unhex(context.proposerNonce, 32)); ikm.set(unhex(context.acceptorNonce, 32), 32);
  unhex(context.proposerKey, 65); unhex(context.acceptorKey, 65);
  if (context.proposerKey === context.acceptorKey) throw new Error('Reconnect needs two different devices.');
  const salt = await crypto.subtle.digest('SHA-256', label('pairing', context.proposerKey, context.acceptorKey, context.offerFingerprint, context.answerFingerprint, trackerUrl(context.tracker)));
  const input = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: label('base') }, input, 256);
  return crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveBits', 'deriveKey']);
}

// The tracker's info_hash for one UTC day, as a 20-byte binary string.
export async function discoveryId(key: CryptoKey, day = utcDay()) {
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: label('discovery', day) }, key, 160);
  return String.fromCharCode(...new Uint8Array(bits));
}

export function signalingKey(key: CryptoKey) {
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: label('signaling') }, key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

function associatedData(route: SignalRoute) {
  return label('signal', route.role, binaryHex(route.infoHash), binaryHex(route.offerId), binaryHex(route.from), binaryHex(route.to));
}

export function signalRole(text: unknown): SignalRole | null {
  if (typeof text !== 'string' || !text.startsWith(PREFIX)) return null;
  return (Object.keys(ROLES) as SignalRole[]).find(role => text.startsWith(`${PREFIX}${ROLES[role]}.`)) ?? null;
}

// Wakes carry no code; offers and answers carry a complete HellCon code.
export async function sealSignal(key: CryptoKey, route: SignalRoute, code: string, now = Date.now()) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = encoder.encode(JSON.stringify({ expires: now + SIGNAL_LIFETIME, code }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: associatedData(route) }, key, plain));
  const body = new Uint8Array(iv.length + sealed.length);
  body.set(iv); body.set(sealed, iv.length);
  return `${PREFIX}${ROLES[route.role]}.${toBase64Url(body)}`;
}

export async function openSignal(key: CryptoKey, route: SignalRoute, text: unknown, now = Date.now()) {
  if (typeof text !== 'string' || text.length > MAX_ENVELOPE_LENGTH || signalRole(text) !== route.role) throw new Error(INVALID);
  const body = fromBase64Url(text.slice(PREFIX.length + 2), INVALID);
  if (body.length < 12 + 16) throw new Error(INVALID);
  let data: unknown;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: body.subarray(0, 12), additionalData: associatedData(route) }, key, body.subarray(12));
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(plain));
  } catch { throw new Error(INVALID); }
  if (!isRecord(data) || typeof data.code !== 'string' || typeof data.expires !== 'number' || (route.role === 'wake') !== !data.code) throw new Error(INVALID);
  if (data.expires < now - CLOCK_TOLERANCE || data.expires > now + SIGNAL_LIFETIME + CLOCK_TOLERANCE) throw new Error('Reconnect message expired. Check both devices’ clocks.');
  return data.code;
}

// Compared over each authenticated session, so a pairing stored or turned off
// on only one side is noticed. It travels only inside the encrypted session.
export async function pairingCheck(key: CryptoKey) {
  return hex(new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: label('check') }, key, 128)));
}
export function parseCheck(value: unknown) {
  if (value === '') return value;
  unhex(value, 16);
  return value as string;
}

// Connection discovery: a per-browser preference for new reconnect setups.
// Existing pairings keep the tracker they were set up with.
export type DiscoveryChoice = 'manual' | 'default' | 'custom';
export interface DiscoverySettings { choice: DiscoveryChoice; custom: string }
const DISCOVERY_STORAGE = 'hellcon-discovery';
export function loadDiscovery(defaultTracker: string): DiscoverySettings {
  const fallback: DiscoverySettings = { choice: defaultTracker ? 'default' : 'manual', custom: '' };
  try {
    const data: unknown = JSON.parse(localStorage.getItem(DISCOVERY_STORAGE) ?? 'null');
    if (!isRecord(data) || !['manual', 'default', 'custom'].includes(data.choice as string) || typeof data.custom !== 'string') return fallback;
    const choice = data.choice === 'default' && !defaultTracker ? 'manual' : data.choice as DiscoveryChoice;
    return { choice, custom: data.custom.slice(0, 1024) };
  } catch { return fallback; }
}
export function saveDiscovery(settings: DiscoverySettings) {
  try { localStorage.setItem(DISCOVERY_STORAGE, JSON.stringify({ choice: settings.choice, custom: settings.custom })); }
  catch { /* the preference lasts for this page */ }
}
// The concrete tracker a new pairing would use, or '' for manual codes.
export function discoveryTracker(settings: DiscoverySettings, defaultTracker: string) {
  if (settings.choice === 'manual') return '';
  return trackerUrl(settings.choice === 'default' ? defaultTracker : settings.custom);
}

// Storage validation: an unusable pairing is dropped rather than failing the record.
export function parsePairing(value: unknown, peerKey: string): ReconnectPairing | null {
  if (!isRecord(value) || value.version !== RECONNECT_VERSION || !peerKey || value.peerKey !== peerKey) return null;
  if (!(value.key instanceof CryptoKey) || value.key.algorithm.name !== 'HKDF' || typeof value.localKey !== 'string' || !/^04[0-9a-f]{128}$/.test(value.localKey)) return null;
  if (!Array.isArray(value.trackers) || value.trackers.length < 1 || value.trackers.length > 4) return null;
  try { return { version: RECONNECT_VERSION, trackers: value.trackers.map(trackerUrl), key: value.key, localKey: value.localKey, peerKey }; }
  catch { return null; }
}

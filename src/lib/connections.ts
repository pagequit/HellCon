import { parsePairing, type ReconnectPairing } from './reconnect.ts';
import { isRecord } from './validation.ts';

export const CONNECTION_LIMIT = 100;
export interface SavedConnection {
  id: string;
  number: number;
  name: string;
  // The peer this connection trusts. Only set after mutual verification.
  peerKey: string;
  // Per-connection opt-in to include this browser's identity in codes.
  rememberDevice: boolean;
  // Tracker reconnect with the paired device. Cleared whenever that device changes.
  reconnect: ReconnectPairing | null;
}
export type ConnectionUpdate = { name: string } | { peerKey: string } | { rememberDevice: boolean } | { reconnect: ReconnectPairing | null };
export function connectionName(value: string) {
  const name = value.trim();
  if (!name || name.length > 80) throw new Error('Use a connection name between 1 and 80 characters.');
  return name;
}
export function updateConnection(current: SavedConnection, update: ConnectionUpdate): SavedConnection {
  if ('name' in update) return { ...current, name: connectionName(update.name) };
  if ('peerKey' in update) {
    if (update.peerKey && !/^04[0-9a-f]{128}$/.test(update.peerKey)) throw new Error('Invalid paired device.');
    return { ...current, peerKey: update.peerKey, reconnect: update.peerKey === current.peerKey ? current.reconnect : null };
  }
  if ('rememberDevice' in update) return { ...current, rememberDevice: update.rememberDevice === true };
  if ('reconnect' in update) {
    if (!update.reconnect) return { ...current, reconnect: null };
    const reconnect = parsePairing(update.reconnect, current.peerKey);
    if (!reconnect) throw new Error('Reconnect needs this connection’s paired device. Pair again and retry.');
    return { ...current, reconnect };
  }
  throw new Error('Invalid connection update.');
}
export function emptyConnection(number = 1): SavedConnection {
  return { id: crypto.randomUUID(), number, name: `Con ${number}`, peerKey: '', rememberDevice: false, reconnect: null };
}
function validateConnection(value: unknown): SavedConnection {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || !Number.isSafeInteger(value.number) || (value.number as number) < 1 ||
      typeof value.name !== 'string' || typeof value.peerKey !== 'string') throw new Error('Saved connections are unreadable.');
  const record = updateConnection({ id: value.id, number: value.number as number, name: connectionName(value.name), peerKey: '', rememberDevice: value.rememberDevice === true, reconnect: null }, { peerKey: value.peerKey });
  return { ...record, reconnect: parsePairing(value.reconnect, record.peerKey) };
}
async function database() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('hellcon-connections', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('connections', { keyPath: 'id' });
    request.onsuccess = () => { request.result.onversionchange = () => request.result.close(); resolve(request.result); };
    request.onerror = () => reject(new Error('Connection storage is unavailable.'));
    request.onblocked = () => reject(new Error('Close other HellCon tabs to open connection storage.'));
  });
}
// Read and write within one transaction so other tabs cannot overwrite a rename
// or paired device with a stale copy of the entire record.
async function change(action: (records: SavedConnection[], store: IDBObjectStore) => void) {
  const db = await database();
  try {
    return await new Promise<SavedConnection[]>((resolve, reject) => {
      const tx = db.transaction('connections', 'readwrite'), store = tx.objectStore('connections');
      let records: SavedConnection[] = [], failure: unknown;
      const read = store.getAll();
      read.onsuccess = () => {
        try {
          records = read.result.map((raw: unknown) => {
            const record = validateConnection(raw);
            // Pre-release 0.0.5 builds saved filenames here. Remove them on the first load.
            if (isRecord(raw) && 'history' in raw) store.put(record);
            return record;
          }).sort((a, b) => a.number - b.number);
          action(records, store);
        } catch (error) { failure = error; tx.abort(); }
      };
      tx.oncomplete = () => resolve(records);
      tx.onabort = tx.onerror = () => reject(failure || new Error('Could not save connections.'));
    });
  } finally { db.close(); }
}
export function loadConnections() {
  return change((records, store) => {
    if (!records.length) { const first = emptyConnection(); store.add(first); records.push(first); }
  });
}
export async function addConnection() {
  const records = await change((records, store) => {
    if (records.length >= CONNECTION_LIMIT) throw new Error(`Keep up to ${CONNECTION_LIMIT} connections.`);
    const record = emptyConnection(Math.max(0, ...records.map(item => item.number)) + 1);
    store.add(record); records.push(record);
  });
  return records;
}
export function saveConnection(id: string, update: ConnectionUpdate) {
  return change((records, store) => {
    const index = records.findIndex(item => item.id === id);
    if (index < 0) throw new Error('This connection is no longer saved. Reload the page.');
    const record = updateConnection(records[index]!, update);
    store.put(record); records[index] = record;
  });
}
export function removeConnection(id: string) {
  return change((records, store) => {
    const index = records.findIndex(item => item.id === id);
    if (index >= 0) { store.delete(id); records.splice(index, 1); }
    if (!records.length) { const first = emptyConnection(); store.add(first); records.push(first); }
  });
}

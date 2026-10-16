<script setup lang="ts">
import { asError } from '../lib/validation.ts';
import type { Fingerprints, IceOptions, NetworkSettings as NetworkSettingsModel } from '../lib/webrtc.ts';
import type { FileMetadata, TransferState, FileDestination } from '../lib/transfer.ts';
import { computed, onBeforeUnmount, ref } from 'vue';
import NetworkSettings from './NetworkSettings.vue';
import { acceptAnswerCode, createAnswerCode, createOfferCode, createPeerConnection, fetchTurnOptions, iceConfiguration, getFingerprints, MAX_SIGNAL_LENGTH, STUN_PROVIDERS } from '../lib/webrtc.ts';
import { MEMORY_LIMIT, Transfer, validateMetadata } from '../lib/transfer.ts';
import { ConnectionDiagnostics } from '../lib/connection-diagnostics.ts';
import { createDownloadDestination, supportsStreamingDownload } from '../lib/download.ts';

type Step = 'idle' | 'gathering' | 'offer-ready' | 'answer-ready' | TransferState;
interface Session {
  pc: RTCPeerConnection;
  options: IceOptions;
  file: File | null;
  controller: AbortController;
  transfer: Transfer | null;
  diagnostics: ConnectionDiagnostics;
  timer?: ReturnType<typeof setTimeout>;
}

const props = defineProps<{ sending?: boolean }>();
const file = ref<File | null>(null);
const inputCode = ref('');
const outputCode = ref('');
const step = ref<Step>('idle');
const error = ref('');
const copied = ref(false);
const fps = ref<Fingerprints | null>(null);
const verified = ref(false);
const progress = ref(0);
const incoming = ref<FileMetadata | null>(null);
const downloadUrl = ref('');
const choosing = ref(false);
const dragover = ref(false);
const diagnosticLines = ref<string[]>([]);
let latestDiagnostics: ConnectionDiagnostics | null = null;
const iceEndpoint = location.protocol === 'file:' ? '' : import.meta.env.VITE_ICE_ENDPOINT || '';
const defaultStun = location.protocol === 'file:' ? '' : import.meta.env.VITE_STUN_URL || '';
const settings = ref<NetworkSettingsModel>({ stunChoice: defaultStun ? 'custom' : 'pagequit', customStun: defaultStun, allowTurn: false, managedTurn: !!iceEndpoint, turnUrl: '', username: '', credential: '' });
const managedCredentials = ref<IceOptions | null>(null);
const canSaveToDisk = typeof window.showSaveFilePicker === 'function';
const canStreamDownload = supportsStreamingDownload();
const streamedDownload = ref(false);
let active: Session | null = null;
let copyTimer: ReturnType<typeof setTimeout> | undefined;
const busy = computed(() => !['idle', 'closed', 'done'].includes(step.value));
const status = computed(() => ({
  idle: props.sending ? 'Choose a file to start.' : 'Paste the sender’s connection code to start.',
  gathering: 'Gathering connection info (up to 30 seconds)…',
  'offer-ready': 'Send your code through an authenticated channel, then paste the answer.',
  'answer-ready': 'Send your answer back, then compare both full fingerprints.',
  verification: verified.value ? 'Waiting for the connection and your peer’s verification…' : 'Compare both full fingerprints before confirming.',
  'waiting-accept': 'Waiting for the receiver to accept the file…',
  'choose-storage': 'Choose how to receive this file.',
  sending: 'Sending…', receiving: 'Receiving…', saving: 'Saving file…',
  'awaiting-receipt': 'Waiting for the receiver to confirm the complete file…',
  done: props.sending ? 'The receiver confirmed the complete file.' : (downloadUrl.value ? 'File received. Save it below.' : streamedDownload.value ? 'File handed to your browser. Check Downloads for the final save result.' : 'File saved to disk.'),
  closed: props.sending
    ? 'Create a new code, then ask the receiver for a new answer. Previous codes cannot reopen a closed connection.'
    : 'Ask the sender for a new code and paste it above. Previous codes cannot reopen a closed connection.',
}[step.value] || ''));

function revokeDownload() {
  if (downloadUrl.value) URL.revokeObjectURL(downloadUrl.value);
  downloadUrl.value = '';
}
function dispose() {
  const old = active;
  active = null;
  if (!old) return;
  clearTimeout(old.timer);
  // Start the snapshot before aborting/closing anything; close the peer after
  // stats resolve (bounded to 300 ms), so failure evidence remains available.
  void old.diagnostics.finish(() => old.pc.close());
  old.controller.abort();
  old.transfer?.close();
  old.pc.ondatachannel = old.pc.onconnectionstatechange = null;
}
function reset(keepNetwork = false) {
  dispose(); revokeDownload(); clearTimeout(copyTimer);
  latestDiagnostics = null; diagnosticLines.value = [];
  managedCredentials.value = null;
  if (!keepNetwork) settings.value.allowTurn = false;
  inputCode.value = outputCode.value = error.value = '';
  fps.value = incoming.value = null;
  verified.value = copied.value = choosing.value = false;
  progress.value = 0; step.value = 'idle'; streamedDownload.value = false;
}
function fail(session: Session, err: unknown) {
  if (active !== session) return;
  session.diagnostics.record('session failed');
  dispose(); revokeDownload();
  managedCredentials.value = null;
  fps.value = incoming.value = null;
  outputCode.value = ''; verified.value = false;
  settings.value.allowTurn = false;
  error.value = asError(err).message; step.value = 'closed';
}
function pickFiles(event: Event) {
  const selected = event.target instanceof HTMLInputElement ? event.target.files?.[0]
    : event instanceof DragEvent ? event.dataTransfer?.files[0] : undefined;
  if (!selected) return;
  reset();
  if (!Number.isSafeInteger(selected.size) || selected.size < 0) { file.value = null; error.value = 'This file’s size cannot be represented accurately.'; return; }
  file.value = selected;
}
function attach(session: Session, channel: RTCDataChannel) {
  if (active !== session) { channel.close(); return; }
  if (session.transfer || channel.label !== 'hellcon-v2' || !channel.ordered || channel.maxRetransmits !== null || channel.maxPacketLifeTime !== null) {
    channel.close(); fail(session, new Error('Unexpected data channel.')); return;
  }
  session.transfer = new Transfer(channel, {
    file: props.sending ? session.file : null,
    onState: state => { if (active === session) { step.value = state; session.diagnostics.record(`transfer ${state}`); } },
    onMeta: meta => { if (active === session) incoming.value = meta; },
    onProgress: (bytes, size) => { if (active === session) progress.value = Math.min(99, Math.floor(bytes / Math.max(size, 1) * 100)); },
    onComplete: ({ blob }) => {
      if (active !== session) return;
      progress.value = 100;
      managedCredentials.value = null;
      settings.value.allowTurn = false;
      if (blob) downloadUrl.value = URL.createObjectURL(blob);
      // The receiver leaves the channel open until its completion ACK reaches the sender.
      if (props.sending) dispose();
      else {
        clearTimeout(session.timer);
        session.timer = setTimeout(() => { if (active === session) dispose(); }, 10000);
      }
    },
    onError: err => fail(session, err),
  });
  if (verified.value) session.transfer.verify();
}
function start() {
  const chosen = settings.value;
  const options = {
    ...chosen,
    stunUrl: chosen.stunChoice === 'custom' ? chosen.customStun.trim() || null : STUN_PROVIDERS.find(p => p.id === chosen.stunChoice)?.url ?? null,
    turnUrl: chosen.turnUrl.trim(),
  };
  // Fetch managed credentials before gathering, while retaining normal cancellation.
  const pc = createPeerConnection(iceEndpoint && options.managedTurn ? { ...options, allowTurn: false } : options);
  let diagnostics: ConnectionDiagnostics;
  diagnostics = new ConnectionDiagnostics(pc, lines => {
    if (latestDiagnostics === diagnostics) diagnosticLines.value = lines;
  });
  latestDiagnostics = diagnostics; diagnosticLines.value = [...diagnostics.lines];
  const session: Session = { pc, options, file: file.value, controller: new AbortController(), transfer: null, diagnostics };
  active = session;
  session.timer = setTimeout(() => fail(session, new Error('Connection timed out. Start again with new codes.')), 5 * 60 * 1000);
  pc.ondatachannel = event => attach(session, event.channel);
  pc.onconnectionstatechange = () => {
    if (active !== session) return;
    if (['failed', 'closed'].includes(pc.connectionState)) {
      if (step.value === 'done') dispose();
      else fail(session, new Error('Connection failed. Direct connections may be blocked; TURN is available only if both people opt in.'));
    }
  };
  return session;
}
async function createCode() {
  const pasted = inputCode.value;
  reset(true); inputCode.value = props.sending ? '' : pasted; step.value = 'gathering';
  let session: Session | undefined;
  try {
    if (props.sending) {
      if (!file.value) throw new Error('Choose a file first.');
      validateMetadata({ name: file.value.name, size: file.value.size, mime: file.value.type || '' });
    }
    session = start();
    const configured = await fetchTurnOptions(session.options, iceEndpoint, { signal: session.controller.signal });
    if (active !== session) return;
    session.pc.setConfiguration(iceConfiguration(configured));
    managedCredentials.value = session.options.allowTurn && session.options.managedTurn ? configured : null;
    const options = { ...session.options, signal: session.controller.signal };
    if (props.sending) attach(session, session.pc.createDataChannel('hellcon-v2'));
    const code = props.sending ? await createOfferCode(session.pc, options) : await createAnswerCode(session.pc, pasted, options);
    if (active !== session) return;
    outputCode.value = code;
    session.diagnostics.record(props.sending ? 'offer ready' : 'answer ready');
    session.diagnostics.descriptions();
    if (!props.sending) fps.value = getFingerprints(session.pc, options);
    step.value = props.sending ? 'offer-ready' : 'answer-ready';
  } catch (err) {
    if (session) fail(session, err);
    else { settings.value.allowTurn = false; error.value = asError(err).message; step.value = 'closed'; }
  }
}
async function useAnswer() {
  const session = active;
  if (!session || step.value !== 'offer-ready') return;
  error.value = '';
  step.value = 'verification';
  try {
    await acceptAnswerCode(session.pc, inputCode.value, session.options);
    if (active !== session) return;
    session.diagnostics.record('answer applied');
    session.diagnostics.descriptions();
    void session.diagnostics.capture();
    fps.value = getFingerprints(session.pc, session.options);
  } catch (err) {
    if (active !== session) return;
    // A rejected answer does not consume a valid local offer. Let the user
    // correct a paste error instead of silently invalidating both peers' codes.
    if (session.pc.signalingState === 'have-local-offer') {
      error.value = `${asError(err, 'Invalid answer.').message} Correct the answer and connect again; your offer is still valid.`;
      step.value = 'offer-ready';
    } else fail(session, err);
  }
}
function verify() {
  if (!active || !fps.value || verified.value) return;
  verified.value = true; step.value = 'verification';
  // Gathering/handshake timeout ends; Transfer manages verification and transfer deadlines.
  const session = active;
  clearTimeout(session.timer);
  session.timer = setTimeout(() => { if (active === session && !session.transfer) fail(session, new Error('Connection timed out.')); }, 60000);
  session.transfer?.verify();
}
async function acceptFile(destination: 'disk' | 'memory' | 'download') {
  const session = active;
  if (!session?.transfer || !incoming.value || choosing.value || step.value !== 'choose-storage') return;
  choosing.value = true; error.value = '';
  let writable: FileDestination | undefined;
  try {
    if (destination === 'download') {
      writable = await createDownloadDestination(incoming.value, session.controller.signal);
      if (active !== session) { await writable.abort(); return; }
    } else if (destination === 'disk') {
      if (!window.showSaveFilePicker) throw new Error('Direct-to-disk saving is unavailable.');
      const handle = await window.showSaveFilePicker({ suggestedName: incoming.value.name });
      if (active !== session) return;
      writable = await handle.createWritable();
      if (active !== session) { await writable.abort(); return; }
    }
    streamedDownload.value = destination === 'download';
    session.diagnostics.record(`storage ${destination}`);
    session.transfer.accept(writable);
  } catch (err) {
    if (writable) await writable.abort().catch(() => {});
    if (active === session && asError(err).name !== 'AbortError') error.value = asError(err, 'Could not open the destination file.').message;
  } finally { if (active === session) choosing.value = false; }
}
async function copy() {
  const session = active;
  try {
    await navigator.clipboard.writeText(outputCode.value);
    if (active !== session) return;
    copied.value = true; clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copied.value = false; }, 1500);
  } catch { if (active === session) error.value = 'Clipboard unavailable. Select and copy the code manually.'; }
}
function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const index = Math.min(5, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** index).toFixed(1)} ${['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'][index]}`;
}
function selectCode(event: FocusEvent) {
  if (event.target instanceof HTMLTextAreaElement) event.target.select();
}
onBeforeUnmount(() => { dispose(); revokeDownload(); clearTimeout(copyTimer); });
</script>

<template>
  <div class="panel">
    <template v-if="sending">
      <label class="step" for="file-input">Choose one file</label>
      <div class="dropzone" :class="{ dragover }" @dragover.prevent="dragover = true" @dragleave="dragover = false" @drop.prevent="dragover = false; pickFiles($event)">
        <p>Drop a file here or choose one below. Choosing a new file cancels the current connection.</p>
        <input id="file-input" type="file" @change="pickFiles" />
      </div>
      <p v-if="file" class="file-chip"><span>{{ file.name }}</span><span>{{ formatBytes(file.size) }}</span></p>
    </template>
    <NetworkSettings v-model="settings" :disabled="busy" :managed-credentials="managedCredentials" />
    <p class="status">Connection codes are not encrypted: they can reveal your IP address and connection details to anyone who sees them. Exchange them privately with your intended peer.</p>
    <template v-if="!sending">
      <label class="step" for="offer-input">Paste the sender’s connection code</label>
      <textarea id="offer-input" v-model="inputCode" :maxlength="MAX_SIGNAL_LENGTH" :disabled="busy" />
    </template>
    <button class="primary" :disabled="busy || (sending ? !file : !inputCode.trim())" @click="createCode">{{ sending ? 'Create code' : 'Accept & create answer' }}</button>
    <template v-if="outputCode">
      <label class="step" for="output-code">{{ sending ? 'Send this code to the receiver' : 'Send this answer to the sender' }}</label>
      <textarea id="output-code" :value="outputCode" readonly @focus="selectCode" />
      <button @click="copy">{{ copied ? 'Copied!' : 'Copy code' }}</button>
    </template>
    <template v-if="sending && outputCode">
      <label class="step" for="answer-input">Paste the receiver’s answer</label>
      <textarea id="answer-input" v-model="inputCode" :maxlength="MAX_SIGNAL_LENGTH" :disabled="step !== 'offer-ready'" />
      <button class="primary" :disabled="step !== 'offer-ready' || !inputCode.trim()" @click="useAnswer">Connect</button>
    </template>
    <div v-if="fps" class="fingerprint">
      <h2 class="step">Verify both full SHA-256 fingerprints</h2>
      <div class="fp-row"><span>Your fingerprint</span><code>{{ fps.local }}</code></div>
      <div class="fp-row"><span>Their fingerprint</span><code>{{ fps.remote }}</code></div>
      <p class="status">Compare every byte over an authenticated channel an attacker cannot alter (for example, an in-person comparison). Your fingerprint must match their “Their fingerprint”, and vice versa. If either differs, cancel. Both people must confirm before the filename or contents are sent.</p>
      <button class="primary" :disabled="verified || step === 'done'" @click="verify">{{ verified ? 'Fingerprints confirmed' : 'Both fingerprints match — confirm' }}</button>
    </div>
    <div v-if="incoming && step === 'choose-storage'" class="incoming">
      <p>{{ incoming.name }} — {{ formatBytes(incoming.size) }}</p>
      <p class="status">Only accept files you expect. Encryption does not make their contents safe to open.</p>
      <button v-if="canStreamDownload" class="primary" :disabled="choosing" @click="acceptFile('download')">Receive as download ({{ formatBytes(incoming.size) }})</button>
      <p v-if="canStreamDownload" class="status">Allow the browser download and keep this page open until the transfer finishes. Check Downloads for the final save result.</p>
      <button v-if="canSaveToDisk" class="primary" :disabled="choosing" @click="acceptFile('disk')">Choose destination & receive to disk</button>
      <button :disabled="choosing || incoming.size > MEMORY_LIMIT" @click="acceptFile('memory')">Receive in memory (up to 64 MiB)</button>
      <p v-if="incoming.size > MEMORY_LIMIT && !canSaveToDisk && !canStreamDownload" class="error">This browser cannot save directly to disk. Use a browser with file-system saving support or send a smaller file.</p>
    </div>
    <div v-if="progress > 0 || step === 'done'" class="progress" role="progressbar" :aria-valuenow="progress" aria-valuemin="0" aria-valuemax="100" aria-label="Transfer progress"><div :style="{ width: progress + '%' }"></div></div>
    <p class="status" role="status">{{ status }}</p>
    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <details v-if="diagnosticLines.length">
      <summary>Connection diagnostics</summary>
      <p class="status">Candidate types and check counters only; no addresses, connection codes, credentials or filenames. Missing counters appear as ?. These details remain available after failure.</p>
      <label class="step" for="connection-diagnostics">Diagnostic log (select and copy)</label>
      <textarea id="connection-diagnostics" :value="diagnosticLines.join('\n')" readonly rows="12" @focus="selectCode" />
    </details>
    <div v-if="downloadUrl && incoming" class="file-chip"><span>{{ incoming.name }}</span><a class="download" :href="downloadUrl" :download="incoming.name">Save file</a></div>
    <button v-if="step !== 'idle'" @click="reset()">{{ busy ? 'Cancel connection' : 'Reset' }}</button>
    <p class="status">Switching HellCon’s Send/Receive mode cancels the connection. You can switch to your messenger to copy and paste codes; keep this page open until receipt is confirmed.</p>
  </div>
</template>

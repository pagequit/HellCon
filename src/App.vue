<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue';
import {
  answerOffer,
  createOffer,
  DEFAULT_STUN_SERVERS,
  DEFAULT_TRACKERS,
  receiveViaTracker,
  sendViaTracker,
  settings as coreSettings,
  type Check,
  type Events,
} from './main';

const SETTINGS_KEY = 'hellcon:settings';

// Same object as the core's, so the core sees every change.
const settings = reactive(coreSettings);

// Kept in this browser only. Storage can be blocked or hold something old, then the defaults stay.
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}');
  if (typeof saved.stun === 'boolean') settings.stun = saved.stun;
  if (Array.isArray(saved.stunServers)) settings.stunServers = saved.stunServers;
  if (Array.isArray(saved.trackers)) settings.trackers = saved.trackers;
} catch {}

watch(
  settings,
  () => {
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    } catch {}
  },
  { deep: true },
);

// RTCPeerConnection and WebSocket throw on a URL they don't accept, so only valid lines reach the core.
// For STUN the browser decides, e.g. Firefox rejects stuns: and both a port beyond 65535. A connection
// contacts nobody before an offer, but typing makes one per keystroke, so each line is checked once.
const stunChecks = new Map<string, boolean>();
function isStun(url: string) {
  if (!stunChecks.has(url)) {
    try {
      new RTCPeerConnection({ iceServers: [{ urls: url }] }).close();
      stunChecks.set(url, /^stuns?:/i.test(url));
    } catch {
      stunChecks.set(url, false);
    }
  }
  return stunChecks.get(url)!;
}

// Every # starts a fragment, which WebSocket rejects even when empty.
const isTracker = (url: string) =>
  URL.canParse(url) && ['ws:', 'wss:'].includes(new URL(url).protocol) && !url.includes('#');

// A textarea with one URL per line for the list at settings[key], invalid lines are listed and skipped.
function serverList(key: 'stunServers' | 'trackers', valid: (url: string) => boolean) {
  const text = ref(settings[key].join('\n'));
  const lines = computed(() => text.value.split('\n').map((line) => line.trim()).filter(Boolean));
  const invalid = computed(() => lines.value.filter((line) => !valid(line)));
  // Immediate, a saved list may hold lines this browser rejects.
  watch(lines, (lines) => (settings[key] = lines.filter(valid)), { immediate: true });
  // Unwraps both refs, so the template can bind them as plain properties.
  return reactive({ text, invalid });
}

const stunServers = serverList('stunServers', isStun);
const trackers = serverList('trackers', isTracker);

function onResetServers() {
  stunServers.text = DEFAULT_STUN_SERVERS.join('\n');
  trackers.text = DEFAULT_TRACKERS.join('\n');
}

const file = ref<File>();
const offer = ref('');
const answerInput = ref('');
const sendCode = ref('');

const offerInput = ref('');
const answer = ref('');
const receiveCode = ref('');

const check = ref<Check>();
const confirmed = ref(false);
const log = ref<string[]>([]);

const events: Events = {
  log: (message) => log.value.push(`${new Date().toISOString().slice(11, 23)} ${message}`),
  check: (result) => {
    check.value = result;
    confirmed.value = false;
  },
};

function onConfirm() {
  confirmed.value = true;
  check.value?.confirm();
}

let acceptAnswer: ((answer: string) => Promise<void>) | undefined;

function onPick(event: Event) {
  file.value = (event.target as HTMLInputElement).files?.[0];
}

const dragging = ref(false);

function onDrop(event: DragEvent) {
  dragging.value = false;
  file.value = event.dataTransfer?.files[0] ?? file.value;
}

function formatSize(bytes: number) {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toFixed(unit ? 1 : 0)} ${units[unit]}`;
}

async function onCreateOffer() {
  const result = await createOffer(file.value!, events);
  offer.value = result.offer;
  acceptAnswer = result.accept;
}

function onAcceptAnswer() {
  acceptAnswer?.(answerInput.value);
}

async function onCreateAnswer() {
  answer.value = await answerOffer(offerInput.value, events);
}

async function onShare() {
  sendCode.value = await sendViaTracker(file.value!, events);
}

function onReceive() {
  receiveViaTracker(receiveCode.value, events);
}
</script>

<template>
  <header>
    <img src="/HellNet_alt.png" alt="" width="40" height="40" />
    <h1>HellCon</h1>
    <label>
      <input id="stun" v-model="settings.stun" type="checkbox" role="switch" />
      Use STUN
    </label>
  </header>

  <main>
    <aside v-if="check" role="alert">
      <p>
        Security check: the other side must show the same two codes, swapped. Both sides confirm, nothing is
        transferred before.
      </p>
      <dl>
        <dt>You</dt>
        <dd><output id="check-local">{{ check.local }}</output></dd>
        <dt>Peer</dt>
        <dd><output id="check-remote">{{ check.remote }}</output></dd>
      </dl>
      <div v-if="!confirmed">
        <button id="confirm" @click="onConfirm">Codes match</button>
        <button id="reject" @click="check.reject()">Codes don't match</button>
      </div>
    </aside>

    <article>
      <h2>Send</h2>
      <label
        :data-dragging="dragging || undefined"
        @dragover.prevent="dragging = true"
        @dragleave="dragging = false"
        @drop.prevent="onDrop"
      >
        <input type="file" @change="onPick" />
        <template v-if="file">
          <strong>{{ file.name }}</strong>
          {{ formatSize(file.size) }}
        </template>
        <template v-else>Drop a file or click to choose</template>
      </label>

      <section>
        <h3>Manual</h3>
        <button id="create-offer" :disabled="!file" @click="onCreateOffer">Create offer</button>
        <template v-if="offer">
          <label for="offer">Offer, send this to the receiver:</label>
          <textarea id="offer" readonly :value="offer"></textarea>
          <label for="answer-input">Answer from the receiver:</label>
          <textarea id="answer-input" v-model="answerInput"></textarea>
          <button id="accept-answer" @click="onAcceptAnswer">Connect</button>
        </template>
      </section>

      <section>
        <h3>Tracker</h3>
        <button id="share" :disabled="!file || !settings.trackers.length" @click="onShare">Share via tracker</button>
        <p v-if="sendCode">Code: <output id="send-code">{{ sendCode }}</output></p>
      </section>
    </article>

    <article>
      <h2>Receive</h2>

      <section>
        <h3>Manual</h3>
        <textarea id="offer-input" v-model="offerInput" placeholder="Paste the offer"></textarea>
        <button id="create-answer" @click="onCreateAnswer">Create answer</button>
        <template v-if="answer">
          <label for="answer">Answer, send this back to the sender:</label>
          <textarea id="answer" readonly :value="answer"></textarea>
        </template>
      </section>

      <section>
        <h3>Tracker</h3>
        <div role="group">
          <input id="receive-code" v-model="receiveCode" placeholder="Code" />
          <button id="receive" :disabled="!settings.trackers.length" @click="onReceive">Receive</button>
        </div>
      </section>
    </article>

    <details id="servers">
      <summary>Servers</summary>
      <div>
        <section>
          <h3>STUN</h3>
          <label for="stun-servers">Tell each side its public address, one URL per line:</label>
          <textarea id="stun-servers" v-model="stunServers.text" :aria-invalid="!!stunServers.invalid.length"></textarea>
          <p v-if="stunServers.invalid.length">Skipped, not a STUN URL this browser accepts: {{ stunServers.invalid.join(', ') }}</p>
        </section>
        <section>
          <h3>Trackers</h3>
          <label for="trackers">WebTorrent trackers for the code exchange, one URL per line:</label>
          <textarea id="trackers" v-model="trackers.text" :aria-invalid="!!trackers.invalid.length"></textarea>
          <p v-if="trackers.invalid.length">Skipped, not a ws: or wss: URL without #: {{ trackers.invalid.join(', ') }}</p>
        </section>
        <button id="reset-servers" @click="onResetServers">Reset to defaults</button>
      </div>
    </details>

    <details>
      <summary>Log</summary>
      <pre id="log">{{ log.join('\n') }}</pre>
    </details>
  </main>
</template>

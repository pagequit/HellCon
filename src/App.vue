<script setup lang="ts">
import { reactive, ref } from 'vue';
import {
  answerOffer,
  createOffer,
  receiveViaTracker,
  sendViaTracker,
  settings as coreSettings,
  type Check,
  type Events,
} from './main';

// Same object as the core's, so the core sees every change.
const settings = reactive(coreSettings);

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
        <button id="share" :disabled="!file" @click="onShare">Share via tracker</button>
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
          <button id="receive" @click="onReceive">Receive</button>
        </div>
      </section>
    </article>

    <details>
      <summary>Log</summary>
      <pre id="log">{{ log.join('\n') }}</pre>
    </details>
  </main>
</template>

<script setup lang="ts">
import { ref } from 'vue';
import TransferPanel from './components/TransferPanel.vue';

const mode = ref<'send' | 'receive'>('send');
const sessionActive = ref(false);
const connected = ref(false);
const direction = ref<'send' | 'receive'>('send');
const panel = ref<InstanceType<typeof TransferPanel> | null>(null);
function navigate(next: 'send' | 'receive') {
  if (connected.value) { direction.value = next; panel.value?.focusDirection(next); }
  else if (!sessionActive.value) mode.value = next;
}
const isLocal = location.protocol === 'file:';
const canDownloadApp = import.meta.env.PROD && !isLocal;
</script>

<template>
  <a class="skip-link" href="#main-content">Skip to main content</a>
  <main id="main-content" tabindex="-1">
    <h1>HellCon</h1>
    <p class="subtitle">
      Browser-to-browser file sharing. No account or file-hosting backend.
      Direct WebRTC connections, with an optional relay you explicitly enable.
    </p>
    <a v-if="canDownloadApp" class="app-download" href="./hellcon-local.html" download="HellCon.html">Download app for local use</a>

    <p v-if="canDownloadApp || isLocal" class="status">For large files in the downloaded local version, use desktop Chrome on the receiving machine and choose “Choose destination &amp; receive to disk”.</p>

    <div class="tabs" role="group" :aria-label="connected ? 'Transfer sections' : 'Connection setup'">
      <button :disabled="sessionActive && !connected" :class="{ active: (connected ? direction : mode) === 'send' }" :aria-pressed="(connected ? direction : mode) === 'send'" @click="navigate('send')">Send</button>
      <button :disabled="sessionActive && !connected" :class="{ active: (connected ? direction : mode) === 'receive' }" :aria-pressed="(connected ? direction : mode) === 'receive'" @click="navigate('receive')">Receive</button>
    </div>

    <p v-if="connected" class="status">Connected — either person can send files. Send and Receive jump to those sections without interrupting transfers.</p>
    <p v-else-if="sessionActive" class="status">Finish connecting and verifying first. Then either person can send and receive.</p>
    <TransferPanel ref="panel" :key="mode" :sending="mode === 'send'" @session-change="sessionActive = $event" @connected-change="connected = $event; direction = mode" />
  </main>

  <footer>
    <p>
      Files travel over encrypted WebRTC data channels (SCTP over DTLS).
      Compare both full fingerprints on first pairing, or authenticate an expected remembered device. This requires trusted
      browsers, a trusted copy of this app, and an authenticated comparison
      channel. The website host supplies JavaScript that can read your selected
      file; HTTPS protects delivery but cannot protect you from a malicious host.
      A TURN relay is used only after opt-in and carries encrypted traffic.
    </p>
  </footer>
</template>

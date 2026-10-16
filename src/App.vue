<script setup lang="ts">
import { ref } from 'vue';
import TransferPanel from './components/TransferPanel.vue';

const mode = ref<'send' | 'receive'>('send');
const sessionActive = ref(false);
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

    <div class="tabs" role="group" aria-label="Transfer mode">
      <button :disabled="sessionActive" :class="{ active: mode === 'send' }" :aria-pressed="mode === 'send'" @click="mode = 'send'">Send</button>
      <button :disabled="sessionActive" :class="{ active: mode === 'receive' }" :aria-pressed="mode === 'receive'" @click="mode = 'receive'">Receive</button>
    </div>

    <TransferPanel :key="mode" :sending="mode === 'send'" @session-change="sessionActive = $event" />
  </main>

  <footer>
    <p>
      Files travel over encrypted WebRTC data channels (SCTP over DTLS).
      Verify both full fingerprints before sharing. This requires trusted
      browsers, a trusted copy of this app, and an authenticated comparison
      channel. The website host supplies JavaScript that can read your selected
      file; HTTPS protects delivery but cannot protect you from a malicious host.
      A TURN relay is used only after opt-in and carries encrypted traffic.
    </p>
  </footer>
</template>

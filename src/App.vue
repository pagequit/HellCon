<script setup lang="ts">
import { ref } from 'vue';
import SendPanel from './components/SendPanel.vue';
import ReceivePanel from './components/ReceivePanel.vue';

const mode = ref<'send' | 'receive'>('send');
</script>

<template>
  <h1>HellCon</h1>
  <p class="subtitle">
    Browser-to-browser file sharing. No account or file-hosting backend.
    Direct WebRTC connections, with an optional relay you explicitly enable.
  </p>

  <div class="tabs" style="width: 100%; max-width: 680px">
    <button :class="{ active: mode === 'send' }" @click="mode = 'send'">Send</button>
    <button :class="{ active: mode === 'receive' }" @click="mode = 'receive'">Receive</button>
  </div>

  <SendPanel v-if="mode === 'send'" />
  <ReceivePanel v-else />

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

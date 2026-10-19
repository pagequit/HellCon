<script setup lang="ts">
import { nextTick, ref, watch } from 'vue';
import TransferPanel from './TransferPanel.vue';
import type { SavedConnection, ConnectionUpdate } from '../lib/connections.ts';
const props = defineProps<{ connection: SavedConnection; loadTrust: (id: string) => Promise<SavedConnection>; invitation?: { code: string } | null }>();
const emit = defineEmits<{
  status: [id: string, state: 'ready' | 'connecting' | 'connected'];
  update: [id: string, change: ConnectionUpdate];
  invitationTaken: [];
}>();
const mode = ref<'send' | 'receive'>('send');
const sessionActive = ref(false), connected = ref(false);
const direction = ref<'send' | 'receive'>('send');
const panel = ref<InstanceType<typeof TransferPanel> | null>(null);
function status() { emit('status', props.connection.id, connected.value ? 'connected' : sessionActive.value ? 'connecting' : 'ready'); }
function navigate(next: 'send' | 'receive') {
  if (connected.value) { direction.value = next; panel.value?.focusDirection(next); }
  else if (!sessionActive.value) mode.value = next;
}
// An accepted invitation switches an idle slot to Receive and fills the code;
// the user still creates the answer.
watch(() => props.invitation, async invitation => {
  if (!invitation) return;
  emit('invitationTaken');
  if (sessionActive.value) return;
  mode.value = 'receive';
  await nextTick();
  panel.value?.importCode(invitation.code);
}, { immediate: true });
</script>

<template>
  <div class="connection-workspace">
    <div class="workspace-intro">
      <h2>{{ connected ? 'Share files' : 'Start a session' }}</h2>
      <p>{{ connected ? 'Your connection is ready.' : 'Exchange connection codes with your peer to start sharing.' }} Each direction sends one file at a time; both people can send on this connection.</p>
    </div>
    <div class="tabs" role="group" :aria-label="connected ? 'Transfer sections' : 'Connection setup'">
      <button :disabled="sessionActive && !connected" :class="{ active: (connected ? direction : mode) === 'send' }" :aria-pressed="(connected ? direction : mode) === 'send'" @click="navigate('send')">Send</button>
      <button :disabled="sessionActive && !connected" :class="{ active: (connected ? direction : mode) === 'receive' }" :aria-pressed="(connected ? direction : mode) === 'receive'" @click="navigate('receive')">Receive</button>
    </div>
    <TransferPanel ref="panel" :key="mode" :sending="mode === 'send'" :connection="connection" :load-trust="() => loadTrust(connection.id)"
      @session-change="sessionActive = $event; status()" @connected-change="connected = $event; direction = mode; status()"
      @update="emit('update', connection.id, $event)" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import AppDialog from './AppDialog.vue';
import { decodeCode, type Signal } from '../lib/codes.ts';
import { deliverAnswer, type Delivery } from '../lib/invitations.ts';
import { hasRelay } from '../lib/webrtc.ts';
import { asError } from '../lib/validation.ts';
import type { SavedConnection } from '../lib/connections.ts';

// A link opened in this tab. Offers are previewed and handed to a chosen slot;
// they never create an answer here, because answering reveals this device's
// addresses to whoever made the link.
const invitation = defineModel<{ code: string } | null>({ required: true });
const props = defineProps<{ connections: SavedConnection[]; states: Record<string, 'ready' | 'connecting' | 'connected'>; current: string; canAdd: boolean }>();
const emit = defineEmits<{ open: [target: string, code: string] }>();
const signal = ref<Signal | null>(null), failure = ref('');
const delivery = ref<Delivery | 'pending' | 'manual'>('pending');
const target = ref(''), copied = ref(false), copyError = ref('');
const open = computed({ get: () => !!invitation.value, set: value => { if (!value) invitation.value = null; } });
const idle = (id: string) => (props.states[id] ?? 'ready') === 'ready';
const paired = computed(() => signal.value?.identity && props.connections.find(item => item.peerKey === signal.value!.identity!.key));
const relay = computed(() => !!signal.value && hasRelay(signal.value.sdp));
const available = computed(() => target.value === 'new' ? props.canAdd : !!target.value && idle(target.value));
const title = computed(() => failure.value ? 'Link could not be opened'
  : !signal.value ? 'Opening link'
  : signal.value.type === 'offer' ? 'Invitation to receive files'
  : { pending: 'Delivering answer', delivered: 'Answer delivered', used: 'Answer already used', manual: 'Paste this answer in the sender’s tab' }[delivery.value]);
let token = 0;
// Prefer the slot paired with the sender's device, then the open slot, then a new one.
function suggest() {
  const match = paired.value;
  if (match && idle(match.id)) return match.id;
  if (idle(props.current)) return props.current;
  return props.canAdd ? 'new' : props.connections.find(item => idle(item.id))?.id ?? '';
}
watch(invitation, async value => {
  const run = ++token;
  signal.value = null; failure.value = ''; delivery.value = 'pending'; copied.value = false; copyError.value = '';
  if (!value) return;
  try {
    // TURN consent is checked again when the slot uses the code.
    const decoded = await decodeCode(value.code, { allowTurn: true });
    if (run !== token) return;
    signal.value = decoded;
    if (decoded.type === 'offer') { target.value = suggest(); return; }
    const result = await deliverAnswer(decoded.ref, value.code);
    if (run === token) delivery.value = result ?? 'manual';
  } catch (err) { if (run === token) failure.value = asError(err).message; }
}, { immediate: true });
function accept() {
  if (!invitation.value || !available.value) return;
  emit('open', target.value, invitation.value.code);
  invitation.value = null;
}
async function copy() {
  try { await navigator.clipboard.writeText(invitation.value?.code ?? ''); copied.value = true; copyError.value = ''; }
  catch { copyError.value = 'Clipboard unavailable. Select and copy the answer manually.'; }
}
function selectCode(event: FocusEvent) {
  if (event.target instanceof HTMLTextAreaElement) event.target.select();
}
</script>

<template>
  <AppDialog v-model="open" :title="title">
    <template v-if="failure">
      <p class="error" role="alert">{{ failure }}</p>
      <p>Ask your peer for a new link or code.</p>
    </template>
    <p v-else-if="!signal">Reading the link…</p>
    <template v-else-if="signal.type === 'offer'">
      <p>Someone invited you to receive files. The invitation only works while the sender’s HellCon page stays open, for up to 5 minutes after they created it.</p>
      <p v-if="!signal.identity">The sender uses a temporary identity. Compare fingerprints after connecting.</p>
      <p v-else-if="paired">The sender’s device matches the paired device of {{ paired.name }}. Its fresh device proof is still checked when connecting.</p>
      <p v-else>The sender’s device is not paired with any of your connections. Compare fingerprints after connecting.</p>
      <p v-if="relay">This invitation uses a TURN relay. Enable TURN in Network settings before accepting it.</p>
      <label class="step" for="invitation-target">Receive on</label>
      <select id="invitation-target" v-model="target" class="stun-select">
        <option v-for="item in connections" :key="item.id" :value="item.id" :disabled="!idle(item.id)">
          {{ item.name }}{{ item.id === paired?.id ? ' · paired device' : '' }}{{ idle(item.id) ? '' : ' · in use' }}
        </option>
        <option value="new" :disabled="!canAdd">New connection</option>
      </select>
      <p v-if="!available" class="error">Choose a connection that is not in use.</p>
      <p>Nothing is sent until you press <strong>Accept &amp; create answer</strong>. The answer contains your IP address.</p>
    </template>
    <template v-else>
      <p v-if="delivery === 'pending'">Looking for the sender’s HellCon tab in this browser…</p>
      <p v-else-if="delivery === 'delivered'">The sender’s HellCon tab received this answer. Switch back to it to finish connecting; you can close this tab.</p>
      <p v-else-if="delivery === 'used'">The sender’s tab already used this answer. Switch back to it, or ask for a new answer if connecting failed.</p>
      <template v-else>
        <p>No HellCon tab in this browser is waiting for this answer. Copy it and paste it into the sender’s tab, for example in your usual browser if the link opened inside a messenger. It only works for up to 5 minutes after the code was created.</p>
        <label class="step" for="invitation-answer">Answer</label>
        <textarea id="invitation-answer" :value="invitation?.code" readonly @focus="selectCode" />
        <p v-if="copyError" class="error" role="alert">{{ copyError }}</p>
      </template>
    </template>
    <template #actions="{ close }">
      <template v-if="signal?.type === 'offer'">
        <button @click="close">Cancel</button>
        <button class="primary" :disabled="!available" @click="accept">Open</button>
      </template>
      <template v-else-if="signal?.type === 'answer' && delivery === 'manual'">
        <button @click="close">Close</button>
        <button class="primary" @click="copy">{{ copied ? 'Copied!' : 'Copy answer' }}</button>
      </template>
      <button v-else @click="close">Close</button>
    </template>
  </AppDialog>
</template>

<script setup lang="ts">
import type { IceOptions, NetworkSettings } from '../lib/webrtc.ts';
import { STUN_PROVIDERS } from '../lib/webrtc.ts';
import type { DiscoverySettings } from '../lib/reconnect.ts';
const settings = defineModel<NetworkSettings>({ required: true });
// Discovery stays editable while connected: reconnect is set up over a live session.
const discovery = defineModel<DiscoverySettings>('discovery', { required: true });
defineProps<{ disabled?: boolean; managedCredentials?: IceOptions | null; defaultTracker: string }>();
const iceEndpoint = import.meta.env.VITE_ICE_ENDPOINT || '';
const host = (url: string) => { try { return new URL(url).host; } catch { return url; } };
</script>

<template>
  <fieldset :disabled="disabled" class="network-settings">
    <legend>Connection settings</legend>
    <label for="stun-provider">STUN provider</label>
    <select id="stun-provider" v-model="settings.stunChoice" class="stun-select">
      <option v-for="provider in STUN_PROVIDERS" :key="provider.id" :value="provider.id">{{ provider.label }}</option>
      <option value="custom">Custom…</option>
    </select>
    <input v-if="settings.stunChoice === 'custom'" v-model="settings.customStun" class="stun-input" aria-label="Custom STUN address" placeholder="stun:your.domain:3478" />
    <p class="status">STUN helps discover a reachable address. Its operator sees your public IP and request timing, but does not carry your file. Direct connections may fail on restrictive networks.</p>
    <label class="checkbox"><input type="checkbox" v-model="settings.allowTurn" /> Allow a TURN relay for this connection (opt-in)</label>
    <template v-if="settings.allowTurn">
      <p class="status">Both people must opt in. Your browser may contact this relay and route encrypted file traffic through it. The operator sees addresses, timing and traffic volume, and may charge for bandwidth. Use credentials you are authorized to use; they remain in this tab.</p>
      <label v-if="iceEndpoint" class="checkbox"><input type="checkbox" v-model="settings.managedTurn" /> Use the configured relay with temporary credentials</label>
      <template v-if="iceEndpoint && settings.managedTurn">
        <p v-if="!managedCredentials" class="status">The relay details will appear here when you create a connection code.</p>
        <input class="stun-input" aria-label="TURN address" :value="Array.isArray(managedCredentials?.turnUrl) ? managedCredentials.turnUrl.join(', ') : managedCredentials?.turnUrl || ''" placeholder="TURN address (filled when creating a code)" readonly />
        <input class="stun-input" aria-label="TURN username" :value="managedCredentials?.username || ''" placeholder="TURN username (filled when creating a code)" readonly />
        <input class="stun-input" type="password" aria-label="TURN password" :value="managedCredentials?.credential || ''" placeholder="TURN password (filled when creating a code)" autocomplete="off" readonly />
      </template>
      <template v-else>
        <input v-model="settings.turnUrl" class="stun-input" aria-label="TURN address" placeholder="turns:relay.example:5349?transport=tcp" autocomplete="off" />
        <input v-model="settings.username" class="stun-input" aria-label="TURN username" placeholder="TURN username" autocomplete="off" />
        <input v-model="settings.credential" class="stun-input" type="password" aria-label="TURN password" placeholder="TURN password" autocomplete="off" />
      </template>
    </template>
  </fieldset>
  <fieldset class="network-settings">
    <legend>Connection discovery</legend>
    <label for="discovery">Find paired devices with</label>
    <select id="discovery" v-model="discovery.choice" class="stun-select">
      <option value="manual">Manual codes only</option>
      <option v-if="defaultTracker" value="default">Default tracker ({{ host(defaultTracker) }})</option>
      <option value="custom">Custom tracker…</option>
    </select>
    <input v-if="discovery.choice === 'custom'" id="tracker-url" v-model="discovery.custom" class="stun-input" aria-label="Custom tracker address" placeholder="wss://tracker.example" autocomplete="off" spellcheck="false" />
    <p class="status">A WebTorrent tracker lets paired devices find each other, so both people press Reconnect instead of exchanging codes. Its operator sees your IP addresses and when your devices meet, not your codes or files. This applies to new reconnect setups; existing ones keep their tracker.</p>
  </fieldset>
</template>

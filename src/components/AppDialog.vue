<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, useId, watch } from 'vue';

const open = defineModel<boolean>({ default: false });
const props = defineProps<{ title: string; busy?: boolean }>();
const dialog = ref<HTMLDialogElement | null>(null);
const titleId = useId(), bodyId = useId();
function close() { if (!props.busy) open.value = false; }
function closed() { if (!dialog.value?.open) open.value = false; }
// showModal() makes the page inert but lets Tab leave for the browser UI; wrap instead.
function trap(event: KeyboardEvent) {
  const items = [...dialog.value?.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])') ?? []]
    .filter(item => !item.matches(':disabled') && item.offsetParent !== null);
  const first = items[0], last = items.at(-1);
  if (!first || !last) { event.preventDefault(); return; }
  const active = document.activeElement;
  if (event.shiftKey && (active === first || !dialog.value?.contains(active))) { event.preventDefault(); last.focus(); }
  else if (!event.shiftKey && (active === last || !dialog.value?.contains(active))) { event.preventDefault(); first.focus(); }
}
function sync() {
  if (open.value && !dialog.value?.open) dialog.value?.showModal();
  else if (!open.value && dialog.value?.open) dialog.value.close();
}
watch(open, sync, { flush: 'post' });
onMounted(sync);
onBeforeUnmount(() => dialog.value?.close());
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="app-dialog" :aria-labelledby="titleId" :aria-describedby="bodyId" :aria-busy="busy || undefined"
      @cancel.prevent="close" @close="closed" @keydown.tab="trap">
      <header class="dialog-header">
        <h2 :id="titleId">{{ title }}</h2>
        <button class="dialog-close" type="button" aria-label="Close dialog" :disabled="busy" @click="close"><span aria-hidden="true">×</span></button>
      </header>
      <div :id="bodyId" class="dialog-body"><slot :close="close" /></div>
      <div v-if="$slots.actions" class="dialog-actions"><slot name="actions" :close="close" /></div>
    </dialog>
  </Teleport>
</template>

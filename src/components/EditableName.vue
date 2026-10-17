<script setup lang="ts">
import { ref, watch } from 'vue';
const props = defineProps<{ name: string; disabled?: boolean }>();
const emit = defineEmits<{ rename: [name: string] }>();
const draft = ref(props.name), editing = ref(false);
watch(() => props.name, value => { if (!editing.value) draft.value = value; });
function save() {
  editing.value = false;
  const name = draft.value.trim();
  draft.value = name || props.name;
  if (name && name !== props.name) emit('rename', name);
}
function finish(event: KeyboardEvent) { (event.target as HTMLInputElement).blur(); }
</script>

<template>
  <div class="editable-name">
    <label class="sr-only" for="connection-name">Connection name</label>
    <input id="connection-name" v-model="draft" :size="Math.max(5, Math.min(draft.length + 2, 24))" :disabled="disabled" maxlength="80" autocomplete="off" spellcheck="false"
      aria-describedby="connection-name-hint" @focus="editing = true" @blur="save" @keydown.enter.prevent="finish" />
    <span class="name-edit-icon" aria-hidden="true">✎</span>
    <span id="connection-name-hint" class="sr-only">Edit the name. Changes save when you leave this field.</span>
  </div>
</template>

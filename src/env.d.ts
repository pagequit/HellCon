declare module '*.vue' {
  import type { DefineComponent } from 'vue';

  const component: DefineComponent;
  export default component;
}

interface ImportMetaEnv {
  readonly VITE_ICE_ENDPOINT?: string;
  readonly VITE_STUN_URL?: string;
  readonly VITE_TRACKER_URL?: string;
}

interface Window {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<{ createWritable(): Promise<import('./lib/transfer.ts').FileDestination> }>;
}

interface ImportMetaEnv {
  readonly VITE_ICE_ENDPOINT?: string;
  readonly VITE_STUN_URL?: string;
}

interface Window {
  showSaveFilePicker?: (options?: { suggestedName?: string }) => Promise<{ createWritable(): Promise<import('./lib/transfer.ts').FileDestination> }>;
}

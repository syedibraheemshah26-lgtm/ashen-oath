/// <reference types="vite/client" />

/** Injected by Vite from package.json "version" (see vite.config.ts). */
declare const __APP_VERSION__: string;

interface AshenUpdaterBridge {
  getState(): Promise<Record<string, unknown>>;
  check(): Promise<Record<string, unknown>>;
  install(relaunch: boolean): Promise<{ ok: boolean; error?: string }>;
  openRelease(): Promise<boolean>;
  onState(cb: (state: Record<string, unknown>) => void): () => void;
}

interface Window {
  AshenOathUpdater?: AshenUpdaterBridge;
}

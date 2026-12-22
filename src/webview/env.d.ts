/// <reference types="vite/client" />

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

// Defined only inside a VS Code webview; the desktop host exposes window.damoclesBridge instead.
declare const acquireVsCodeApi: (() => VsCodeApi) | undefined;

// CSSOM View's container member, which TypeScript's DOM types lack; Chromium reads it from 140, and an older engine ignores it.
interface ScrollIntoViewOptions {
  container?: 'all' | 'nearest';
}

interface Window {
  damoclesBridge?: import('@shared/damocles-bridge').DamoclesBridge;
}

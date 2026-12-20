import type { DamoclesViewerApi } from '../../shared/file-viewer-api';

declare global {
  interface Window {
    readonly damoclesViewer: DamoclesViewerApi;
  }
}

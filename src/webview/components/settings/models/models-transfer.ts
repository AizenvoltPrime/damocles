import { onMounted, onUnmounted, ref, watch, type Ref } from 'vue';
import type { LocalizedText } from '@shared/localized-text';
import type { UserModelsExportLeftOut, UserModelsImportPreview } from '@shared/user-models';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { newRequestId } from './endpoint-presets';
import { useAttachmentGeneration } from '../attachment-generation';

/** The last import or export outcome the Models & accounts pages show. */
export type TransferNotice =
  | { kind: 'exported'; count: number; leftOut: UserModelsExportLeftOut[] }
  | { kind: 'exportFailed'; message: LocalizedText }
  | { kind: 'invalid'; fileName: string; reason: LocalizedText }
  | { kind: 'imported'; count: number };

export interface ModelsTransfer {
  /** The request core is answering; core opens the platform's file dialog for it. */
  readonly busy: Ref<'export' | 'import' | null>;
  readonly notice: Ref<TransferNotice | null>;
  /** The file core read and holds under its token, until the user imports from it or cancels. */
  readonly preview: Ref<UserModelsImportPreview | null>;
  exportFile(): void;
  pickImportFile(): void;
  imported(count: number): void;
  cancelImport(): void;
}

/** Export and the first step of import: core asks for the file, reads it, and answers with a preview or a refusal. */
export function useModelsTransfer(): ModelsTransfer {
  const { postMessage, onMessage } = usePlatformBridge();
  const busy = ref<'export' | 'import' | null>(null);
  const notice = ref<TransferNotice | null>(null);
  const preview = ref<UserModelsImportPreview | null>(null);
  let requestId: string | null = null;

  function start(kind: 'export' | 'import'): void {
    if (busy.value !== null) return;
    busy.value = kind;
    notice.value = null;
    requestId = newRequestId(`user-models-${kind}`);
    postMessage(kind === 'export' ? { type: 'exportUserModels', requestId } : { type: 'importUserModelsPreview', requestId });
  }

  // No answer to a request sent under an earlier attachment arrives, so Import and Export are offered again.
  watch(useAttachmentGeneration(), () => {
    busy.value = null;
    requestId = null;
  });

  let stop: (() => void) | null = null;
  onMounted(() => {
    stop = onMessage((message) => {
      if (message.type === 'exportUserModelsResult' && message.requestId === requestId) {
        busy.value = null;
        requestId = null;
        const { outcome } = message;
        if (outcome.kind === 'exported') notice.value = { kind: 'exported', count: outcome.count, leftOut: outcome.leftOut };
        else if (outcome.kind === 'failed') notice.value = { kind: 'exportFailed', message: outcome.message };
      } else if (message.type === 'importUserModelsPreviewResult' && message.requestId === requestId) {
        busy.value = null;
        requestId = null;
        const { outcome } = message;
        if (outcome.kind === 'preview') preview.value = outcome.preview;
        else if (outcome.kind === 'invalid') notice.value = { kind: 'invalid', fileName: outcome.fileName, reason: outcome.reason };
      }
    });
  });
  onUnmounted(() => stop?.());

  return {
    busy,
    notice,
    preview,
    exportFile: () => start('export'),
    pickImportFile: () => start('import'),
    imported(count) {
      preview.value = null;
      notice.value = { kind: 'imported', count };
    },
    cancelImport() {
      preview.value = null;
    },
  };
}

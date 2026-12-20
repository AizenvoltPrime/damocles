import { acceleratorLabel } from '@shared/accelerator';
import { PDF_FIND_ACCELERATOR, PDF_FIT_WIDTH_ACCELERATOR, PDF_ZOOM_IN_ACCELERATOR, PDF_ZOOM_OUT_ACCELERATOR, SAVE_AS_ACCELERATOR } from '@shared/pdf-accelerators';
import type { ShellPlatform } from '../../preload/shell-channels';
import { acceleratorKeyshortcuts } from '../overlay/quick-pick';

const PDF_KEYS = {
  fitWidth: PDF_FIT_WIDTH_ACCELERATOR,
  zoomIn: PDF_ZOOM_IN_ACCELERATOR,
  zoomOut: PDF_ZOOM_OUT_ACCELERATOR,
  find: PDF_FIND_ACCELERATOR,
  saveCopy: SAVE_AS_ACCELERATOR,
} as const;

export type PdfKey = keyof typeof PDF_KEYS;

/** The key as the platform writes it: "Ctrl+F", or "⌘F" on macOS. */
export const pdfKeyLabel = (key: PdfKey, platform: ShellPlatform): string => acceleratorLabel(PDF_KEYS[key], platform);

/** The key in aria-keyshortcuts' form: "Control+F", or "Meta+F" on macOS. */
export const pdfKeyshortcuts = (key: PdfKey, platform: ShellPlatform): string => acceleratorKeyshortcuts(PDF_KEYS[key], platform);

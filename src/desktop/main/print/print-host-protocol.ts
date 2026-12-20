// The channel between main and the print host process: Node IPC with advanced serialization. Main sends the print copy's
// chunks as the view sends them; the host answers with its load and the print dialog's outcome. Each side parses the other's
// messages; main ends a host that sends one outside this contract.
import { MAX_VIEWER_COPY_CHUNK_BYTES } from '../../../shared/file-viewer-api';
import { rendererEnvironment } from '../design/design-renderer-protocol';

/** The command-line switch that starts the app's executable as the print host. */
export const PRINT_HOST_SWITCH = '--damocles-print-host';
/** Its userData folder, a fresh temporary one per process, which main removes when the process ended. */
export const PRINT_HOST_DATA_SWITCH = '--damocles-print-host-data=';
export const PRINT_HOST_DATA_PREFIX = 'damocles-print-host-';
/** The e2e hooks' file the host writes the copy it loaded to, instead of opening the print dialog; unpackaged runs only. */
export const PRINT_TO_ENV = 'DAMOCLES_E2E_PRINT_TO';
/** How long a print host may live once it has the whole copy, its dialog included; main kills it then, and so does the host. */
export const PRINT_HOST_LIFETIME_MS: number = 30 * 60_000;
export const MAX_PRINT_REASON_CHARS = 500;

// printed: the dialog's Print sent the job; cancelled: the user closed the dialog; no-printer: the system has no printer to
// offer (Linux without a CUPS scheduler); failed: anything else, its reason logged
export const PRINT_OUTCOMES = ['printed', 'cancelled', 'no-printer', 'failed'] as const;
export type PrintOutcome = (typeof PRINT_OUTCOMES)[number];

/** Main to host. focus: bring the open print dialog forward. */
export type MainToPrintHost =
  | { readonly t: 'chunk'; readonly bytes: Uint8Array }
  | { readonly t: 'end' }
  | { readonly t: 'focus' };

/** Host to main. loaded: the copy is in Chromium's PDF viewer, and the dialog opens next (or, for e2e, the copy was written). */
export type PrintHostToMain =
  | { readonly t: 'loaded' }
  | { readonly t: 'ended'; readonly outcome: PrintOutcome; readonly reason: string };

/** A host message, or undefined when it is outside the contract. */
export function parsePrintHostMessage(raw: unknown): PrintHostToMain | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const message = raw as Record<string, unknown>;
  if (message['t'] === 'loaded') return { t: 'loaded' };
  if (message['t'] !== 'ended') return undefined;
  const { outcome, reason } = message;
  if (typeof outcome !== 'string' || !(PRINT_OUTCOMES as readonly string[]).includes(outcome)) return undefined;
  return typeof reason === 'string' && reason.length <= MAX_PRINT_REASON_CHARS ? { t: 'ended', outcome: outcome as PrintOutcome, reason } : undefined;
}

/** A main message, or undefined when it is outside the contract. */
export function parseMainToPrintHost(raw: unknown): MainToPrintHost | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const message = raw as Record<string, unknown>;
  if (message['t'] === 'end' || message['t'] === 'focus') return { t: message['t'] };
  const bytes = message['bytes'];
  return message['t'] === 'chunk' && bytes instanceof Uint8Array && bytes.byteLength > 0 && bytes.byteLength <= MAX_VIEWER_COPY_CHUNK_BYTES ? { t: 'chunk', bytes } : undefined;
}

// Beyond the design renderer's allowlist, what the print dialog reads on Linux and macOS: the CUPS server it lists printers
// from, and GTK's theme, scale, input method and data folders; none holds a secret.
const PRINT_DIALOG_ENV: readonly string[] = ['CUPS_SERVER', 'XDG_CURRENT_DESKTOP', 'XDG_DATA_DIRS', 'XDG_DATA_HOME', 'XDG_CONFIG_DIRS', 'XDG_CONFIG_HOME', 'GTK_THEME', 'GDK_SCALE', 'GDK_DPI_SCALE', 'GTK_IM_MODULE', 'XMODIFIERS'];

/** Main's environment cut to the print host's allowlist. */
export function printHostEnvironment(env: Readonly<Record<string, string | undefined>>, platform: NodeJS.Platform): Record<string, string> {
  const out = rendererEnvironment(env, platform);
  if (platform === 'win32') return out;
  for (const name of PRINT_DIALOG_ENV) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** webContents.print's answer as an outcome; Chromium's reasons are English text, which only the log keeps. */
export function printOutcome(success: boolean, failureReason: string): PrintOutcome {
  if (success) return 'printed';
  if (/cancel/i.test(failureReason)) return 'cancelled';
  return /enumerate printers|no printers/i.test(failureReason) ? 'no-printer' : 'failed';
}

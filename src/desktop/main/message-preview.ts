import { cutLabel } from '../../shared/visible-text';
import { MAX_MESSAGE_PREVIEW_LINES, MAX_OVERLAY_LABEL_LENGTH } from '../preload/overlay-channels';

type Translate = (message: string, ...args: string[]) => string;

// characters of a list that shows as many lines as fit, under the overlay's MAX_OVERLAY_TEXT_LENGTH with its last line
const MESSAGE_LIST_BUDGET = 1800;

const andMore = (count: number, t: Translate): string[] => (count > 0 ? [t('and {0} more', String(count))] : []);

/** How many of total lines a message dialog's preview shows; past what it holds, its last line says how many more there are. */
export const previewCount = (total: number): number => (total <= MAX_MESSAGE_PREVIEW_LINES ? total : MAX_MESSAGE_PREVIEW_LINES - 1);

/** A dialog's preview: every line when they fit, else the first ones then "and {0} more"; each line cut to the dialog's bound. */
export function previewLines(lines: readonly string[], t: Translate): string[] {
  const shown = lines.slice(0, previewCount(lines.length));
  return [...shown.map((line) => cutLabel(line, MAX_OVERLAY_LABEL_LENGTH)), ...andMore(lines.length - shown.length, t)];
}

/** As many whole lines as MESSAGE_LIST_BUDGET holds, a first one past it cut, then "and {0} more". */
export function fittingLines(lines: readonly string[], t: Translate): string[] {
  const shown: string[] = [];
  let size = 0;
  for (const line of lines) {
    const kept = shown.length === 0 ? cutLabel(line, MESSAGE_LIST_BUDGET - 1) : line;
    size += kept.length + 1;
    if (size > MESSAGE_LIST_BUDGET) break;
    shown.push(kept);
  }
  return [...shown, ...andMore(lines.length - shown.length, t)];
}

// A fixed stage's stdout (Make private, Make private and start fresh, Remove Damocles server): `@@DAMOCLES {json}` status lines among
// anything a login script prints.
import { StringDecoder } from 'node:string_decoder';

export const STAGE_MARKER = '@@DAMOCLES ';
export const MAX_LOG_LINE_CHARS = 2000;
// a status line past this is cut; it holds a worktree's four paths, and a test keeps the repair stages' MAX_STATUS_CHARS below it
export const MAX_STATUS_LINE_CHARS = 16_384;
// status lines kept of one stage; a test keeps what each repair may say below it
export const MAX_STAGE_LINES = 1000;

export interface FixedStageResult {
  readonly code: number | null;
  readonly lines: readonly string[];
}

export interface StageLinesOptions {
  readonly log: (line: string) => void;
  // each status line as it arrives, before the stage ends
  readonly onLine?: ((line: string) => void) | undefined;
  // each line that is no status line
  readonly onOther?: ((line: string) => void) | undefined;
  // a status line of the program carrying the stage, which is none of the stage's
  readonly own?: (status: string) => boolean;
}

/**
 * A stage's stdout as it arrives: each status line without its marker kept, and any other line, which a login script may print,
 * logged. A line past MAX_STATUS_LINE_CHARS keeps its head, where the marker is.
 */
export function stageLineReader({ log, onLine, onOther, own }: StageLinesOptions): { readonly lines: readonly string[]; push(chunk: Buffer): void } {
  const decoder = new StringDecoder('utf8');
  const lines: string[] = [];
  let pending = '';
  let overlong = false;
  const take = (line: string): void => {
    const at = line.indexOf(STAGE_MARKER);
    // the stages' json_str writes a control character of a path or a name as DEL, which remove-server.ts refuses
    const status = at < 0 ? undefined : line.slice(at + STAGE_MARKER.length).replace(/\r$/, '').slice(0, MAX_STATUS_LINE_CHARS).replaceAll('\x7f', '\uFFFD');
    if (status !== undefined && own?.(status)) return;
    if (status !== undefined && lines.length < MAX_STAGE_LINES) {
      lines.push(status);
      onLine?.(status);
      return;
    }
    if (line.trim() === '') return;
    log(`stage output: ${line.slice(0, MAX_LOG_LINE_CHARS)}`);
    if (status === undefined) onOther?.(line);
  };
  return {
    lines,
    push: (chunk) => {
      let text = decoder.write(chunk);
      if (overlong) {
        const end = text.indexOf('\n');
        if (end < 0) return;
        overlong = false;
        text = text.slice(end);
      }
      pending += text;
      const complete = pending.split('\n');
      pending = complete.pop() ?? '';
      complete.forEach(take);
      if (pending.length > MAX_STATUS_LINE_CHARS) {
        pending = pending.slice(0, MAX_STATUS_LINE_CHARS);
        overlong = true;
      }
    },
  };
}

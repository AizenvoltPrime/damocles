import type { LocalizedArg, LocalizedText } from './localized-text';

// C0 controls but tab (whitespace, as in a commit message), C1 controls, the bidi marks, embeddings, overrides and isolates, the zero-width and invisible operator characters, the
// Mongolian vowel separator, the interlinear annotation marks, variation selectors, the tag characters (which carry ASCII
// unseen) and the line and paragraph separators, which can make a file or ref name read as another or hide text.
// eslint-disable-next-line no-control-regex, no-misleading-character-class
const HIDDEN_CHARACTERS = /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufe00-\ufe0f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}\u{e0100}-\u{e01ef}]/gu;
// eslint-disable-next-line no-misleading-character-class
const HIDDEN_CHARACTER = new RegExp(HIDDEN_CHARACTERS.source, 'u');

const escaped = (char: string): string => `\\u{${char.codePointAt(0)!.toString(16).toUpperCase()}}`;

// One U+FE0E or U+FE0F right after a visible non-ASCII character stays (its emoji or text presentation, as in a gitmoji
// subject; VS Code's unicode highlighter allows it too); every other selector, a run of them included, is escaped.
function shownAs(char: string, offset: number, text: string): string {
  if (char !== '\uFE0E' && char !== '\uFE0F') return escaped(char);
  const before = [...text.slice(Math.max(0, offset - 2), offset)].at(-1);
  return before !== undefined && before.codePointAt(0)! > 0x7f && !HIDDEN_CHARACTER.test(before) ? char : escaped(char);
}

/** Repository text (a path, a branch, a subject) as Damocles shows it: each control or bidi character but tab as its visible `\u{…}` escape. */
export const visibleText = (text: string): string => text.replace(HIDDEN_CHARACTERS, shownAs);

// one piece of shown text: an escape visibleText wrote, or one code point
const SHOWN_PIECE = /\\u\{[0-9A-F]{1,6}\}|[\s\S]/gu;

/** The start of shown text within max UTF-16 units, cut between pieces, so never inside an escape or a surrogate pair. */
export function headOfShown(shown: string, max: number): string {
  if (shown.length <= max) return shown;
  let end = 0;
  for (const piece of shown.matchAll(SHOWN_PIECE)) {
    if (end + piece[0].length > max) break;
    end += piece[0].length;
  }
  return shown.slice(0, end);
}

/** The end of shown text within max UTF-16 units, cut between pieces as headOfShown cuts. */
export function tailOfShown(shown: string, max: number): string {
  if (shown.length <= max) return shown;
  const from = shown.length - max;
  for (const piece of shown.matchAll(SHOWN_PIECE)) if (piece.index >= from) return shown.slice(piece.index);
  return '';
}

/** A label within max UTF-16 units, its cut end an ellipsis, cut between pieces as headOfShown cuts. */
export const cutLabel = (shown: string, max: number): string => (shown.length > max ? `${headOfShown(shown, max - 1)}…` : shown);

/** visibleText within max UTF-16 units, cut between pieces, so never inside an escape or a surrogate pair. */
export const boundedVisible = (text: string, max: number): string => headOfShown(visibleText(text), max);

/** Multi-line repository text (a commit's message or diff) the same way, keeping tabs and line breaks; CRLF reads as LF. */
export const visibleLines = (text: string): string =>
  text.replace(/\r\n/g, '\n').replace(HIDDEN_CHARACTERS, (char: string, offset: number, whole: string) => (char === '\n' ? char : shownAs(char, offset, whole)));

/** visibleLines within max UTF-16 units, cut as boundedVisible cuts. */
export const boundedLines = (text: string, max: number): string => headOfShown(visibleLines(text), max);

/** `text` with every string argument, nested ones included, as `visibleLines` shows it; the catalog keys are Damocles' own. */
export function visibleArgs(text: LocalizedText): LocalizedText {
  if (text.args === undefined) return text;
  return { message: text.message, args: text.args.map((arg): LocalizedArg => (typeof arg === 'string' ? visibleLines(arg) : typeof arg === 'object' && 'message' in arg ? visibleArgs(arg) : arg)) };
}

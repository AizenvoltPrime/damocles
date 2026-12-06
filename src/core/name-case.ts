// How this computer's file system compares names, which the write rules and the control-file gate both follow.

/** Whether names compare without case, as win32 and darwin's default volumes compare them. */
export const CASELESS: boolean = process.platform === 'win32' || process.platform === 'darwin';

/**
 * `value` with ASCII letters lower-cased when `caseless`: a case-insensitive volume folds non-ASCII letters too (APFS reads `ſ` as
 * `s`), so a wider fold would let such a spelling match an allowed name while it opens another file.
 */
export function asciiFolded(value: string, caseless: boolean = CASELESS): string {
  return caseless ? value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : value;
}

// A letter's simple case fold: the lower case of its upper case (`ſ` is `s`), each one code point, else the letter as it is.
const foldLetter = (letter: string): string => {
  const upper = letter.toUpperCase();
  const one = [...upper].length === 1 ? upper : letter;
  const lower = one.toLowerCase();
  return [...lower].length === 1 ? lower : one;
};

/**
 * `value` as a key the spellings a volume opens as one name share: where names compare without case, each letter simply case
 * folded, and on darwin composed first, as APFS and HFS+ compare names whatever their normalization. Wider than `asciiFolded`:
 * two keys alike may still name two files, so a key only tells which names may be one file.
 */
export function nameKey(value: string, caseless: boolean = CASELESS): string {
  if (!caseless) return value;
  const composed = process.platform === 'darwin' ? value.normalize('NFC') : value;
  return composed.replace(/[A-Z]/g, (letter) => letter.toLowerCase()).replace(/[^\p{ASCII}]/gu, foldLetter);
}

// A letter with a one-letter upper case folds to it, so Greek's final sigma equals the other sigmas; one outside ASCII never folds
// into it (ı, ſ), as Windows compares names.
function foldLetter(letter: string): string {
  const upper = letter.toUpperCase();
  return [...upper].length !== 1 || (upper < '\u0080' && letter >= '\u0080') ? letter : upper;
}

/** A file name or path as a host of that OS compares it: Windows and macOS ignore case. */
export const foldNameOn = (os: NodeJS.Platform, name: string): string => (os === 'win32' || os === 'darwin' ? Array.from(name, foldLetter).join('') : name);

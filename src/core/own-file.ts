import { nameKey } from './name-case';

/**
 * A path below a work tree, '' for the whole tree, that no checkpoint captures, restores or deletes: it and everything below
 * it, and with `siblings` also each name beside it that starts with its name.
 */
export interface OwnFile {
  readonly path: string;
  readonly siblings: boolean;
}

const parentOf = (key: string): string => key.slice(0, Math.max(0, key.lastIndexOf('/')));

/**
 * Whether a path is or lies below one of `own`, names compared by `nameKey` where `ignoreCase`: wider than its exclude line
 * (`ownFileExcludeLine`), which git folds in ASCII alone, so a spelling the volume opens as an own path is held back too. Each
 * call costs the path's depth, whatever `own` holds.
 */
export function ownFileMatcher(own: readonly OwnFile[], ignoreCase: boolean): (relPath: string) => boolean {
  const fold = (p: string): string => nameKey(p, ignoreCase);
  if (own.some((entry) => entry.path === '')) return () => true;
  const whole = new Set(own.filter((entry) => !entry.siblings).map((entry) => fold(entry.path)));
  // each siblings entry's folder, '' at the tree, with the names its siblings start with
  const siblings = new Map<string, string[]>();
  for (const entry of own.filter((e) => e.siblings)) {
    const key = fold(entry.path);
    const folder = parentOf(key);
    siblings.set(folder, [...(siblings.get(folder) ?? []), key.slice(folder === '' ? 0 : folder.length + 1)]);
  }
  return (relPath) => {
    for (let at = fold(relPath); at !== ''; at = parentOf(at)) {
      if (whole.has(at)) return true;
      const folder = parentOf(at);
      const starts = siblings.get(folder);
      if (starts !== undefined) {
        const name = at.slice(folder === '' ? 0 : folder.length + 1);
        if (starts.some((start) => name.startsWith(start))) return true;
      }
    }
    return false;
  };
}

/** Whether `relPath` is or lies below one of `own` (`ownFileMatcher`, for one path). */
export function isOwnFile(relPath: string, own: readonly OwnFile[], ignoreCase: boolean): boolean {
  return ownFileMatcher(own, ignoreCase)(relPath);
}

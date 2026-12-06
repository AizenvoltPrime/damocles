// Containment checks below a folder of paths.ts, which place a share of this computer (`placedReads`); kept apart from paths.ts,
// which the workers and Playwright-loaded sources import.
import * as path from 'node:path';
import { canonicalPath, spelledPath } from './canonical-path';
import { placedReads } from './mapped-drives';
import { DAMOCLES_PLANS_DIR, hasOtherHardLink } from './paths';

/**
 * Whether `filePath` is a Damocles plan markdown file (a `.md` inside `~/.damocles/plans`). This is the
 * single carve-out used to auto-allow `Edit`/`Write` to the plan file in every permission mode — including
 * plan mode, where all other writes are blocked — so the model can maintain its plan as it designs.
 * Pass the absolute path the tool writes: a relative one resolves against this process's cwd, not the session's.
 */
export function isPlanFilePath(filePath: string): boolean {
  const canonical = canonicalPathBelow(DAMOCLES_PLANS_DIR, filePath);
  return canonical !== undefined && (process.platform === 'win32' ? canonical.toLowerCase() : canonical).endsWith('.md');
}

/**
 * Whether `filePath` names an entry below `dir`. Both the path as written and the path it resolves to through
 * links must sit below `dir`, compared as the file system spells them (8.3 names expanded, stored case, no
 * `\\?\` prefix), and an existing entry must have an `nlink` of 1, so no other hard link shares it. It does not
 * check that the entry is a file: an existing directory passes only where its `nlink` is 1, as on NTFS.
 * Pass an absolute path: a relative one resolves against this process's cwd.
 */
export function isFileBelow(dir: string, filePath: string): boolean {
  return canonicalPathBelow(dir, filePath) !== undefined;
}

/** The canonical path of `filePath` when `isFileBelow(dir, filePath)` holds, else undefined. */
function canonicalPathBelow(dir: string, filePath: string): string | undefined {
  if (!filePath) return undefined;
  const requested = path.resolve(filePath);
  const below = (parent: string, target: string): boolean => {
    const relative = path.relative(parent, target);
    return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  };
  const queries = placedReads().queries;
  const canonical = canonicalPath(requested, queries);
  return below(spelledPath(dir, queries), spelledPath(requested, queries))
    && below(canonicalPath(dir, queries), canonical)
    // A hard link shares its content with a name outside `dir`, which no path comparison sees.
    && !hasOtherHardLink(canonical)
    ? canonical
    : undefined;
}

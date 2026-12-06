// Where a path lies against the designs folder once its links and mapped shares resolve (`placedReads`); kept apart from
// design-paths.ts, which the session meta index worker imports.
import * as path from 'node:path';
import { isDesignScreenFile } from '../../shared/design-paths';
import { canonicalPath, spelledPath } from '../canonical-path';
import { placedReads } from '../mapped-drives';
import { DAMOCLES_DESIGNS_DIR, hasOtherHardLink } from '../paths';
import { ASSETS_DIR, inDesignFolder, isDesignerRelative, relativeWithin } from './design-paths';
import { asciiFolded } from '../name-case';
import { isUnsafeWindowsName } from '../../shared/relative-path';

/**
 * The design and screen `filePath` names, `<designs folder>/<chat id>/<name>/screens/<screen>.html`, against the designs folder
 * as spelled or as it resolves; undefined for any other path. The screen's own reads check it again below its design folder.
 */
export function designScreenOf(filePath: string): { readonly designId: string; readonly relPath: string } | undefined {
  const target = path.resolve(filePath);
  const relative = relativeWithin(DAMOCLES_DESIGNS_DIR, target) ?? relativeWithin(canonicalPath(DAMOCLES_DESIGNS_DIR, placedReads().queries), target);
  const within = relative === undefined ? undefined : inDesignFolder(relative);
  return within && isDesignScreenFile(within.rest) ? { designId: within.designId, relPath: within.rest } : undefined;
}

/** Whether `target` is a designer file (`isDesignerRelative`) of design folder `folder`, by its path as written and by the path it resolves to. */
export function isDesignerFile(folder: string, target: string): boolean {
  const requested = path.resolve(target);
  const queries = placedReads().queries;
  const spelled = relativeWithin(spelledPath(folder, queries), spelledPath(requested, queries));
  const canonical = relativeWithin(canonicalPath(folder, queries), canonicalPath(requested, queries));
  return spelled !== undefined && canonical !== undefined && isDesignerRelative(spelled) && isDesignerRelative(canonical);
}

/**
 * Whether any chat's write tool may write `target` under one writer per design file (D65): each of its path as written and the
 * path it resolves to that lies in the designs folder must be a designer file of a design folder `<chat id>/<name>/`, and a
 * canonical path there must have no other hard link. The designs folder itself, a chat folder's own files, `<chat id>/.state/`
 * and every core-owned file are refused.
 */
export function designsFolderAllowsWrite(target: string): boolean {
  const requested = path.resolve(target);
  const queries = placedReads().queries;
  const spelled = relativeWithin(spelledPath(DAMOCLES_DESIGNS_DIR, queries), spelledPath(requested, queries));
  const canonical = canonicalPath(requested, queries);
  const canonicalRelative = relativeWithin(canonicalPath(DAMOCLES_DESIGNS_DIR, queries), canonical);
  return (spelled === undefined || isDesignFolderDesignerFile(spelled))
    && (canonicalRelative === undefined
      // A hard link shares its content with a core-owned file, which no path comparison sees.
      || (isDesignFolderDesignerFile(canonicalRelative) && !hasOtherHardLink(canonical)));
}

/**
 * Whether core may write `target` as a file of design folder `folder`'s `assets/` (ImportAsset and ExtractTokens, D65): as written
 * and as it resolves, `<chat id>/<name>/assets/<one name>` of that same design folder below the designs folder, with no other hard
 * link.
 */
export function designAssetAllowsWrite(folder: string, target: string): boolean {
  const queries = placedReads().queries;
  const designs = spelledPath(DAMOCLES_DESIGNS_DIR, queries);
  const own = relativeWithin(designs, spelledPath(path.resolve(folder), queries));
  const canonical = canonicalPath(path.resolve(target), queries);
  const placed = [relativeWithin(designs, spelledPath(path.resolve(target), queries)), relativeWithin(canonicalPath(DAMOCLES_DESIGNS_DIR, queries), canonical)];
  const isOwnAsset = (relative: string | undefined): boolean => {
    const segments = relative?.split('/');
    return own !== undefined && segments?.length === 4 && asciiFolded(segments.slice(0, 3).join('/')) === asciiFolded(`${own}/${ASSETS_DIR}`) && !isUnsafeWindowsName(segments[3]!);
  };
  return placed.every(isOwnAsset) && !hasOtherHardLink(canonical);
}

/** Whether a designs-folder-relative path is `<chat id>/<name>/<designer file>`. */
function isDesignFolderDesignerFile(relative: string): boolean {
  const within = inDesignFolder(relative);
  return within !== undefined && isDesignerRelative(within.rest);
}

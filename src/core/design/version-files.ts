import type { LocalizedText } from '../../shared/localized-text';
import { l } from '../l10n';
import { log } from '../logger';
import { DamagedObjectError } from '../page-folders';
import { contentHashOf, designContentFiles, versionFileOf } from './design-files';
import { designFolderOf, designStateDirOf } from './design-paths';
import { versionObjects, type DesignVersionFile, type DesignVersionRecord } from './design-state';

const unavailableBeforeFiles = (): LocalizedText => l('Finished before Damocles kept version files');

export interface VersionFilesBound {
  /** The most bytes the kept files may add up to. */
  readonly bytes: number;
  readonly refusal: () => LocalizedText;
}

/**
 * The files of version `record` that `carries` keeps, by path: from its stored objects, or, for the latest version that predates
 * them, from the folder while it still holds exactly that version's content (docs/invariants.md D119). Why not, otherwise, as
 * soon as they pass `bound` or an object is missing or damaged. Throws between files once `signal` aborts.
 */
export async function versionFiles(designId: string, record: DesignVersionRecord, latest: boolean, imported: boolean, carries: (relPath: string) => boolean, bound: VersionFilesBound, signal?: AbortSignal): Promise<Map<string, Uint8Array> | { readonly unavailable: LocalizedText }> {
  const files = new Map<string, Uint8Array>();
  if (record.files) {
    const kept = Object.entries(record.files).filter(([relPath]) => carries(relPath));
    if (kept.reduce((sum, [, file]) => sum + file.bytes, 0) > bound.bytes) return { unavailable: bound.refusal() };
    const store = versionObjects(designStateDirOf(designId));
    for (const [relPath, file] of kept) {
      signal?.throwIfAborted();
      let bytes: Uint8Array | undefined;
      try {
        bytes = await store.read(file.sha256, file.bytes);
      } catch (err) {
        if (!(err instanceof DamagedObjectError)) throw err;
        log('[VersionFiles] %s of version %d of design %s cannot be read: %s', relPath, record.version, designId, err.message);
        return { unavailable: l('The files of this version are damaged.') };
      }
      if (!bytes) return { unavailable: l('The files of this version are missing.') };
      files.set(relPath, bytes);
    }
    return files;
  }
  // an import carries the files of its exported version only
  if (imported) return { unavailable: l('This version came in a bundle without its files.') };
  if (!latest) return { unavailable: unavailableBeforeFiles() };
  const hashes: Record<string, DesignVersionFile> = {};
  let size = 0;
  for await (const file of designContentFiles(designFolderOf(designId))) {
    signal?.throwIfAborted();
    hashes[file.path] = versionFileOf(file.bytes);
    if (!carries(file.path)) continue;
    size += file.bytes.length;
    if (size > bound.bytes) return { unavailable: bound.refusal() };
    files.set(file.path, file.bytes);
  }
  return contentHashOf(hashes) === record.contentHash ? files : { unavailable: unavailableBeforeFiles() };
}

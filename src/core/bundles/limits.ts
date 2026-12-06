// The bounds a zip is read within (docs/artifacts.md "Limits"); each reader passes its own.
import { MAX_BUNDLE_BYTES } from '../../shared/types/bundles';

export interface ArchiveLimits {
  readonly archiveBytes: number;
  readonly uncompressedBytes: number;
  readonly entries: number;
  readonly ratio: number;
}

// an entry inflating to more than this many times its stored size is refused while it inflates
export const MAX_ENTRY_RATIO = 100;
// An entry name longer than this is refused before it is decoded.
export const MAX_ENTRY_NAME_BYTES = 1024;

/** An artifact bundle's bounds. */
export const BUNDLE_LIMITS: ArchiveLimits = {
  archiveBytes: MAX_BUNDLE_BYTES,
  uncompressedBytes: 256 * 1024 * 1024,
  entries: 4096,
  ratio: MAX_ENTRY_RATIO,
};

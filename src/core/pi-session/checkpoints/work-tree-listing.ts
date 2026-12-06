import { walkHost } from '../../search-walk';
import type { OwnFile } from '../../own-file';

/** A work tree as the walk process lists it for a checkpoint (`listTree`, docs/checkpoints.md "Links in the project"). */
export interface WorkTreeListing {
  // the regular files git would take, relative to the tree, '/'-separated
  readonly files: readonly string[];
  // the links git would take, none entered
  readonly links: readonly string[];
  // the files and folders an ignore rule leaves out, each folder with a '/' after it
  readonly ignored: readonly string[];
  // the folders holding `.git`, each a repository of its own
  readonly repositories: readonly string[];
  // the folders that could not be listed
  readonly unreadable: readonly string[];
  // the entries whose name is not valid text, spelled with U+FFFD, which no path opens
  readonly unnamed: readonly string[];
  // the entries git never takes and never enters: a `.git` that makes no repository, a socket, a FIFO, a device
  readonly others: readonly string[];
}

/**
 * `workTree` listed by the walk process under `excludes` (gitignore lines read below every `.gitignore`), `own` neither listed nor
 * entered, names compared as `ignoreCase` says. Throws when the tree cannot be listed, so no operation runs without it.
 */
export async function listWorkTree(workTree: string, excludes: readonly string[], own: readonly OwnFile[], ignoreCase: boolean): Promise<WorkTreeListing> {
  const listing = { files: [] as string[], links: [] as string[], ignored: [] as string[], repositories: [] as string[], unreadable: [] as string[], unnamed: [] as string[], others: [] as string[] };
  try {
    for await (const batch of walkHost().tree({ root: workTree, excludes, skip: own, ignoreCase })) {
      for (const { path, kind } of batch) {
        if (kind === 'file') listing.files.push(path);
        else if (kind === 'link') listing.links.push(path);
        else if (kind === 'ignored') listing.ignored.push(path);
        else if (kind === 'ignoredFolder') listing.ignored.push(`${path}/`);
        else if (kind === 'repository') listing.repositories.push(path);
        else if (kind === 'unnamed') listing.unnamed.push(path);
        else if (kind === 'other') listing.others.push(path);
        else listing.unreadable.push(path);
      }
    }
  } catch (err) {
    throw new Error(`Damocles could not list the files of ${workTree}, so no checkpoint captures or restores anything: ${err instanceof Error ? err.message : String(err)}`);
  }
  return listing;
}

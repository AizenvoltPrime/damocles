import { ControlIndex, type ControlMatch } from '../core/control-files';
import { rememberedReads, type PathQueries } from '../core/canonical-path';
import { credentialLinkReads } from '../core/link-index';
import { placedReads } from '../core/mapped-drives';
import { resolveToCwd } from '../core/pi-session/tools/search-tools';

/** The class of `target` for a chat in `cwd`, the path resolved as the file tools resolve it (`~`, `@`, `file://`, Git Bash drives, `cwd`). */
export async function classifyControlPath(target: string, cwd: string, queries?: PathQueries): Promise<ControlMatch | undefined> {
  const reads = queries === undefined ? placedReads(credentialLinkReads()) : rememberedReads({ source: queries });
  const index = await ControlIndex.load(cwd, { entries: reads });
  // off the host thread, as the gate reads a file's other names
  return reads.settle((settled) => index.reading(settled).classify(resolveToCwd(target, cwd)));
}

/** The credential entries strictly below `root`, relative to it, as a search rooted there leaves them out. */
export async function credentialPathsBelow(root: string, cwd: string): Promise<string[]> {
  return (await ControlIndex.load(cwd)).below(root, 'credential').map((found) => found.relative);
}

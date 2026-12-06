// The one path every rule guarding a folder on this computer's drives judges a write tool's target by: one writer per design
// file (D65), per artifact file (D102), and worktree isolation (D62). docs/invariants.md "Write targets".
import { hostKey, placementThroughDrives, type DrivePlacement } from '../canonical-path';
import { networkReach } from '../local-links';
import { placedReads } from '../mapped-drives';
import { resolveToCwd } from './tools/search-tools';

/** A write tool's target: as its input names it, and the path on this computer's drives it writes (`writeTargetOf`). */
export interface WriteTarget {
  readonly written: string;
  readonly local: string;
}

/** A target no rule can place, which the gate refuses in every mode with `refusal` (docs/invariants.md "Write targets"). */
export interface UnplacedWrite {
  readonly written: string;
  readonly unplaced: true;
  readonly refusal: string;
}

// A Win32 device namespace path that names no UNC host: `\\?\Volume{...}\`, `\\?\GLOBALROOT\...`, `\\.\HarddiskVolume3\`.
const DEVICE_PATH = /^\\\\[?.]\\(?!unc\\)/i;

/**
 * The target of a write tool's call with normalized `input`, resolved against `cwd` as the tool resolves it; undefined when the
 * call names none or writes on another computer (docs/invariants.md "Write targets").
 */
export async function writeTargetOf(input: Record<string, unknown>, cwd: string, reachesNetwork: boolean, allowedHosts: () => Promise<ReadonlySet<string>>): Promise<WriteTarget | UnplacedWrite | undefined> {
  const written = input['file_path'] ?? input['path'];
  if (typeof written !== 'string' || written === '') return undefined;
  const resolved = resolveToCwd(written, cwd);
  const reads = placedReads();
  const found = await reads.settle((queries) => placementThroughDrives(resolved, queries));
  // a host the chat lives on is this computer for its own files, so the rules judge where the share opens there
  const chatHost = found !== undefined && 'host' in found && [...await allowedHosts()].some((host) => hostKey(host) === hostKey(found.host));
  const placed = chatHost && 'ifThisComputer' in found ? found.ifThisComputer : found;
  if (placed !== undefined && 'unplaced' in placed) return { written, unplaced: true, refusal: unplacedRefusal(written, placed.unplaced) };
  if (placed?.unread !== undefined) return { written, unplaced: true, refusal: unplacedRefusal(written, 'unreadableShare') };
  const local = placed?.drivePath ?? resolved;
  if (local === resolved && !reachesNetwork) return { written, local };
  const reach = await networkReach(local, await allowedHosts());
  if (reach === null) return { written, local };
  const mayBeThisComputer = await reads.settle((queries) => reach.hosts.some((host) => queries.hostIdentity(host) !== 'other'));
  if (!reach.unplaced && !mayBeThisComputer) return undefined;
  return {
    written,
    unplaced: true,
    refusal: local === resolved && DEVICE_PATH.test(local)
      ? `${written} is a device path that names no drive or host the write rules can place, so it is not written. Write it by its drive path.`
      : `${written} leads to a host that may be this computer, or to a device path, where no drive path places it (through a link, a drive letter or a WebDAV server), so the write rules cannot judge it and it is not written. Write it by the drive path it opens.`,
  };
}

function unplacedRefusal(written: string, reason: Extract<DrivePlacement, { unplaced: unknown }>['unplaced']): string {
  switch (reason) {
    case 'ambiguousHost':
      return `${written} names a host that may be this computer or another (a hosts-file name with both addresses, or this computer's name under a domain it does not have), so Windows may write it on either and the write rules cannot place it; it is not written. Write it by its drive path, or by a name with one place.`;
    case 'missingShare':
      return `${written} names a share of this computer no drive path places, since no share of that name shares a folder, so it is not written. Write it by its drive path.`;
    case 'unreadableShare':
      return `${written} names a share of this computer no drive path places, since Windows did not say which folder it shares, so it is not written. Write it by its drive path.`;
  }
}

// Host, drive and share placement and a file's other names through koffi; kept apart from network-fs.ts and canonical-path.ts, which the workers and Playwright-loaded sources import.
import { hostIdentities, rememberedReads, type ComputerFacts, type HardLinkReads, type PathPlacement, type RememberedReads } from './canonical-path';
import { queryDosDevice, queryDosDeviceLater } from './dos-devices';
import { hardLinkNames, hardLinkNamesLater, type VolumeMounts } from './hard-link-names';
import { localShareFolder, localShareFolderLater } from './net-shares';
import { dosDeviceTargetPath } from './network-fs';
import { computerNames, computerNamesLater, hostsFileText, hostsFileTextLater } from './this-computer';

/** Windows' own placement: GetComputerNameExW and the hosts file, QueryDosDeviceW and NetShareGetInfo, asked at every call, never cached. */
export const WINDOWS_PLACEMENT: PathPlacement = {
  ...hostIdentities(
    (): ComputerFacts => ({ names: computerNames(), hostsFile: hostsFileText(mappedDrivePath) }),
    async (): Promise<ComputerFacts> => {
      const [names, hostsFile] = await Promise.all([computerNamesLater(), hostsFileTextLater(mappedDrivePathLater)]);
      return { names, hostsFile };
    },
  ),
  dosDevice: (name) => queryDosDevice(name) ?? null,
  dosDeviceLater: async (name) => (await queryDosDeviceLater(name)) ?? null,
  shareFolder: (name) => localShareFolder(name),
  shareFolderLater: (name) => localShareFolderLater(name),
};

/**
 * Every name of a file, as Windows lists them (FindFirstFileNameW), under every mount point of its volume; take one per decision
 * or search pass, which keeps each volume's mount points as `placedReads` keeps the drive mappings.
 */
export function windowsHardLinks(): HardLinkReads {
  const volumes: VolumeMounts = new Map();
  return {
    names: (p) => ({ names: hardLinkNames(p, volumes) }),
    namesLater: async (p) => ({ names: await hardLinkNamesLater(p, volumes) }),
  };
}

/**
 * `rememberedReads` whose hosts, drives and shares Windows places (`WINDOWS_PLACEMENT`) and whose files' other names `hardLinks`
 * gives (none by default): take one per decision or search pass.
 */
export function placedReads(hardLinks?: HardLinkReads): RememberedReads {
  return rememberedReads({ placement: WINDOWS_PLACEMENT, ...(hardLinks === undefined ? {} : { hardLinks }) });
}

/** The DOS device name of the drive whose root is `root` (`Z:\`, any case), as QueryDosDeviceW is asked it. */
export function driveDeviceName(root: string): string {
  return root.slice(0, 2).toUpperCase();
}

/**
 * Where Windows sends the paths of the drive whose root is `root` (`Z:\`, any case): `dosDeviceTargetPath` of what
 * QueryDosDeviceW answers now, or null for a local volume or a letter no drive has. Throws when Windows cannot be asked.
 */
export function mappedDrivePath(root: string): string | null {
  const target = queryDosDevice(driveDeviceName(root));
  return target === undefined ? null : dosDeviceTargetPath(target);
}

/** `mappedDrivePath` asked off this thread (`queryDosDeviceLater`); rejects when Windows cannot be asked. */
export async function mappedDrivePathLater(root: string): Promise<string | null> {
  const target = await queryDosDeviceLater(driveDeviceName(root));
  return target === undefined ? null : dosDeviceTargetPath(target);
}

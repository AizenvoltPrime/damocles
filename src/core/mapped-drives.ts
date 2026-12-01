// Drive and share placement through koffi; kept apart from network-fs.ts and canonical-path.ts, which the workers and Playwright-loaded sources import.
import { rememberedReads, type PathPlacement, type RememberedReads } from './canonical-path';
import { queryDosDevice, queryDosDeviceLater } from './dos-devices';
import { localShareFolder, localShareFolderLater } from './net-shares';
import { dosDeviceTargetPath } from './network-fs';

/** Windows' own placement: QueryDosDeviceW and NetShareGetInfo, asked at every call, never cached. */
export const WINDOWS_PLACEMENT: PathPlacement = {
  dosDevice: (name) => queryDosDevice(name) ?? null,
  dosDeviceLater: async (name) => (await queryDosDeviceLater(name)) ?? null,
  shareFolder: (name) => localShareFolder(name),
  shareFolderLater: (name) => localShareFolderLater(name),
};

/** `rememberedReads` whose drives and shares Windows places (`WINDOWS_PLACEMENT`). */
export function placedReads(): RememberedReads {
  return rememberedReads({ placement: WINDOWS_PLACEMENT });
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

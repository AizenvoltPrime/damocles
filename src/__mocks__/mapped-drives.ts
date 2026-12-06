// src/core/mapped-drives.ts with this computer's names, hosts file and share table fixed, so no test but their own asks Windows
// for them: `vi.mock('<path>/mapped-drives', (importOriginal) => import('<path>/__mocks__/mapped-drives').then((mock) =>
// mock.withComputer(importOriginal)))`. A drive the computer does not fix is still placed by QueryDosDeviceW.
import { hostname } from 'node:os';
import { hostIdentities, rememberedReads, type ComputerFacts, type PathPlacement } from '../core/canonical-path';
import type * as MappedDrives from '../core/mapped-drives';
import type { ShareFolder } from '../core/net-shares';
import { dosDeviceTargetPath } from '../core/network-fs';

/** This computer as a test fixes it; each read is asked again at every placement, so a test may change its answers. */
export interface TestComputer {
  facts(): ComputerFacts;
  shareFolder(name: string): ShareFolder;
  /** DOS device `name`'s (`Z:`) target as QueryDosDeviceW answers it, null for none; undefined leaves it to Windows. */
  dosDevice?(name: string): string | null | undefined;
}

/** Named by os.hostname(), with no hosts file, sharing each drive letter as its admin share and ADMIN$ as C:\Windows. */
export const ADMIN_SHARES: TestComputer = {
  facts: () => ({ names: [hostname()], hostsFile: undefined }),
  shareFolder: (name) => {
    if (/^[a-z]\$$/i.test(name)) return { folder: `${name[0]!.toUpperCase()}:\\` };
    return name.toUpperCase() === 'ADMIN$' ? { folder: 'C:\\Windows' } : { missing: true };
  },
};

/** `mapped-drives.ts` whose placement takes this computer's names, hosts file and shares from `computer`. */
export async function withComputer(importOriginal: () => Promise<unknown>, computer: TestComputer = ADMIN_SHARES): Promise<typeof MappedDrives> {
  const actual = (await importOriginal()) as typeof MappedDrives;
  const fixed = (name: string): string | null | undefined => computer.dosDevice?.(name);
  const dosDevice = (name: string): string | null => fixed(name) === undefined ? actual.WINDOWS_PLACEMENT.dosDevice(name) : fixed(name)!;
  const mappedDrivePath = (root: string): string | null => {
    const target = dosDevice(actual.driveDeviceName(root));
    return target === null ? null : dosDeviceTargetPath(target);
  };
  const placement: PathPlacement = {
    ...actual.WINDOWS_PLACEMENT,
    ...hostIdentities(() => computer.facts(), async () => computer.facts()),
    dosDevice,
    dosDeviceLater: async (name) => (fixed(name) === undefined ? actual.WINDOWS_PLACEMENT.dosDeviceLater(name) : fixed(name)!),
    shareFolder: (name) => computer.shareFolder(name),
    shareFolderLater: async (name) => computer.shareFolder(name),
  };
  return {
    ...actual,
    WINDOWS_PLACEMENT: placement,
    placedReads: (hardLinks) => rememberedReads({ placement, ...(hardLinks === undefined ? {} : { hardLinks }) }),
    mappedDrivePath,
    mappedDrivePathLater: async (root) => (fixed(actual.driveDeviceName(root)) === undefined ? actual.mappedDrivePathLater(root) : mappedDrivePath(root)),
  };
}

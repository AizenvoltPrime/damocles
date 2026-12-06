// The folder Windows reads its hosts file from, decided with no file system or registry call; this-computer.ts reads the inputs.
import * as path from 'node:path';
import { executablePathForm, windowsSystemDirectory } from './executable-path';

/**
 * HKLM\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters\DataBasePath as read: absent; a string value's text, a REG_EXPAND_SZ
 * already expanded; or unusable, a value of another type or longer than any path.
 */
export type DataBasePath = { readonly kind: 'absent' } | { readonly kind: 'text'; readonly folder: string } | { readonly kind: 'unusable' };

/**
 * The hosts file's folder, and for a value the drive root it lies on, which counts only where that letter is a volume
 * (`mappedDrivePath` null), since a letter this logon session maps or substitutes is not the one Windows' DNS client service sees.
 */
export interface HostsFolder {
  readonly folder: string;
  readonly drive?: string;
}

/**
 * The hosts file's folder: `%SystemRoot%\System32\drivers\etc` only when DataBasePath is absent; the value when it is a local
 * absolute path; otherwise undefined, so no hosts name counts as this computer.
 */
export function hostsFolder(value: DataBasePath, env: Readonly<Record<string, string | undefined>> = process.env): HostsFolder | undefined {
  if (value.kind === 'absent') return { folder: path.win32.join(windowsSystemDirectory(env), 'drivers', 'etc') };
  if (value.kind === 'unusable') return undefined;
  const form = executablePathForm(value.folder, 'win32');
  return form.kind === 'absolute' ? { folder: form.file, drive: form.file.slice(0, 3) } : undefined;
}

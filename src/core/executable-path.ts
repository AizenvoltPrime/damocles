// How an executable's path is read before any file system call, and found in PATH's folders: terminal profiles, and the git every host spawns.
import * as fs from 'node:fs';
import * as path from 'node:path';

// Windows opens these names as devices in every folder and with any extension.
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

export type ExecutablePathForm = { readonly kind: 'absolute'; readonly file: string } | { readonly kind: 'bare'; readonly name: string } | { readonly kind: 'refused' };

/**
 * An executable path decided lexically, before any file system call: UNC, device, drive-relative, root-relative and `~`
 * paths, a relative path with a folder, and a Windows device name are refused, as local-services/confine.ts and terminal links
 * refuse them; a bare name is for a PATH lookup.
 */
export function executablePathForm(value: string, platform: NodeJS.Platform): ExecutablePathForm {
  if (value.startsWith('~')) return { kind: 'refused' };
  if (platform !== 'win32') {
    if (value.startsWith('/')) return { kind: 'absolute', file: path.posix.normalize(value) };
    return value.includes('/') || value === '.' || value === '..' ? { kind: 'refused' } : { kind: 'bare', name: value };
  }
  const segments = value.split(/[\\/]/);
  if (segments.some((segment) => WINDOWS_DEVICE_NAME.test(segment.replace(/[. ]+$/, '')))) return { kind: 'refused' };
  if (/^[a-z]:[\\/]/i.test(value)) return value.slice(2).includes(':') ? { kind: 'refused' } : { kind: 'absolute', file: path.win32.normalize(value) };
  if (/[\\/:]/.test(value) || value === '.' || value === '..') return { kind: 'refused' };
  return { kind: 'bare', name: value };
}

/** `%SystemRoot%\System32`; a root that is not a local absolute path falls back to C:\Windows. */
export function windowsSystemDirectory(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const root = [env['SystemRoot'], env['windir'], env['WINDIR']].find((value) => value !== undefined && executablePathForm(value, 'win32').kind === 'absolute');
  return path.win32.join(root ?? 'C:\\Windows', 'System32');
}

/**
 * The PATH folders an executable may be found in, normalized: only absolute local entries, since a relative entry resolves
 * against the spawning process's working folder (a repository, for git) and a UNC or device entry reaches another machine.
 */
export function searchPathEntries(platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): string[] {
  const windows = platform === 'win32';
  // Windows keeps PATH as Path; an environment passed as a plain copy needs the key found case-insensitively.
  const key = windows ? Object.keys(env).find((name) => name.toUpperCase() === 'PATH') : 'PATH';
  const value = key === undefined ? undefined : env[key];
  return (value ?? '')
    .split(windows ? ';' : ':')
    .map((entry) => executablePathForm(entry.replace(/^"(.*)"$/, '$1'), platform))
    .flatMap((form) => (form.kind === 'absolute' ? [form.file] : []));
}

/**
 * The first absolute PATH folder's `fileName` as an absolute path, or undefined. A bare name would also search relative
 * entries (`.`, `bin`), which resolve against the spawn's working folder, often a repository.
 */
export function findOnAbsolutePath(fileName: string, platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const join = platform === 'win32' ? path.win32.join : path.posix.join;
  return searchPathEntries(platform, env)
    .map((dir) => join(dir, fileName))
    .find(isFile);
}

export function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

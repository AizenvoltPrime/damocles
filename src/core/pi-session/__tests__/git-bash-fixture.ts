// A stand-in Git for Windows install, so a gate test reads the mounts it sets rather than those of any Git this machine has.
import { afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/** Git for Windows' own `/etc/fstab`. */
export const GIT_FSTAB = 'none / cygdrive binary,posix=0,noacl,user 0 0\nnone /tmp usertemp binary,posix=0,noacl 0 0\n';

/**
 * The `bin\bash.exe` of a scratch install below the temp folder, with a stub msys2 runtime in `usr\bin` and `fstab`, removed
 * after the file's tests; call it where a file's hooks may be registered, at its top level or in a `describe`.
 */
export function gitBashInstall(fstab = GIT_FSTAB): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-git-')));
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
  const files: Array<[string, string]> = [[path.join('usr', 'bin', 'msys-2.0.dll'), ''], [path.join('usr', 'bin', 'bash.exe'), ''], [path.join('bin', 'bash.exe'), ''], [path.join('etc', 'fstab'), fstab]];
  for (const [file, text] of files) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  }
  return path.join(root, 'bin', 'bash.exe');
}

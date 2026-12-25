export type InstallFolderCheck =
  | { readonly ok: true; readonly folder: string }
  | { readonly ok: false; readonly reason: 'empty' | 'relative' | 'newline' | 'nul' | 'controlChars' };

// every control and format character (the bidi controls among them) and the line and paragraph separators, as probe-parse.ts
// refuses them in the probe's install folder; they also reach the host card
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

/**
 * An install folder setting: an absolute path on the target, POSIX or Windows, where a leading `~` means the target's home.
 * The one rule the host store, stage 1 and the repairs apply.
 */
export function validateInstallFolder(folder: string): InstallFolderCheck {
  if (folder === '') return { ok: false, reason: 'empty' };
  if (/[\r\n]/.test(folder)) return { ok: false, reason: 'newline' };
  if (folder.includes('\0')) return { ok: false, reason: 'nul' };
  if (UNSAFE.test(folder)) return { ok: false, reason: 'controlChars' };
  const absolute = folder.startsWith('/') || folder === '~' || /^~[/\\]/.test(folder) || /^[A-Za-z]:[/\\]/.test(folder);
  return absolute ? { ok: true, folder } : { ok: false, reason: 'relative' };
}

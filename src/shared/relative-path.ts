// The path validators every renderer-named project path passes: search, Quick Open, the Search Editor, the file drag, shell IPC
// and main's confinement (local-services/confine.ts).

// Must stay equal to MAX_RELATIVE_PATH_LENGTH in src/desktop/preload/shell-channels.ts.
const MAX_RELATIVE_PATH_LENGTH = 4096;

/** A relative path a renderer may name: non-empty, bounded, '/' separated, no NUL, backslash, drive or root, and no '.' or '..' segment. */
export function isRelativeFilePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_RELATIVE_PATH_LENGTH) return false;
  if (value.includes('\0') || value.includes('\\') || value.startsWith('/') || /^[A-Za-z]:/.test(value)) return false;
  return value.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..');
}

/** The paths not inside another of paths ('' holds every path), first occurrence kept, in their order. */
export function distinctParents(paths: readonly string[]): string[] {
  const all = new Set(paths);
  if (all.has('')) return [''];
  const seen = new Set<string>();
  return paths.filter((path) => {
    if (seen.has(path)) return false;
    seen.add(path);
    for (let slash = path.indexOf('/'); slash !== -1; slash = path.indexOf('/', slash + 1)) if (all.has(path.slice(0, slash))) return false;
    return true;
  });
}

/** The file a decoded URL path below a served root names: '' and a path ending in '/' name that folder's index.html. */
export function folderIndexPath(path: string): string {
  return path === '' || path.endsWith('/') ? `${path}index.html` : path;
}

// VS Code's WINDOWS_FORBIDDEN_NAMES (src/vs/base/common/extpath.ts), plus the superscript digits Windows also reserves.
const WIN32_RESERVED_NAME = /^(con|prn|aux|clock\$|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/**
 * A name Windows resolves to something else than the entry it names: Win32 path normalization strips a trailing '.' or space
 * ('.. ' becomes the parent), ':' opens an alternate data stream, and a device name opens the device. Node reaches such an
 * entry through \\?\ paths, but the shell's trash and reveal do not.
 */
export function isUnsafeWindowsName(name: string): boolean {
  const control = [...name].some((character) => character.charCodeAt(0) < 0x20);
  return control || /[<>:"|?*]/.test(name) || /[. ]$/.test(name) || isReservedWindowsName(name);
}

/** Whether name is a device name Windows reserves in every folder ('con', 'lpt1.txt'). */
export function isReservedWindowsName(name: string): boolean {
  return WIN32_RESERVED_NAME.test(name);
}

/** Whether any segment of a '/' separated relative path is a name Windows would resolve elsewhere. */
export function hasUnsafeWindowsSegment(relativePath: string): boolean {
  return relativePath.split('/').some(isUnsafeWindowsName);
}

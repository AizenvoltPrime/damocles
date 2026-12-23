/**
 * Whether a path is root or lies below it, compared as text: without case on Windows, with either separator, no dot segment
 * resolved, and nothing below a root written with a trailing separator, a drive root included.
 */
export function isWithinRoot(resolvedPath: string, rootReal: string): boolean {
  const isWindows = process.platform === 'win32';
  let normalized = resolvedPath.replace(/\\/g, '/');
  let rootNorm = rootReal.replace(/\\/g, '/');
  if (isWindows) {
    normalized = normalized.toLowerCase();
    rootNorm = rootNorm.toLowerCase();
  }
  return normalized.startsWith(rootNorm + '/') || normalized === rootNorm;
}

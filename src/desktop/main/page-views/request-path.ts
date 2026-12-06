import { hasUnsafeWindowsSegment, isRelativeFilePath } from '../../../shared/relative-path';

/** The once-decoded '/' separated path of a page view's request URL, or undefined when it is no relative file path. */
export function pageRequestPath(url: URL): string | undefined {
  let relPath: string;
  try {
    relPath = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch (err) {
    if (err instanceof URIError) return undefined;
    throw err;
  }
  return isRelativeFilePath(relPath) && !hasUnsafeWindowsSegment(relPath) ? relPath : undefined;
}

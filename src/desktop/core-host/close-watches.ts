import { disposeLinkIndex } from '../../core/link-index';
import type { Platform } from '../../platform/platform';

/**
 * Closes the link index's watches, then the file watchers. The order holds: the file watchers' close waits for the FSEvents hub's
 * unsubscribes started by then, which these watches' must be among.
 */
export function closeWatches(platform: Platform, fileWatchers: { close(): Promise<void> }): Promise<void> {
  disposeLinkIndex(platform);
  return fileWatchers.close();
}

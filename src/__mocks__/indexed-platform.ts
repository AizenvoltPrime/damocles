// A test platform whose link index tracks folders with this computer's own tree watches, as an open project or chat folder is
// tracked in production, for tests that measure what a check costs there (docs/link-index.md "Watching").
import type { Disposable } from '../platform/disposable';
import { subscribeTree } from '../core/fsevents-hub';
import { linkIndexFor, MAX_WALKED_ENTRIES, nodeTreeWatchers } from '../core/link-index';
import { installFakePlatform, type FakePlatform, type FakePlatformInit } from './fake-platform';

/** Installs a fake platform whose link index tracks `folders`, and waits for their first walks; dispose the result to close the watches. */
export async function installIndexedPlatform(folders: readonly string[], init: FakePlatformInit = {}): Promise<FakePlatform & Disposable> {
  const fake = installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }), ...init });
  const index = linkIndexFor(fake);
  const tracks = folders.map((folder) => index.track(folder));
  await Promise.all(folders.map((folder) => index.links(folder, { left: MAX_WALKED_ENTRIES })));
  return Object.assign(fake, { dispose: () => tracks.forEach((track) => track.dispose()) });
}

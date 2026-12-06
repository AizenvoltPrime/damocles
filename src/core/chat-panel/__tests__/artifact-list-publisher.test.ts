import { describe, expect, it, vi } from 'vitest';
import type { PanelHost } from '../../../platform/window-service';
import type { ArtifactList } from '../../../shared/types/artifacts';
import { publishArtifactList } from '../artifact-list-publisher';

const listing = (projectName: string): ArtifactList => ({ projectName, rows: [] });

function deferred(): { readonly promise: Promise<ArtifactList>; resolve(list: ArtifactList): void; reject(err: Error): void } {
  let resolve!: (list: ArtifactList) => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<ArtifactList>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('publishArtifactList', () => {
  it('drops a listing that a later one overtook, so the newest list stays shown', async () => {
    const host = {} as PanelHost;
    const post = vi.fn();
    const slow = deferred();
    const fast = deferred();
    const first = publishArtifactList(host, () => slow.promise, post);
    const second = publishArtifactList(host, () => fast.promise, post);
    fast.resolve(listing('after the delete'));
    await second;
    slow.resolve(listing('before the delete'));
    await first;
    expect(post.mock.calls).toEqual([[host, { type: 'artifactList', list: listing('after the delete') }]]);
  });

  it('posts each listing that lands in order, and an older one when the newer listing failed', async () => {
    const host = {} as PanelHost;
    const post = vi.fn();
    await publishArtifactList(host, async () => listing('one'), post);
    await publishArtifactList(host, async () => listing('two'), post);
    const older = deferred();
    const newer = deferred();
    const olderDone = publishArtifactList(host, () => older.promise, post);
    const newerDone = publishArtifactList(host, () => newer.promise, post);
    newer.reject(new Error('unreadable'));
    await expect(newerDone).rejects.toThrow('unreadable');
    older.resolve(listing('three'));
    await olderDone;
    expect(post.mock.calls.map(([, message]) => (message as { list: ArtifactList }).list.projectName)).toEqual(['one', 'two', 'three']);
  });

  it('orders each panel on its own', async () => {
    const a = {} as PanelHost;
    const b = {} as PanelHost;
    const post = vi.fn();
    const slowA = deferred();
    const doneA = publishArtifactList(a, () => slowA.promise, post);
    await publishArtifactList(b, async () => listing('b'), post);
    slowA.resolve(listing('a'));
    await doneA;
    expect(post.mock.calls.map(([host]) => host)).toEqual([b, a]);
  });
});

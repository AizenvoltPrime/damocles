import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FileWatcher, FileWatcherFactory } from '../../../platform/file-watcher';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { artifactFolderOf } from '../artifact-paths';
import { ARTIFACT_CHANGE_DEBOUNCE_MS, ArtifactWatches, type ArtifactChange } from '../artifact-watch';

const ID = '0190a0b1-0000-7000-8000-000000000001.dashboard';
const FOLDER = artifactFolderOf(ID);

interface FakeWatcher {
  readonly base: string;
  readonly glob: string;
  disposed: boolean;
  fire(kind: 'create' | 'change' | 'delete', fsPath: string): void;
}

function fakeFactory(): FileWatcherFactory & { readonly watchers: FakeWatcher[] } {
  const watchers: FakeWatcher[] = [];
  return {
    watchers,
    watch: (base, glob) => {
      const listeners = { create: [] as ((p: string) => void)[], change: [] as ((p: string) => void)[], delete: [] as ((p: string) => void)[] };
      const fake: FakeWatcher = { base, glob, disposed: false, fire: (kind, fsPath) => { for (const listener of listeners[kind]) listener(fsPath); } };
      watchers.push(fake);
      const on = (kind: keyof typeof listeners) => (cb: (p: string) => void) => {
        listeners[kind].push(cb);
        return { dispose: () => { listeners[kind] = listeners[kind].filter((l) => l !== cb); } };
      };
      const watcher: FileWatcher = { ready: Promise.resolve(), onDidCreate: on('create'), onDidChange: on('change'), onDidDelete: on('delete'), dispose: () => { fake.disposed = true; } };
      return watcher;
    },
    watchWorkspace: () => { throw new Error('unused'); },
    onDidRenameFiles: () => ({ dispose: () => undefined }),
  };
}

let factory: ReturnType<typeof fakeFactory>;
let changes: ArtifactChange[];
let watches: ArtifactWatches;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(FOLDER, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>T</title>');
  factory = fakeFactory();
  changes = [];
  watches = new ArtifactWatches({ fileWatchers: factory, changed: (change) => changes.push(change) });
});
afterEach(() => {
  watches.dispose();
  vi.useRealTimers();
});

/** Runs the debounce out and lets the index check settle. */
async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(ARTIFACT_CHANGE_DEBOUNCE_MS);
  await vi.waitFor(() => new Promise((resolve) => setImmediate(resolve)));
}

describe('artifact watches', () => {
  it('watches each artifact once, held by every lease, and stops with the last one', () => {
    watches.lease('panel-1', ID, true);
    watches.lease('panel-1', ID, true);
    watches.lease('panel-2', ID, true);
    expect(factory.watchers).toHaveLength(1);
    expect(factory.watchers[0]).toMatchObject({ base: FOLDER, glob: '**' });
    watches.lease('panel-1', ID, false);
    expect(watches.isWatched(ID)).toBe(true);
    watches.lease('panel-2', ID, false);
    expect(watches.isWatched(ID)).toBe(false);
    expect(factory.watchers[0]!.disposed).toBe(true);
  });

  it('lets go of a closed panel\'s leases', () => {
    watches.lease('panel-1', ID, true);
    watches.dropHolder('panel-1');
    expect(watches.isWatched(ID)).toBe(false);
  });

  it('sends one change 150 ms after the last change of a page file', async () => {
    watches.lease('panel-1', ID, true);
    const watcher = factory.watchers[0]!;
    watcher.fire('change', path.join(FOLDER, 'index.html'));
    await vi.advanceTimersByTimeAsync(ARTIFACT_CHANGE_DEBOUNCE_MS - 10);
    watcher.fire('create', path.join(FOLDER, 'assets', 'chart.js'));
    await vi.advanceTimersByTimeAsync(ARTIFACT_CHANGE_DEBOUNCE_MS - 10);
    expect(changes).toEqual([]);
    await settle();
    await vi.waitFor(() => expect(changes).toEqual([{ artifactId: ID }]));
  });

  it('ignores core\'s own files', async () => {
    watches.lease('panel-1', ID, true);
    for (const file of ['meta.json', 'thumbnail.jpg', 'state.json', 'meta.json.1234.tmp', 'state.json.0190a0b1-0000-7000-8000-000000000009.tmp', 'state.corrupt-1767225600000.json', 'versions/v1.json']) factory.watchers[0]!.fire('change', path.join(FOLDER, ...file.split('/')));
    await settle();
    expect(changes).toEqual([]);
  });

  it('says removed once index.html or the folder is gone', async () => {
    watches.lease('panel-1', ID, true);
    fs.rmSync(FOLDER, { recursive: true });
    factory.watchers[0]!.fire('delete', FOLDER);
    await settle();
    await vi.waitFor(() => expect(changes).toEqual([{ artifactId: ID, removed: true }]));
  });

  it('sends nothing for a watch let go of before its debounce ran out', async () => {
    watches.lease('panel-1', ID, true);
    factory.watchers[0]!.fire('change', path.join(FOLDER, 'index.html'));
    watches.lease('panel-1', ID, false);
    await settle();
    expect(changes).toEqual([]);
  });
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import { build } from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkspaceFolders } from '../../../platform/workspace-folders';
import { walkHost } from '../../../core/search-walk';
import { createInProcessTreeHost, type FsWatchTreeHost } from '../../watch-worker/fs-watch-tree';
import { DesktopFileWatcherFactory } from '../file-watcher-factory';
import { createWorkerTreeHost } from '../watch-worker-host';

const noFolders: WorkspaceFolders = { folders: () => [], onDidChange: () => ({ dispose: () => undefined }) };
const WAIT = { timeout: 8000 };
let bundle: string;
let dir: string;
let lines: string[];
let factory: DesktopFileWatcherFactory;
const factoryOn = (tree: FsWatchTreeHost): DesktopFileWatcherFactory => new DesktopFileWatcherFactory(noFolders, (line) => lines.push(line), tree, walkHost());

beforeAll(async () => {
  bundle = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-pause-worker-')), 'watch-worker.js');
  await build({ entryPoints: [path.resolve(__dirname, '..', '..', 'watch-worker', 'index.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node24', outfile: bundle, external: ['koffi'], logLevel: 'silent' });
});

afterAll(() => fs.rmSync(path.dirname(bundle), { recursive: true, force: true }));

beforeEach(() => {
  lines = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-pause-'));
  factory = factoryOn(createInProcessTreeHost(() => undefined));
});

afterEach(async () => {
  vi.useRealTimers();
  await factory.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// Whether promise has settled once the turns already due have run.
async function settledSoon(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(() => (settled = true));
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

// Windows refuses to rename a folder while anything below it is open, a watched folder's handle included.
describe('pausing the watches of a folder that is about to move', () => {
  // the recursive watches run on the watch worker in the app, on Windows
  it('lets it be renamed at once with a recursive watch on the watch worker', async () => {
    factory = factoryOn(createWorkerTreeHost(() => new Worker(bundle), () => undefined));
    const home = path.join(dir, '.damocles');
    fs.mkdirSync(path.join(home, 'worktrees', 'one'), { recursive: true });
    await factory.watch(home, '**/*').ready;
    await factory.pauseBelow(home);
    fs.renameSync(home, path.join(dir, '.damocles-quarantine'));
  });

  it('is ready for no watch of it before the resume, one made meanwhile or stopped before its first scan included', async () => {
    const early = factory.watch(dir, 'a.txt');
    const resume = await factory.pauseBelow(dir);
    const late = factory.watch(path.join(dir, 'late'), 'b.txt');
    const dropped = factory.watch(dir, 'c.txt');
    dropped.dispose();
    expect(await Promise.all([early, late, dropped].map(({ ready }) => settledSoon(ready)))).toEqual([false, false, true]);
    resume();
    await Promise.all([early.ready, late.ready]);
    const seen = vi.fn();
    early.onDidCreate(seen);
    fs.writeFileSync(path.join(dir, 'a.txt'), '');
    await vi.waitFor(() => expect(seen).toHaveBeenCalled(), WAIT);
  });

  it('waits no longer than its limit for a scan that never ends', async () => {
    const stuck: FsWatchTreeHost = { ...createInProcessTreeHost(() => undefined), released: () => new Promise(() => undefined) };
    factory = factoryOn(stuck);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const paused = factory.pauseBelow(dir);
    expect(await settledSoon(paused)).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    await paused;
    expect(lines).toEqual([`[watcher] the watches below ${dir} did not stop within 5000 ms`]);
  });

  it('lets it be renamed with watches at and below it, and they report what the fresh one gets once resumed', async () => {
    const home = path.join(dir, '.damocles');
    fs.mkdirSync(path.join(home, 'themes', 'mine'), { recursive: true });
    fs.writeFileSync(path.join(home, 'settings.json'), '{}');
    const settings = factory.watch(home, 'settings.json');
    const themes = factory.watch(path.join(home, 'themes'), '*/theme.json');
    const outside = factory.watch(dir, 'outside.txt');
    await Promise.all([settings.ready, themes.ready, outside.ready]);
    const seen = vi.fn();
    settings.onDidCreate(seen);
    settings.onDidChange(seen);
    themes.onDidCreate(seen);
    const outsideSeen = vi.fn();
    outside.onDidCreate(outsideSeen);

    const resume = await factory.pauseBelow(home);
    // made while paused: it starts at the resume
    const late = factory.watch(path.join(home, 'late'), 'a.txt');
    const lateSeen = vi.fn();
    late.onDidCreate(lateSeen);
    await vi.waitFor(() => fs.renameSync(home, path.join(dir, '.damocles-quarantine')), WAIT);
    fs.writeFileSync(path.join(dir, 'outside.txt'), '');
    await vi.waitFor(() => expect(outsideSeen).toHaveBeenCalled(), WAIT);
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(dir, '.damocles-quarantine', 'settings.json'), '{"old":1}');
    resume();
    expect(seen).not.toHaveBeenCalled();

    await vi.waitFor(() => {
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ now: Date.now() }));
      expect(seen).toHaveBeenCalledWith(path.join(home, 'settings.json'));
    }, { ...WAIT, interval: 300 });
    fs.mkdirSync(path.join(home, 'themes', 'new'), { recursive: true });
    fs.mkdirSync(path.join(home, 'late'));
    await vi.waitFor(() => {
      fs.rmSync(path.join(home, 'themes', 'new', 'theme.json'), { force: true });
      fs.rmSync(path.join(home, 'late', 'a.txt'), { force: true });
      fs.writeFileSync(path.join(home, 'themes', 'new', 'theme.json'), '{}');
      fs.writeFileSync(path.join(home, 'late', 'a.txt'), '');
      expect(seen).toHaveBeenCalledWith(path.join(home, 'themes', 'new', 'theme.json'));
      expect(lateSeen).toHaveBeenCalled();
    }, { ...WAIT, interval: 500 });
  });

  it('starts nothing again for a watch disposed meanwhile, nor after the factory closed', async () => {
    const watcher = factory.watch(dir, 'a.txt');
    await watcher.ready;
    const resume = await factory.pauseBelow(dir);
    watcher.dispose();
    await factory.close();
    resume();
    fs.renameSync(dir, `${dir}-moved`);
    fs.renameSync(`${dir}-moved`, dir);
  });
});

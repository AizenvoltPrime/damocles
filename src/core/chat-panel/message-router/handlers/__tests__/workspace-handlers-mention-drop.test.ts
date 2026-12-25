import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_FILE_DRAG_PATHS } from '../../../../../shared/file-drag';
import { englishText, type LocalizedText } from '../../../../../shared/localized-text';
import { log } from '../../../../logger';
import { createWorkspaceHandlers } from '../workspace-handlers';

vi.mock('../../../../logger', () => ({ log: vi.fn() }));

type Resolution = { ok: true; path: string; display: string } | { ok: false; reason: 'outsideProject' | 'outsideChat' | 'projectCopy' | 'missing' | 'failed' };
const resolver = vi.hoisted(() => ({ resolveMention: vi.fn<(deps: unknown, target: { projectKey: string; relativePath: string }, folder: string) => Promise<Resolution>>() }));
vi.mock('../../../mention-resolver', async (importOriginal) => ({ ...(await importOriginal<object>()), resolveMention: resolver.resolveMention }));

// Mentions land in the composer in the order the handler posts them; the page posts one message per drop.
let mentioned: string[];
let resolutions: Map<string, Resolution>;
let warnings: string[];

beforeEach(() => {
  mentioned = [];
  warnings = [];
  resolutions = new Map();
  vi.mocked(log).mockClear();
  resolver.resolveMention.mockReset();
  resolver.resolveMention.mockImplementation(async (_deps, target) => resolutions.get(target.relativePath) ?? { ok: true, path: `/work/app/${target.relativePath}`, display: target.relativePath });
});

function dispatchDrop(msg: Record<string, unknown>) {
  const deps = {
    postMessage: (_reply: unknown, message: { type: string; display?: string }) => {
      if (message.type === 'insertMention') mentioned.push(message.display!);
    },
    getPanels: () => new Map([['panel-1', { folder: { fsPath: '/work/app' } }]]),
    folderRegistry: {},
    platform: { confinement: {}, trust: {}, notifications: { warn: async (text: LocalizedText) => void warnings.push(englishText(text)) } },
  } as unknown as Parameters<typeof createWorkspaceHandlers>[0];
  const ctx = { panelId: 'panel-1', folder: { fsPath: '/work/other' }, reply: {} } as never;
  return createWorkspaceHandlers(deps).mentionDropped!({ type: 'mentionDropped', ...msg } as never, ctx);
}

describe('mentionDropped', () => {
  it('mentions every dropped file of the panel\'s folder, in the order they were dropped', async () => {
    await dispatchDrop({ projectKey: 'p1', relativePaths: ['src/b.ts', 'a.ts', 'src/c/d.ts'] });
    expect(mentioned).toEqual(['src/b.ts', 'a.ts', 'src/c/d.ts']);
    expect(resolver.resolveMention.mock.calls.map(([, target, folder]) => [target, folder])).toEqual([
      [{ projectKey: 'p1', relativePath: 'src/b.ts' }, '/work/app'],
      [{ projectKey: 'p1', relativePath: 'a.ts' }, '/work/app'],
      [{ projectKey: 'p1', relativePath: 'src/c/d.ts' }, '/work/app'],
    ]);
    expect(warnings).toEqual([]);
  });

  it('keeps the order when the first mention is slow: the next starts only once it is done', async () => {
    let finishFirst!: () => void;
    resolver.resolveMention.mockImplementationOnce((_deps, target) => new Promise<Resolution>((resolve) => {
      finishFirst = () => resolve({ ok: true, path: `/work/app/${target.relativePath}`, display: target.relativePath });
    }));
    const dropped = dispatchDrop({ projectKey: 'p1', relativePaths: ['first.ts', 'second.ts', 'third.ts'] });
    await vi.waitFor(() => expect(resolver.resolveMention).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolver.resolveMention).toHaveBeenCalledTimes(1);
    finishFirst();
    await dropped;
    expect(mentioned).toEqual(['first.ts', 'second.ts', 'third.ts']);
  });

  it('mentions the files it can and warns once per reason for the rest, after the mentions', async () => {
    resolutions.set('a.ts', { ok: false, reason: 'outsideChat' });
    resolutions.set('b.ts', { ok: false, reason: 'outsideChat' });
    resolutions.set('gone.ts', { ok: false, reason: 'missing' });
    resolutions.set('c.ts', { ok: false, reason: 'outsideProject' });
    await dispatchDrop({ projectKey: 'p1', relativePaths: ['a.ts', 'ok.ts', 'b.ts', 'gone.ts', 'c.ts', 'also-ok.ts'] });
    expect(mentioned).toEqual(['ok.ts', 'also-ok.ts']);
    // outsideChat and outsideProject read the same, so they are one warning
    expect(warnings).toEqual(['3 files are outside this chat\'s project', '\'gone.ts\' no longer exists.']);
  });

  it('warns once for a drop of the project folder\'s copies into a worktree chat', async () => {
    for (const name of ['a.ts', 'b.ts', 'c.ts']) resolutions.set(name, { ok: false, reason: 'projectCopy' });
    await dispatchDrop({ projectKey: 'p1', relativePaths: ['a.ts', 'b.ts', 'c.ts'] });
    expect(mentioned).toEqual([]);
    expect(warnings).toEqual(['3 files are in the project folder. This chat works in its worktree.']);
  });

  it('goes on past files that cannot be read, which share one warning, and logs each', async () => {
    resolutions.set('gone.ts', { ok: false, reason: 'missing' });
    for (const name of ['locked/a.ts', 'locked/b.ts']) resolutions.set(name, { ok: false, reason: 'failed' });
    await dispatchDrop({ projectKey: 'p1', relativePaths: ['gone.ts', 'locked/a.ts', 'b.ts', 'locked/b.ts', 'c.ts'] });
    expect(mentioned).toEqual(['b.ts', 'c.ts']);
    expect(warnings).toEqual(['\'gone.ts\' no longer exists.', '2 files could not be read.']);
    expect(vi.mocked(log).mock.calls.map((args) => args.at(-1))).toEqual(['locked/a.ts', 'locked/b.ts']);
  });

  it.each([
    ['an empty list', { projectKey: 'p1', relativePaths: [] }],
    ['more than MAX_FILE_DRAG_PATHS paths', { projectKey: 'p1', relativePaths: Array.from({ length: MAX_FILE_DRAG_PATHS + 1 }, (_, index) => `f${index}.ts`) }],
    ['one path instead of a list', { projectKey: 'p1', relativePath: 'a.ts' }],
    ['a path string instead of a list', { projectKey: 'p1', relativePaths: 'a.ts' }],
    ['a path out of the project at the end', { projectKey: 'p1', relativePaths: ['a.ts', 'b.ts', '../secret'] }],
    ['an absolute path in the middle', { projectKey: 'p1', relativePaths: ['a.ts', '/etc/passwd', 'b.ts'] }],
    ['a path named twice', { projectKey: 'p1', relativePaths: ['a.ts', 'b.ts', 'a.ts'] }],
    ['a non-string path', { projectKey: 'p1', relativePaths: ['a.ts', 7] }],
    ['no project key', { relativePaths: ['a.ts'] }],
  ])('refuses %s before any mention', async (_what, msg) => {
    await expect(dispatchDrop(msg)).rejects.toThrow('Malformed file drop');
    expect(resolver.resolveMention).not.toHaveBeenCalled();
  });

  it('mentions MAX_FILE_DRAG_PATHS paths, the most one drop names', async () => {
    await dispatchDrop({ projectKey: 'p1', relativePaths: Array.from({ length: MAX_FILE_DRAG_PATHS }, (_, index) => `f${index}.ts`) });
    expect(mentioned).toHaveLength(MAX_FILE_DRAG_PATHS);
  });
});

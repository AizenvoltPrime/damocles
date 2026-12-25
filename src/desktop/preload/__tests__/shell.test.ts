import { describe, expect, it, vi } from 'vitest';
import { SHELL_CHANNELS, type DamoclesShellApi } from '../shell-channels';

const H = vi.hoisted(() => ({
  exposed: undefined as DamoclesShellApi | undefined,
  invoked: [] as Array<[string, unknown]>,
  sent: [] as Array<[string, unknown]>,
  handlers: new Map<string, (event: unknown, payload: unknown) => void>(),
  applied: [] as unknown[],
}));

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (_key: string, api: DamoclesShellApi) => { H.exposed = api; } },
  ipcRenderer: {
    invoke: async (channel: string, payload: unknown) => {
      H.invoked.push([channel, payload]);
      return undefined;
    },
    on: (channel: string, handler: (event: unknown, payload: unknown) => void) => {
      H.handlers.set(channel, handler);
    },
    send: (channel: string, payload: unknown) => {
      H.sent.push([channel, payload]);
    },
    removeListener: () => undefined,
  },
}));

vi.mock('../apply-theme', () => ({ applyHostTheme: (theme: unknown) => H.applied.push(theme) }));

describe('shell preload', () => {
  it('sends a worktree action and a folder switch as their own fields only, so a proxy or an extra key never reaches main', async () => {
    await import('../shell');
    const api = H.exposed!;
    await api.showFolder({ projectKey: 'p', show: 'project', extra: 1 } as never);
    await api.worktreeFinish({ projectKey: 'p', worktreeId: 'abcd1234', action: 'apply', extra: 1 } as never);
    expect(H.invoked.map(([, payload]) => payload)).toEqual([
      { projectKey: 'p', show: 'project' },
      { projectKey: 'p', worktreeId: 'abcd1234', action: 'apply' },
    ]);
  });

  it('sends an artifact access answer with the ask it answers, and any other artifact action without one', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    await api.artifactAction({ tabId: 't', action: 'allowAccess', askId: 3, extra: 1 } as never);
    await api.artifactAction({ tabId: 't', action: 'denyAccess', askId: 4 });
    await api.artifactAction({ tabId: 't', action: 'reload', askId: 5 } as never);
    expect(H.invoked).toEqual([
      [SHELL_CHANNELS.artifactAction, { tabId: 't', action: 'allowAccess', askId: 3 }],
      [SHELL_CHANNELS.artifactAction, { tabId: 't', action: 'denyAccess', askId: 4 }],
      [SHELL_CHANNELS.artifactAction, { tabId: 't', action: 'reload' }],
    ]);
  });

  it('sends the project rail calls as plain copies on their own channels', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    await api.setProjectsView('grouped');
    await api.setProjectGroupCollapsed('ssh+h', true);
    await api.reorderProjects(['a', 'b']);
    await api.reorderProjectGroups(['ssh+h', 'local']);
    await api.openAsProject({ projectKey: 'p', relativePath: 'src/api', extra: 1 } as never);
    await api.openHostFolder('h');
    await api.renameHostOnCard('h');
    await api.openConnect();
    expect(H.invoked).toEqual([
      ['damocles:shell:projects:set-view', { view: 'grouped' }],
      ['damocles:shell:projects:set-group-collapsed', { group: 'ssh+h', collapsed: true }],
      ['damocles:shell:projects:reorder', { order: ['a', 'b'] }],
      ['damocles:shell:projects:reorder-groups', { groupOrder: ['ssh+h', 'local'] }],
      ['damocles:shell:projects:open-as-project', { projectKey: 'p', relativePath: 'src/api' }],
      ['damocles:shell:hosts:open-folder', { hostId: 'h' }],
      ['damocles:shell:hosts:rename-on-card', { hostId: 'h' }],
      ['damocles:shell:connect:open', {}],
    ]);
  });

  it('invokes a worktree group order as a plain copy, so the page learns whether main saved it', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    H.sent.length = 0;
    const order = ['b', 'a'];
    await api.setWorktreeOrder('p', order);
    expect(H.invoked).toEqual([[SHELL_CHANNELS.chatsWorktreeOrder, { projectKey: 'p', order: ['b', 'a'] }]]);
    expect((H.invoked[0]![1] as { order: unknown }).order).not.toBe(order);
    expect(H.sent).toEqual([]);
  });

  it('sends a host card\'s anchor as a plain copy of its four fields, never the DOMRect it was given', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    // a DOMRect's fields are prototype getters beside top, right, bottom, left and toJSON
    class Rect {
      get x(): number { return 120; }
      get y(): number { return 6; }
      get width(): number { return 90; }
      get height(): number { return 28; }
      get top(): number { return 6; }
      get left(): number { return 120; }
      toJSON(): unknown { return {}; }
    }
    await api.showHostCard('h1', Object.assign(new Rect(), { extra: 1 }));
    expect(H.invoked).toEqual([['damocles:shell:hosts:show-card', { hostId: 'h1', anchor: { x: 120, y: 6, width: 90, height: 28 } }]]);
    const anchor = (H.invoked[0]![1] as { anchor: object }).anchor;
    expect(Object.getPrototypeOf(anchor)).toBe(Object.prototype);
    expect(Object.keys(anchor)).toEqual(['x', 'y', 'width', 'height']);
  });

  it('sends the Files transfer calls as their own fields only, on their own channels', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    const ref = { projectKey: 'p', relativePath: 'src', extra: 1 } as never;
    const refs = { projectKey: 'p', relativePaths: Object.assign(['src', 'README.md'], { extra: 1 }), extra: 1 } as never;
    await api.copyFilesIn({ projectKey: 'p', relativeDir: 'src', paths: ['C:\\a.png'], withoutPath: 1, origin: 'drop', extra: 1 } as never);
    await api.pickFilesToCopyIn(ref);
    await api.dropFilesRow({ from: refs, toDir: ref, copy: true, extra: 1 } as never);
    await api.setFilesClipboard({ op: 'cut', refs, extra: 1 } as never);
    await api.clearFilesClipboard();
    await api.pasteFiles({ toDir: ref, extra: 1 } as never);
    await api.downloadFiles(refs);
    await api.cancelFilesTransfer(7);
    const folder = { projectKey: 'p', relativePath: 'src' };
    const entries = { projectKey: 'p', relativePaths: ['src', 'README.md'] };
    expect(H.invoked).toEqual([
      ['damocles:shell:files:copy-in', { projectKey: 'p', relativeDir: 'src', paths: ['C:\\a.png'], withoutPath: 1, origin: 'drop' }],
      ['damocles:shell:files:pick-copy-in', folder],
      ['damocles:shell:files:drop-row', { from: entries, toDir: folder, copy: true }],
      [SHELL_CHANNELS.filesClipboardSet, { op: 'cut', refs: entries }],
      [SHELL_CHANNELS.filesClipboardClear, {}],
      ['damocles:shell:files:paste', { toDir: folder }],
      ['damocles:shell:files:download', entries],
      ['damocles:shell:files:transfer-cancel', { transferId: 7 }],
    ]);
    expect(Object.keys((H.invoked[2]![1] as { from: { relativePaths: string[] } }).from.relativePaths)).toEqual(['0', '1']);
    expect(Object.keys((H.invoked[3]![1] as { refs: { relativePaths: string[] } }).refs.relativePaths)).toEqual(['0', '1']);
  });

  it('sends a Files delete as a plain copy of its project and paths only, on its own channel', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    const relativePaths = Object.assign(['src', 'README.md'], { extra: 1 });
    await api.deleteFiles({ projectKey: 'p', relativePaths, extra: 1 } as never);
    expect(H.invoked).toEqual([['damocles:shell:files:delete-many', { projectKey: 'p', relativePaths: ['src', 'README.md'] }]]);
    const sent = (H.invoked[0]![1] as { relativePaths: string[] }).relativePaths;
    expect(sent).not.toBe(relativePaths);
    expect(Object.keys(sent)).toEqual(['0', '1']);
  });

  it('sends a Files mention, copy path and download as plain copies of their project and paths only, each on its own channel', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    const relativePaths = Object.assign(['src/a.ts', 'README.md'], { extra: 1 });
    const files = { projectKey: 'p', relativePaths, extra: 1 } as never;
    await api.mentionFiles(files);
    await api.copyFilePaths(files, true);
    await api.downloadFiles(files);
    const refs = { projectKey: 'p', relativePaths: ['src/a.ts', 'README.md'] };
    expect(H.invoked).toEqual([
      ['damocles:shell:files:mention', refs],
      ['damocles:shell:files:copy-path', { refs, relative: true }],
      ['damocles:shell:files:download', refs],
    ]);
    const sent = H.invoked.map(([, payload]) => (payload as { relativePaths?: string[]; refs?: { relativePaths: string[] } })).map((payload) => payload.relativePaths ?? payload.refs!.relativePaths);
    for (const paths of sent) {
      expect(paths).not.toBe(relativePaths);
      expect(Object.keys(paths)).toEqual(['0', '1']);
    }
  });

  it('invokes the theme banners with one empty object each, the shape main reads on those channels', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.invoked.length = 0;
    await api.useMyTheme();
    await api.keepThemeChanges();
    await api.revertThemeChanges();
    await api.stopShowingProposal();
    expect(H.invoked).toEqual([
      [SHELL_CHANNELS.useMyTheme, {}],
      [SHELL_CHANNELS.keepThemeChanges, {}],
      [SHELL_CHANNELS.revertThemeChanges, {}],
      [SHELL_CHANNELS.stopShowingProposal, {}],
    ]);
  });

  it('sends a collapsed Files folder as its own fields only', async () => {
    await import('../shell');
    const api = H.exposed!;
    H.sent.length = 0;
    api.filesCollapsed({ projectKey: 'p', relativePath: 'linked/sub', extra: 1 } as never);
    expect(H.sent).toEqual([[SHELL_CHANNELS.filesCollapsed, { projectKey: 'p', relativePath: 'linked/sub' }]]);
  });
  it("applies each theme main sends, tells the page its revision, and sends the page's acknowledgement as a number", async () => {
    await import('../shell');
    const api = H.exposed!;
    const heard: number[] = [];
    const stop = api.onThemeRevision((revision) => heard.push(revision));
    const theme = H.handlers.get(SHELL_CHANNELS.theme)!;
    theme({}, { kind: 'dark', css: 'a', reducedMotion: false, revision: 4 });
    theme({}, { kind: 'dark', css: 'b', reducedMotion: false });
    expect(H.applied).toHaveLength(2);
    expect(heard).toEqual([4]);
    stop();
    theme({}, { kind: 'dark', css: 'c', reducedMotion: false, revision: 5 });
    expect(heard).toEqual([4]);
    H.sent.length = 0;
    api.reportThemeApplied(5);
    api.reportThemeApplied('6' as never);
    expect(H.sent).toEqual([[SHELL_CHANNELS.themeApplied, 5], [SHELL_CHANNELS.themeApplied, 6]]);
  });
});

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ WebContentsView: vi.fn(), nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() }, protocol: {}, ipcMain: { handle: vi.fn(), on: vi.fn() } }));

import { OVERLAY_CHANNELS, type OverlayRequest } from '../../preload/overlay-channels';
import { focusClosesCommitFlyout, registerCommitFlyoutChannels, type CommitFlyoutActions, type CommitFlyoutOverlay } from '../commit-flyout-channels';

const HASH = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

const CARD: Extract<OverlayRequest, { kind: 'commitFlyout' }> = {
  kind: 'commitFlyout',
  repoId: 'repo-1',
  hash: HASH,
  anchor: { sidebar: { x: 0, y: 40, width: 300, height: 600 }, row: { x: 0, y: 200, width: 300, height: 26 }, dock: { x: 0, y: 400, width: 300, height: 240 }, top: 40, viewport: { width: 960, height: 640 } },
  view: {
    commit: { hash: HASH, parents: [], author: 'Ada', email: 'ada@example.com', authorDate: 1, subject: 'Fix login', refs: [] },
    details: {
      state: 'ready',
      details: { hash: HASH, parents: [], message: 'Fix login\n\nCloses #12, see group/app!7.', messageTruncated: false, author: 'Ada', email: 'ada@example.com', authorDate: 1, files: [{ path: 'src/login.ts', status: 'M', insertions: 3, deletions: 1 }], filesTruncated: false },
    },
    status: { status: 'ready', pipeline: { id: 77, number: 12, state: 'passed', serverName: 'GitLab', kind: 'gitlab' } },
    merged: { kind: 'mergeRequest', number: 4, serverName: 'GitLab' },
    forgeKind: 'gitlab',
  },
};

// what OverlayHost.handleWhileOpen answers, as a value, for a call isOpen turns away
const CLOSED = { ok: false, reason: 'closed' };

function setup(card: Extract<OverlayRequest, { kind: 'commitFlyout' }> | undefined = CARD) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const overlay: CommitFlyoutOverlay = {
    handleWhileOpen: (channel, isOpen, handler) => {
      handlers.set(channel, (...args: unknown[]) => (isOpen(...args) ? handler(...args) : CLOSED));
    },
    isOpen: () => card !== undefined,
    openCommitFlyout: () => card,
    placeCommitFlyout: vi.fn(),
    leaveCommitFlyout: vi.fn(() => true),
  };
  const actions = {
    run: vi.fn(async () => undefined),
    copy: vi.fn(async () => undefined),
    openOnServer: vi.fn(async () => 'GitLab'),
    openReference: vi.fn(async () => undefined),
    retryStatus: vi.fn(),
    left: vi.fn(),
  } satisfies CommitFlyoutActions;
  registerCommitFlyoutChannels(overlay, actions);
  const call = (channel: string, payload: unknown): Promise<unknown> => (async () => handlers.get(channel)!(payload))();
  return { overlay, actions, call };
}

const target = { repoId: 'repo-1', hash: HASH };

describe('the commit card\'s channels', () => {
  it('runs the Graph commit menu\'s own actions on the commit the card shows', async () => {
    const { actions, overlay, call } = setup();
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'openChanges' });
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'addToChat' });
    expect(actions.run.mock.calls).toEqual([[{ op: 'openCommit', repoId: 'repo-1', commit: HASH }], [{ op: 'addCommitToChat', repoId: 'repo-1', commit: HASH }]]);
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'copyMessage' });
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'copyHash' });
    expect(actions.copy.mock.calls).toEqual([[{ repoId: 'repo-1', kind: 'commitMessage', value: HASH }], [{ repoId: 'repo-1', kind: 'commitId', value: HASH }]]);
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'openMerged' });
    expect(actions.openReference).toHaveBeenCalledWith('repo-1', { sigil: '!', number: 4 });
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'retryStatus' });
    expect(actions.retryStatus).toHaveBeenCalledWith(target);
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'leaveBackward' });
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'leaveForward' });
    expect(overlay.leaveCommitFlyout).toHaveBeenCalledTimes(2);
    expect(actions.left.mock.calls).toEqual([[{ ...target, direction: 'backward' }], [{ ...target, direction: 'forward' }]]);
    // a card that no longer holds focus moves nothing, so the shell is told nothing
    vi.mocked(overlay.leaveCommitFlyout).mockReturnValueOnce(false);
    await call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'leaveForward' });
    expect(actions.left).toHaveBeenCalledTimes(2);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, target)).resolves.toBe('GitLab');
    expect(actions.openOnServer).toHaveBeenCalledWith('repo-1', { pipelineId: 77 });
  });

  // GitHub's commit status is every check of the commit, which its checks page shows
  it('opens a GitHub commit\'s checks by its sha', async () => {
    const github = { ...CARD, view: { ...CARD.view, status: { status: 'ready' as const, pipeline: { id: 0, number: 0, state: 'failed' as const, serverName: 'GitHub', kind: 'github' as const } } } };
    const { actions, call } = setup(github);
    await call(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, target);
    expect(actions.openOnServer).toHaveBeenCalledWith('repo-1', { sha: HASH });
  });

  // key-repeat ArrowDown replaces the card under the page's place and clicks: a routine race, not a failure
  it('answers closed for a call naming another repository or commit than the open card\'s, and refuses one with fields of its own', async () => {
    const { actions, overlay, call } = setup();
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { repoId: 'repo-1', hash: OTHER, action: 'copyHash' })).resolves.toEqual(CLOSED);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { repoId: 'repo-2', hash: HASH, action: 'copyHash' })).resolves.toEqual(CLOSED);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, { repoId: 'repo-1', hash: OTHER })).resolves.toEqual(CLOSED);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutPlace, { repoId: 'repo-1', hash: OTHER, rect: { x: 308, y: 188, width: 400, height: 300 } })).resolves.toEqual(CLOSED);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'copyHash', extra: 1 })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'checkout' })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { repoId: 'repo-1', hash: OTHER, action: 'copyHash', extra: 1 })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, 'copyHash')).rejects.toThrow('Malformed');
    expect(actions.copy).not.toHaveBeenCalled();
    expect(actions.openOnServer).not.toHaveBeenCalled();
    expect(overlay.placeCommitFlyout).not.toHaveBeenCalled();
  });

  // core and main cut a long message, which can turn #1234 into #12
  it('links no reference that runs into the end of a cut message', async () => {
    const ready = CARD.view.details as Extract<typeof CARD.view.details, { state: 'ready' }>;
    const cut = { ...CARD, view: { ...CARD.view, details: { state: 'ready' as const, details: { ...ready.details, message: 'Fix login, see #7 and #12', messageTruncated: true } } } };
    const { actions, call } = setup(cut);
    await call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '#', number: 7 } });
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '#', number: 12 } })).rejects.toThrow('does not link');
    expect(actions.openReference.mock.calls).toEqual([['repo-1', { sigil: '#', number: 7 }]]);
  });

  it('opens only a file the card lists, and only a reference its message links', async () => {
    const { actions, call } = setup();
    await call(OVERLAY_CHANNELS.commitFlyoutOpenFile, { ...target, path: 'src/login.ts' });
    expect(actions.run).toHaveBeenCalledWith({ op: 'openCommit', repoId: 'repo-1', commit: HASH, path: 'src/login.ts' });
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenFile, { ...target, path: 'src/other.ts' })).rejects.toThrow('does not list');
    await call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '#', number: 12 } });
    await call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '!', number: 7, path: 'group/app' } });
    expect(actions.openReference.mock.calls).toEqual([['repo-1', { sigil: '#', number: 12 }], ['repo-1', { sigil: '!', number: 7, path: 'group/app' }]]);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '#', number: 13 } })).rejects.toThrow('does not link');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '!', number: 7 } })).rejects.toThrow('does not link');
  });

  it('links nothing and opens no pipeline or merge request while the card shows none', async () => {
    const plain = { ...CARD, view: { commit: CARD.view.commit, details: CARD.view.details, status: null, merged: null } };
    const { actions, call } = setup(plain);
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenReference, { ...target, reference: { sigil: '#', number: 12 } })).rejects.toThrow('does not link');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutOpenPipeline, target)).rejects.toThrow('shows no pipeline');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutAction, { ...target, action: 'openMerged' })).rejects.toThrow('shows no merge request');
    const loading = { ...CARD, view: { ...CARD.view, details: { state: 'loading' as const } } };
    await expect(setup(loading).call(OVERLAY_CHANNELS.commitFlyoutOpenFile, { ...target, path: 'src/login.ts' })).rejects.toThrow('does not list');
    expect(actions.openReference).not.toHaveBeenCalled();
  });

  it('places the card at a well-formed rect only', async () => {
    const { overlay, call } = setup();
    await call(OVERLAY_CHANNELS.commitFlyoutPlace, { ...target, rect: { x: 308, y: 188, width: 400, height: 300 } });
    expect(overlay.placeCommitFlyout).toHaveBeenCalledWith({ x: 308, y: 188, width: 400, height: 300 });
    await expect(call(OVERLAY_CHANNELS.commitFlyoutPlace, { ...target, rect: { x: -1, y: 0, width: 10, height: 10 } })).rejects.toThrow('Malformed');
    await expect(call(OVERLAY_CHANNELS.commitFlyoutPlace, { ...target, rect: { x: 0, y: 0, width: Number.NaN, height: 10 } })).rejects.toThrow('Malformed');
    expect(overlay.placeCommitFlyout).toHaveBeenCalledTimes(1);
  });

  // the panel's bounds decide what of the window the overlay takes input over
  it('places the card only inside its viewport, over the sidebar or beside it, never wider than that', async () => {
    const { overlay, call } = setup();
    await call(OVERLAY_CHANNELS.commitFlyoutPlace, { ...target, rect: { x: 8, y: 200, width: 284, height: 192 } });
    expect(overlay.placeCommitFlyout).toHaveBeenLastCalledWith({ x: 8, y: 200, width: 284, height: 192 });
    for (const rect of [{ x: 0, y: 0, width: 960, height: 640 }, { x: 200, y: 100, width: 300, height: 200 }, { x: 308, y: 400, width: 400, height: 300 }, { x: 700, y: 100, width: 300, height: 200 }]) {
      await expect(call(OVERLAY_CHANNELS.commitFlyoutPlace, { ...target, rect }), JSON.stringify(rect)).rejects.toThrow('outside the card\'s frame');
    }
    expect(overlay.placeCommitFlyout).toHaveBeenCalledTimes(1);
  });
});

describe('the commit card and focus', () => {
  const shell = { name: 'shell' };
  const overlay = { name: 'overlay' };
  const chat = { name: 'chat' };
  const editorTab = { name: 'editor tab' };
  const toast = { name: 'toast window' };
  const views = new Set([overlay, chat, editorTab]);
  const targets = { shell, overlay, isWindowView: (contents: { name: string }) => views.has(contents) };

  it('closes when a chat or another view of the window takes focus', () => {
    expect(focusClosesCommitFlyout(chat, targets)).toBe(true);
    expect(focusClosesCommitFlyout(editorTab, targets)).toBe(true);
  });

  it('stays while focus moves to the card\'s overlay, the shell page or a page outside the window', () => {
    expect(focusClosesCommitFlyout(overlay, targets)).toBe(false);
    expect(focusClosesCommitFlyout(shell, targets)).toBe(false);
    expect(focusClosesCommitFlyout(toast, targets)).toBe(false);
  });

  it('stays when the shell page is listed among the window\'s views', () => {
    expect(focusClosesCommitFlyout(shell, { ...targets, isWindowView: () => true })).toBe(false);
  });
});

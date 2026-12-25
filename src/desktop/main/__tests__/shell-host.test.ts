import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ipc = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, listener: (event: unknown, ...args: unknown[]) => void) => ipc.listeners.set(channel, listener),
    handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => ipc.handlers.set(channel, handler),
    removeHandler: (channel: string) => ipc.handlers.delete(channel),
    removeListener: (channel: string) => ipc.listeners.delete(channel),
  },
  WebContentsView: vi.fn(),
  nativeTheme: { shouldUseDarkColors: true, on: vi.fn(), off: vi.fn() },
  protocol: {},
}));

import { MAX_COPY_IN_PATH_LENGTH, MAX_COPY_IN_PATHS, MAX_EDITOR_LINK_CHARS, MAX_EDITOR_TAB_INDEX, MAX_EDITOR_TEXT_CHARS, MAX_FORMAT_ERROR_CHARS, MAX_ID_LENGTH, MAX_STAR_GROUP_ID_LENGTH, MAX_STAR_GROUP_NAME_CHARS, MAX_STARRED_CHATS, SHELL_CHANNELS, type ShellChatList, type ShellState } from '../../preload/shell-channels';
import { DEFAULT_SHELL_LAYOUT } from '../window-layout-store';
import { MAX_PROJECT_KEY_LENGTH, parseRootKey, rootKey } from '../../preload/folder-root';
import { MAX_FILE_DRAG_CHARS, MAX_FILE_DRAG_PATHS, parseFileDragPayload, serializeFileDragPayload } from '../../../shared/file-drag';
import { SHELL_PAGE_URL, resolveAppRequest } from '../protocol';
import { ShellHost, parseViewerAction, browserPageAreaToDip, chatName, chatTag, contentBoundsToDip, isShellId, MAX_COPY_IN_REQUEST_CHARS, MAX_COPY_IN_REQUEST_PATHS, parseFileRefs, parseFilesClipboardSet, parseFilesCopyIn, parseFilesDropRow, parseSelectChatOptions, parseTerminalCreate, reportFailure, shellHtml, shellPoint, type ShellActions } from '../shell';
import { MAX_TERMINAL_ATTACHMENT_CHARS, MAX_TERMINAL_ATTACHMENT_OMITTED_LINES } from '../../preload/terminal-attachment-cap';
import {
  MAX_TERMINAL_GROUP_PANES,
  MAX_TERMINAL_INPUT_CHARS,
  MAX_TERMINAL_LINK_PATH_LENGTH,
  MAX_TERMINAL_LINK_PATHS,
  MAX_TERMINAL_LINK_POSITION,
  MAX_TERMINAL_NAME_LENGTH,
  MAX_TERMINAL_WEB_LINK_CHARS,
  TERMINAL_CHANNELS,
  isTerminalPasteChord,
} from '../../preload/terminal-channels';
import { MAX_SCM_ID_LENGTH, SCM_CHANNELS } from '../../preload/scm-channels';
import { REVIEW_CHANNELS } from '../../preload/review-channels';
import { PASTE_CHORD_CASES } from './paste-chords';
import { isPanelSender } from '../views';

describe('shell page', () => {
  it('is served in memory at the exact shell URL', () => {
    expect(SHELL_PAGE_URL).toBe('app://damocles/shell/index.html');
    expect(resolveAppRequest(SHELL_PAGE_URL, process.cwd())).toEqual({ kind: 'shell' });
    expect(resolveAppRequest('app://damocles/shell/other.html', process.cwd())).toBeUndefined();
  });

  it('locks script-src to a fresh nonce and allows no inline script or remote origin', () => {
    const first = shellHtml({ kind: 'dark', css: ':root{--d-text:#ccc}', trustedCss: '[data-trusted]{--d-text:#ccc}', reducedMotion: false, fileIconTheme: 'material' }, 'en');
    const second = shellHtml({ kind: 'light', css: '', trustedCss: '', reducedMotion: true, fileIconTheme: 'minimal' }, 'el');
    const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(first)?.[1] ?? '';
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeDefined();
    // worker-src: Monaco's module workers from the built shell assets only, never blob: or another origin; media-src: a video
    // wallpaper's blob from app:// only
    expect(csp).toBe(`default-src 'none'; style-src app://damocles 'unsafe-inline'; script-src 'nonce-${nonce}'; worker-src app://damocles/desktop-shell/assets/; font-src app://damocles; img-src app://damocles data:; media-src app://damocles; base-uri 'none'; form-action 'none';`);
    expect(first).toContain(`<script nonce="${nonce}" type="module" src="app://damocles/desktop-shell/assets/index.js"></script>`);
    expect(first).toContain('<body class="vscode-dark"');
    expect(first).toContain('<style id="damocles-host-theme">:root{--d-text:#ccc}</style>');
    expect(first).toContain('<html lang="en" data-file-icon-theme="material">');
    expect(second).toContain('<body class="vscode-light"');
    expect(second).toContain('<html lang="el" data-reduced-motion data-file-icon-theme="minimal">');
    expect(second).not.toContain(`'nonce-${nonce}'`);
  });

  it('accepts IPC only from the window page main frame on the shell URL', () => {
    const own = { id: 1 };
    expect(isPanelSender({ sender: own, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, own, SHELL_PAGE_URL)).toBe(true);
    expect(isPanelSender({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, own, SHELL_PAGE_URL)).toBe(false);
    expect(isPanelSender({ sender: own, senderFrame: { url: `${SHELL_PAGE_URL}#x`, parent: null } }, own, SHELL_PAGE_URL)).toBe(false);
    expect(isPanelSender({ sender: own, senderFrame: { url: SHELL_PAGE_URL, parent: {} } }, own, SHELL_PAGE_URL)).toBe(false);
  });
});

describe('shell argument validation', () => {
  it('accepts bounded non-empty ids only', () => {
    expect(isShellId('host-1')).toBe(true);
    expect(isShellId('')).toBe(false);
    expect(isShellId('x'.repeat(MAX_ID_LENGTH + 1))).toBe(false);
    expect(isShellId(3)).toBe(false);
    expect(isShellId({ toString: () => 'a' })).toBe(false);
  });

  it('takes the root key of a worktree of the longest project key wherever a root key is bounded', () => {
    const key = rootKey({ projectKey: 'x'.repeat(MAX_PROJECT_KEY_LENGTH), worktreeId: 'abcd1234' });
    expect(parseRootKey(key)).toEqual({ projectKey: 'x'.repeat(MAX_PROJECT_KEY_LENGTH), worktreeId: 'abcd1234' });
    expect(isShellId(key)).toBe(true);
    expect(key.length).toBeLessThanOrEqual(MAX_SCM_ID_LENGTH);
    expect(parseFileDragPayload(serializeFileDragPayload({ projectKey: key, relativePaths: ['a.ts'] }))).toEqual({ projectKey: key, relativePaths: ['a.ts'] });
  });

  it('bounds a file drag\'s DataTransfer string within one shell request\'s characters, so a parsed drag always fits a row drop', () => {
    expect(MAX_FILE_DRAG_CHARS).toBeLessThanOrEqual(MAX_COPY_IN_REQUEST_CHARS);
    expect(MAX_FILE_DRAG_PATHS).toBeLessThanOrEqual(MAX_COPY_IN_REQUEST_PATHS);
  });

  it('trims a chat name and accepts 1 to 200 characters', () => {
    expect(chatName('  Fix the bug ')).toBe('Fix the bug');
    expect(chatName('x'.repeat(200))).toBe('x'.repeat(200));
    expect(chatName('x'.repeat(201))).toBeUndefined();
    expect(chatName('   ')).toBeUndefined();
    expect(chatName(5)).toBeUndefined();
  });

  it('trims a tag, accepts 1 to 50 characters and null to remove it', () => {
    expect(chatTag(' bug ')).toBe('bug');
    expect(chatTag(null)).toBeNull();
    expect(chatTag('x'.repeat(51))).toBeUndefined();
    expect(chatTag('')).toBeUndefined();
    expect(chatTag(undefined)).toBeUndefined();
  });

  it('accepts a finite in-range menu anchor only', () => {
    expect(shellPoint({ x: 4, y: 8 })).toEqual({ x: 4, y: 8 });
    expect(shellPoint({ x: -1, y: 8 })).toBeUndefined();
    expect(shellPoint({ x: Number.NaN, y: 8 })).toBeUndefined();
    expect(shellPoint({ x: 1e9, y: 8 })).toBeUndefined();
    expect(shellPoint(null)).toBeUndefined();
  });

  it('scales a browser page area and its corner radius by the zoom factor, and refuses a radius out of bounds', () => {
    expect(browserPageAreaToDip({ x: 100, y: 40, width: 300, height: 200, radius: 9 }, 1.5)).toEqual({ bounds: { x: 150, y: 60, width: 450, height: 300 }, radius: 14 });
    expect(browserPageAreaToDip({ x: 100, y: 40, width: 300, height: 200, radius: 0 }, 1)).toEqual({ bounds: { x: 100, y: 40, width: 300, height: 200 }, radius: 0 });
    for (const radius of [-1, Number.NaN, Number.POSITIVE_INFINITY, 65, '9', undefined]) expect(browserPageAreaToDip({ x: 0, y: 0, width: 10, height: 10, radius }, 1)).toBeUndefined();
    expect(browserPageAreaToDip({ x: -1, y: 0, width: 10, height: 10, radius: 9 }, 1)).toBeUndefined();
  });

  it('scales CSS bounds by the zoom factor and rounds the far edge outward', () => {
    expect(contentBoundsToDip({ x: 240, y: 36, width: 960, height: 784 }, 1)).toEqual({ x: 240, y: 36, width: 960, height: 784 });
    expect(contentBoundsToDip({ x: 100.4, y: 10.6, width: 200.3, height: 50 }, 1.25)).toEqual({ x: 126, y: 13, width: 250, height: 63 });
  });

  it.each([
    null,
    'x',
    { x: 0, y: 0, width: 10 },
    { x: -1, y: 0, width: 10, height: 10 },
    { x: 0, y: 0, width: Number.NaN, height: 10 },
    { x: 0, y: 0, width: Number.POSITIVE_INFINITY, height: 10 },
    { x: 0, y: 0, width: 1e9, height: 10 },
    { x: '0', y: 0, width: 10, height: 10 },
  ])('rejects malformed bounds %j', (raw) => {
    expect(contentBoundsToDip(raw, 1)).toBeUndefined();
  });
});

describe('ShellHost', () => {
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: { url: SHELL_PAGE_URL, parent: null },
    loadURL: vi.fn(async () => undefined),
    getZoomFactor: () => 1.5,
    isFocused: () => false,
    isDestroyed: () => false,
    isCrashed: () => false,
    send: vi.fn(),
  });
  const window = { webContents: contents, isDestroyed: () => false } as never;
  let actions: ShellActions;
  let lines: string[];
  let gaveUp: number;

  beforeEach(() => {
    ipc.handlers.clear();
    ipc.listeners.clear();
    contents.removeAllListeners();
    contents.loadURL.mockClear();
    lines = [];
    gaveUp = 0;
    actions = {
      selectChat: vi.fn(async () => ({ ok: true })),
      newChat: vi.fn(async () => { throw new Error('no session'); }),
      renameChat: vi.fn(async () => ({ ok: true })),
      tagChat: vi.fn(async () => ({ ok: true })),
      setTagColor: vi.fn(async () => {}),
      setWorktreeOrder: vi.fn(async () => true),
      setStarred: vi.fn(async () => {}),
      editStarred: vi.fn(async () => ({ saved: true })),
      searchChats: vi.fn(async () => ({ projectKey: 'p', chats: [], tags: [], worktrees: [], projectFolder: { counts: { needsYou: 0, running: 0 } } })),
      requestOverlay: vi.fn(async () => ({ kind: 'dismissed' })),
      openAppMenu: vi.fn(),
      setContentBounds: vi.fn(),
      setThemeDockBounds: vi.fn(),
      setPageMotion: vi.fn(),
      setTimeZone: vi.fn(),
      endThemeDockPeek: vi.fn(),
      useMyTheme: vi.fn(),
      privateHomeAction: vi.fn(async () => undefined),
      keepThemeChanges: vi.fn(async () => undefined),
      revertThemeChanges: vi.fn(async () => undefined),
      stopShowingProposal: vi.fn(async () => undefined),
      projectLook: vi.fn(async () => ({ kind: 'cancelled' })),
      revokeScreenshotGrant: vi.fn(async () => undefined),
      dismissScreenshotNotice: vi.fn(),
      holdScreenshotNotice: vi.fn(),
      themeApplied: vi.fn(),
      documentGone: vi.fn(),
      rendererGone: vi.fn(),
      setSidebarLayout: vi.fn(),
      setGridSizes: vi.fn(),
      saveViewState: vi.fn(),
      setFocusedPart: vi.fn(),
      windowControl: vi.fn(),
      showSidebar: vi.fn(),
      toggleSidebar: vi.fn(),
      terminal: { shellLoaded: vi.fn(), setInputFocused: vi.fn() },
      editor: { setFocusOverlay: vi.fn() },
      design: { shellLoaded: vi.fn() },
    } as unknown as ShellActions;
  });

  const host = (): ShellHost => new ShellHost(window, actions, (line) => lines.push(line), () => { gaveUp++; });
  const own = { sender: contents, senderFrame: contents.mainFrame };

  it('rejects a call from any webContents but the window page, and runs it for the page', async () => {
    host();
    const foreign = { sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } };
    const selectChat = ipc.handlers.get(SHELL_CHANNELS.chatsSelect)!;
    await expect(selectChat(foreign, 's-1')).rejects.toThrow('Rejected');
    await expect(selectChat({ sender: contents, senderFrame: { url: SHELL_PAGE_URL, parent: {} } }, 's-1')).rejects.toThrow('Rejected');
    ipc.listeners.get(SHELL_CHANNELS.contentBounds)!(foreign, { x: 0, y: 0, width: 10, height: 10 });
    expect(actions.selectChat).not.toHaveBeenCalled();
    expect(actions.setContentBounds).not.toHaveBeenCalled();

    await selectChat(own, 's-1');
    expect(actions.selectChat).toHaveBeenCalledWith('s-1');
    expect(lines.filter((line) => line.startsWith('[shell] rejected'))).toHaveLength(3);
  });

  it('selects a chat focused unless the shell asks for exactly { focus: false }', async () => {
    expect(parseSelectChatOptions({ focus: false })).toEqual({ focus: false });
    expect(parseSelectChatOptions({ focus: true })).toEqual({ focus: true });
    for (const raw of [undefined, null, {}, { focus: 'no' }, { focus: false, extra: 1 }, [false]]) expect(parseSelectChatOptions(raw)).toBeUndefined();
    host();
    const selectChat = (...args: unknown[]): Promise<unknown> => ipc.handlers.get(SHELL_CHANNELS.chatsSelect)!(own, ...args) as Promise<unknown>;
    await selectChat('s-1', { focus: false });
    expect(actions.selectChat).toHaveBeenLastCalledWith('s-1', { focus: false });
    await selectChat('s-2');
    expect(actions.selectChat).toHaveBeenLastCalledWith('s-2');
    await expect(selectChat('s-3', { focus: 0 })).rejects.toThrow('Malformed chat selection');
    await expect(selectChat('s-3', { focus: false }, 1)).rejects.toThrow('Malformed chat selection');
    expect(actions.selectChat).toHaveBeenCalledTimes(2);
  });

  // Covering or minimizing the window makes Chromium mark the page hidden; the page reports it, and main pauses moving wallpapers.
  it('passes the page\'s visibility and reduced motion to main from the window page only, refusing anything but two booleans', () => {
    host();
    const report = ipc.listeners.get(SHELL_CHANNELS.pageMotion)!;
    report({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, { visible: false, reducedMotion: false });
    report(own, { visible: 'hidden', reducedMotion: false });
    report(own, null);
    expect(actions.setPageMotion).not.toHaveBeenCalled();
    report(own, { visible: false, reducedMotion: true, extra: 1 });
    expect(actions.setPageMotion).toHaveBeenCalledWith({ visible: false, reducedMotion: true });
    expect(lines.filter((line) => line.includes('malformed page motion'))).toHaveLength(2);
  });

  // shell.ts logs every failed call's message, so no branch of the viewer action may put the password in one.
  it('passes a viewer action to main parsed, and no error or log line of any branch holds a password', async () => {
    const SENTINEL = 'SENTINEL-7f3a';
    const action = vi.fn(async (request: { tabId: string }) => {
      if (request.tabId === 'media') throw new Error('The tab has no PDF view to take the command');
      if (request.tabId === 'gone') throw new Error('Unknown viewer tab');
    });
    (actions as unknown as { viewer: unknown }).viewer = { action, setBounds: vi.fn() };
    host();
    const call = (raw: unknown): Promise<unknown> => ipc.handlers.get(SHELL_CHANNELS.viewerAction)!(own, raw) as Promise<unknown>;
    const password = { kind: 'password', password: SENTINEL };
    await call({ tabId: 't1', action: password });
    expect(action).toHaveBeenCalledWith({ tabId: 't1', action: password });
    expect(action.mock.calls[0]![0]).not.toBe(password);
    const errors: string[] = [];
    for (const raw of [
      { tabId: 't1', action: { kind: 'password', password: `${SENTINEL}${'x'.repeat(1024)}` } },
      { tabId: 't1', action: { kind: 'password', password: SENTINEL, extra: SENTINEL } },
      { tabId: 't1', action: { kind: 'password', password: SENTINEL }, extra: 1 },
      { tabId: 'media', action: password },
      { tabId: 'gone', action: password },
    ]) await call(raw).catch((err: Error) => errors.push(err.message));
    expect(errors).toEqual(['Malformed viewer action from the shell', 'Malformed viewer action from the shell', 'Malformed viewer action from the shell', 'The tab has no PDF view to take the command', 'Unknown viewer tab']);
    expect(action).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([errors, lines])).not.toContain(SENTINEL);
  });

  it.each([
    ['viewer', SHELL_CHANNELS.viewerBounds, 'malformed viewer bounds'],
    ['htmlPreview', SHELL_CHANNELS.htmlPreviewBounds, 'malformed HTML preview bounds'],
  ] as const)('places the %s view from the window page in DIPs, hides it on null, and logs and ignores a malformed area', (owner, channel, logged) => {
    const setBounds = vi.fn();
    (actions as unknown as Record<string, unknown>)[owner] = { action: vi.fn(), setBounds };
    host();
    const report = ipc.listeners.get(channel)!;
    report(own, { tabId: 't1', x: 100, y: 40, width: 300, height: 200, radius: 9 });
    expect(setBounds).toHaveBeenLastCalledWith({ tabId: 't1', bounds: { x: 150, y: 60, width: 450, height: 300 }, radius: 14 });
    report(own, null);
    expect(setBounds).toHaveBeenLastCalledWith(undefined);
    for (const raw of [{ tabId: 't1', x: 100, y: 40, width: 300, height: 200 }, { tabId: '', x: 0, y: 0, width: 1, height: 1, radius: 0 }, { tabId: 't1', x: 0, y: 0, width: 1, height: 1, radius: 0, extra: 1 }, undefined]) report(own, raw);
    report({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, { tabId: 't1', x: 0, y: 0, width: 1, height: 1, radius: 0 });
    expect(setBounds).toHaveBeenCalledTimes(2);
    expect(lines.filter((line) => line.includes(logged))).toHaveLength(4);
  });

  it('takes reload and each PDF command as a viewer action, and nothing else', () => {
    expect(parseViewerAction({ tabId: 't1', action: 'reload' })).toEqual({ tabId: 't1', action: 'reload' });
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'zoom', zoom: 'fit-page' } })).toEqual({ tabId: 't1', action: { kind: 'zoom', zoom: 'fit-page' } });
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'password', password: 'p'.repeat(1024) } })).toBeDefined();
    for (const raw of [{ tabId: 't1', action: { kind: 'password', password: 'p'.repeat(1025) } }, { tabId: 't1', action: { kind: 'pause' } }, { tabId: 't1', action: 'pause' }, { tabId: '', action: { kind: 'rotate' } }]) expect(parseViewerAction(raw), JSON.stringify(raw)).toBeUndefined();
  });

  it('takes Save a copy and its Cancel from the shell, never main\'s own copy or read-again commands', () => {
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'save-copy' } })).toEqual({ tabId: 't1', action: { kind: 'save-copy' } });
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'cancel-copy' } })).toEqual({ tabId: 't1', action: { kind: 'cancel-copy' } });
    const requestId = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
    for (const action of [{ kind: 'copy', requestId }, { kind: 'copy-cancel', requestId }, { kind: 'read-again' }, { kind: 'save-copy', path: 'C:\\x.pdf' }]) expect(parseViewerAction({ tabId: 't1', action }), JSON.stringify(action)).toBeUndefined();
  });

  it('takes Print and its Cancel from the shell, never main\'s own print command', () => {
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'print' } })).toEqual({ tabId: 't1', action: { kind: 'print' } });
    expect(parseViewerAction({ tabId: 't1', action: { kind: 'cancel-print' } })).toEqual({ tabId: 't1', action: { kind: 'cancel-print' } });
    const requestId = '0b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f';
    for (const action of [{ kind: 'print', requestId }, { kind: 'print', silent: true }, { kind: 'cancel-print', requestId }]) expect(parseViewerAction({ tabId: 't1', action }), JSON.stringify(action)).toBeUndefined();
  });

  // Main evaluates theme schedules in the zone the page's Intl resolves, which follows the OS.
  it('passes the page\'s time zone to main from the window page only, refusing a zone Intl does not know', () => {
    host();
    const report = ipc.listeners.get(SHELL_CHANNELS.timeZone)!;
    report({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, 'Europe/Athens');
    report(own, 'Mars/Olympus');
    report(own, { zone: 'Europe/Athens' });
    expect(actions.setTimeZone).not.toHaveBeenCalled();
    report(own, 'America/New_York');
    expect(actions.setTimeZone).toHaveBeenCalledWith('America/New_York');
    expect(lines.filter((line) => line.includes('time zone Intl does not know'))).toHaveLength(2);
  });

  const foreign = { sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } };

  it.each([
    ['useMyTheme', SHELL_CHANNELS.useMyTheme],
    ['keepThemeChanges', SHELL_CHANNELS.keepThemeChanges],
    ['revertThemeChanges', SHELL_CHANNELS.revertThemeChanges],
    ['stopShowingProposal', SHELL_CHANNELS.stopShowingProposal],
  ] as const)('runs %s for the window page only', async (action, channel) => {
    host();
    const call = ipc.handlers.get(channel)!;
    await expect(call(foreign)).rejects.toThrow('Rejected');
    expect(actions[action]).not.toHaveBeenCalled();
    await call(own);
    expect(actions[action]).toHaveBeenCalledOnce();
  });

  it('takes a theme acknowledgement from the window page only, as a non-negative safe integer', () => {
    host();
    const report = ipc.listeners.get(SHELL_CHANNELS.themeApplied)!;
    report(foreign, 3);
    for (const malformed of [-1, 1.5, '3', Number.MAX_SAFE_INTEGER + 1, null]) report(own, malformed);
    expect(actions.themeApplied).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.includes('malformed theme acknowledgement'))).toHaveLength(5);
    report(own, 0);
    report(own, 3);
    expect(vi.mocked(actions.themeApplied).mock.calls).toEqual([[0], [3]]);
  });

  it("passes a screenshot notice's Revoke and Dismiss on with the id alone, refusing any other shape", async () => {
    host();
    const revoke = ipc.handlers.get(SHELL_CHANNELS.revokeScreenshotGrant)!;
    const dismiss = ipc.handlers.get(SHELL_CHANNELS.dismissScreenshotNotice)!;
    await expect(revoke(foreign, { id: 'n-1' })).rejects.toThrow('Rejected');
    for (const malformed of [{ id: '' }, { id: 'x'.repeat(65) }, { id: 7 }, { id: 'n-1', extra: 1 }, 'n-1', null]) {
      await expect(revoke(own, malformed)).rejects.toThrow('Malformed screenshot notice id');
      await expect(dismiss(own, malformed)).rejects.toThrow('Malformed screenshot notice id');
    }
    expect(actions.revokeScreenshotGrant).not.toHaveBeenCalled();
    expect(actions.dismissScreenshotNotice).not.toHaveBeenCalled();
    await revoke(own, { id: 'n-1' });
    await dismiss(own, { id: 'x'.repeat(64) });
    expect(actions.revokeScreenshotGrant).toHaveBeenCalledWith('n-1');
    expect(actions.dismissScreenshotNotice).toHaveBeenCalledWith('x'.repeat(64));
  });

  it("passes a screenshot notice's pointer and focus holds on, logging and dropping any other shape", () => {
    host();
    const hold = ipc.listeners.get(SHELL_CHANNELS.holdScreenshotNotice)!;
    hold(foreign, { id: 'n-1', reason: 'pointer', held: true });
    const malformed = [{ id: '', reason: 'focus', held: true }, { id: 'x'.repeat(65), reason: 'focus', held: true }, { id: 'n-1', reason: 'window', held: true }, { id: 'n-1', reason: 'focus', held: 'yes' }, { id: 'n-1', reason: 'focus' }, { id: 'n-1', reason: 'focus', held: true, extra: 1 }, null];
    for (const raw of malformed) hold(own, raw);
    expect(actions.holdScreenshotNotice).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.includes('malformed screenshot notice hold'))).toHaveLength(malformed.length);
    hold(own, { id: 'n-1', reason: 'pointer', held: true });
    hold(own, { id: 'n-1', reason: 'focus', held: false });
    expect(vi.mocked(actions.holdScreenshotNotice).mock.calls).toEqual([['n-1', 'pointer', true], ['n-1', 'focus', false]]);
  });

  it("tells main the page's document is going when its main frame starts another document or its renderer ends", () => {
    host();
    contents.emit('did-start-navigation', { url: SHELL_PAGE_URL, isMainFrame: false, isSameDocument: false });
    contents.emit('did-start-navigation', { url: `${SHELL_PAGE_URL}#part`, isMainFrame: true, isSameDocument: true });
    expect(actions.documentGone).not.toHaveBeenCalled();
    contents.emit('did-start-navigation', { url: SHELL_PAGE_URL, isMainFrame: true, isSameDocument: false });
    expect(actions.documentGone).toHaveBeenCalledTimes(1);
    contents.emit('render-process-gone', {}, { reason: 'clean-exit' });
    expect(actions.documentGone).toHaveBeenCalledTimes(2);
  });

  it("opens a project's look for the window page only, refusing a key that is no id", async () => {
    host();
    const call = ipc.handlers.get(SHELL_CHANNELS.projectLook)!;
    await expect(call(foreign, 'c:/work/app')).rejects.toThrow('Rejected');
    await expect(call(own, 42)).rejects.toThrow('Malformed id');
    await expect(call(own, '')).rejects.toThrow('Malformed id');
    await expect(call(own, 'k'.repeat(MAX_ID_LENGTH + 1))).rejects.toThrow('Malformed id');
    expect(actions.projectLook).not.toHaveBeenCalled();
    expect(await call(own, 'c:/work/app')).toEqual({ kind: 'cancelled' });
    expect(actions.projectLook).toHaveBeenCalledWith('c:/work/app');
  });

  it("ends the theme editor's peek for the window page only, and only for false", async () => {
    host();
    const call = ipc.handlers.get(SHELL_CHANNELS.themeDockPeek)!;
    await expect(call(foreign, false)).rejects.toThrow('Rejected');
    await expect(call(own, true)).rejects.toThrow('Malformed peek');
    await expect(call(own, undefined)).rejects.toThrow('Malformed peek');
    expect(actions.endThemeDockPeek).not.toHaveBeenCalled();
    await call(own, false);
    expect(actions.endThemeDockPeek).toHaveBeenCalledOnce();
  });

  it("takes the theme editor dock's slot from the window page only, in DIPs at the page's zoom, and null as no slot", () => {
    host();
    const report = ipc.listeners.get(SHELL_CHANNELS.themeDockBounds)!;
    report(foreign, { x: 0, y: 0, width: 10, height: 10 });
    report(own, { x: 0, y: 0, width: 'wide', height: 10 });
    report(own, 'full');
    expect(actions.setThemeDockBounds).not.toHaveBeenCalled();
    expect(lines.filter((line) => line.includes('malformed theme dock bounds'))).toHaveLength(2);
    report(own, { x: 800, y: 40, width: 400, height: 600 });
    expect(actions.setThemeDockBounds).toHaveBeenLastCalledWith({ x: 1200, y: 60, width: 600, height: 900 });
    report(own, null);
    expect(actions.setThemeDockBounds).toHaveBeenLastCalledWith(undefined);
  });

  it('shows the sidebar for the page only, and never toggles it', async () => {
    host();
    const show = ipc.handlers.get(SHELL_CHANNELS.showSidebar)!;
    await expect(show({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } })).rejects.toThrow('Rejected');
    expect(actions.showSidebar).not.toHaveBeenCalled();
    await show(own);
    await show(own);
    expect(actions.showSidebar).toHaveBeenCalledTimes(2);
    expect(actions.toggleSidebar).not.toHaveBeenCalled();
  });

  it('type-checks and bounds every chat payload before it reaches main', async () => {
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => ipc.handlers.get(channel)!(own, ...args) as Promise<unknown>;
    await expect(call(SHELL_CHANNELS.chatsSelect, 'x'.repeat(MAX_ID_LENGTH + 1))).rejects.toThrow('Malformed id');
    await expect(call(SHELL_CHANNELS.chatsRename, 's-1', '   ')).rejects.toThrow('Malformed chat name');
    await expect(call(SHELL_CHANNELS.chatsTag, 's-1', 'x'.repeat(51))).rejects.toThrow('Malformed tag');
    for (const payload of [{ tag: 'docs', color: 'teal' }, { tag: ' docs', color: 'info' }, { tag: null, color: 'info' }, { tag: 'docs', color: '#ff000000' }, { tag: 'docs', color: '#FF0000FF' }, { tag: 'docs', color: 'info', extra: 1 }]) {
      await expect(call(SHELL_CHANNELS.chatsTagColor, payload)).rejects.toThrow('Malformed tag color');
    }
    await expect(call(SHELL_CHANNELS.chatsSearch, 'p', 'x'.repeat(201))).rejects.toThrow('Malformed search');
    await expect(call(SHELL_CHANNELS.overlayRequest, { kind: 'menu', anchor: { x: 0, y: 0, width: 1, height: 1 }, items: [{ kind: 'item', id: 'a', label: 'A', icon: 'skull' }] })).rejects.toThrow('Malformed overlay request');
    await expect(call(SHELL_CHANNELS.appMenu, { x: 'a', y: 0 })).rejects.toThrow('Malformed menu anchor');
    expect(actions.renameChat).not.toHaveBeenCalled();
    expect(actions.tagChat).not.toHaveBeenCalled();
    expect(actions.setTagColor).not.toHaveBeenCalled();
    expect(actions.requestOverlay).not.toHaveBeenCalled();

    await call(SHELL_CHANNELS.chatsRename, 's-1', '  New name ');
    await call(SHELL_CHANNELS.chatsTag, 's-1', null);
    await call(SHELL_CHANNELS.chatsTagColor, { tag: 'docs', color: '#00809a99' });
    expect(actions.setTagColor).toHaveBeenCalledWith('docs', '#00809a99');
    contents.emit('before-mouse-event', { preventDefault: vi.fn() }, { type: 'mouseUp', button: 'left', x: 1, y: 1, modifiers: [] });
    await call(SHELL_CHANNELS.appMenu, { x: 10, y: 20 });
    await call(SHELL_CHANNELS.overlayRequest, { kind: 'confirm', title: 'T', message: 'M', confirmLabel: 'OK', cancelLabel: 'No', danger: true, injected: 1 });
    expect(actions.renameChat).toHaveBeenCalledWith('s-1', 'New name');
    expect(actions.tagChat).toHaveBeenCalledWith('s-1', null);
    expect(actions.openAppMenu).toHaveBeenCalledWith({ x: 15, y: 30 });
    expect(actions.requestOverlay).toHaveBeenCalledWith({ kind: 'confirm', title: 'T', message: 'M', confirmLabel: 'OK', cancelLabel: 'No', danger: true }, contents);
  });

  it('takes a worktree group order only as a project key and at most 200 ids, dropping repeats, and answers whether main saved it', async () => {
    host();
    const order = ipc.handlers.get(SHELL_CHANNELS.chatsWorktreeOrder)!;
    // a structured clone keeps an array's holes
    const holed = Object.assign(new Array<unknown>(2), ['a']);
    for (const raw of [{ projectKey: 'p', order: 'a' }, { projectKey: '', order: [] }, { projectKey: 'p', order: [''] }, { projectKey: 'p', order: [1] }, { projectKey: 'p', order: holed }, { projectKey: 'p', order: Array.from({ length: 201 }, (_, index) => `w${index}`) }, { projectKey: 'p', order: [], extra: 1 }]) {
      await expect(order(own, raw)).rejects.toThrow('Malformed worktree group order');
    }
    expect(actions.setWorktreeOrder).not.toHaveBeenCalled();
    expect(await order(own, { projectKey: 'p', order: ['b', 'a', 'b'] })).toBe(true);
    vi.mocked(actions.setWorktreeOrder).mockResolvedValueOnce(false);
    expect(await order(own, { projectKey: 'p', order: ['a'] })).toBe(false);
    expect(vi.mocked(actions.setWorktreeOrder).mock.calls).toEqual([['p', ['b', 'a']], ['p', ['a']]]);
  });

  it('takes a star only as a chat id and a boolean, and a starred edit only as one of its kinds with exactly its ids', async () => {
    host();
    const star = ipc.handlers.get(SHELL_CHANNELS.chatsStar)!;
    const edit = ipc.handlers.get(SHELL_CHANNELS.chatsEditStarred)!;
    const edits = [
      { kind: 'move', chatId: 's-1', before: 's-2', groupId: null },
      { kind: 'move', chatId: 's-1', before: null, groupId: 'g' },
      { kind: 'moveGroup', groupId: 'g', before: null },
      { kind: 'newGroup', chatId: 's-1' },
      { kind: 'newGroup', chatId: 's-1', with: 's-2' },
      { kind: 'addToGroup', chatId: 's-1', groupId: 'g' },
      { kind: 'removeFromGroup', chatId: 's-1' },
      { kind: 'setCollapsed', groupId: 'g', collapsed: true },
      { kind: 'ungroup', groupId: 'g' },
      { kind: 'unstarGroup', groupId: 'g', chatIds: ['s-1'] },
      { kind: 'unstarGroup', groupId: 'g', chatIds: Array.from({ length: MAX_STARRED_CHATS }, (_, index) => `s-${index}`) },
      { kind: 'editGroup', groupId: 'g', name: '', color: 'info' },
      { kind: 'editGroup', groupId: 'g', name: 'x'.repeat(MAX_STAR_GROUP_NAME_CHARS), color: '#e0569cff' },
      { kind: 'ungroup', groupId: 'g'.repeat(MAX_STAR_GROUP_ID_LENGTH) },
    ];
    for (const raw of [{ chatId: 's-1', starred: 'yes' }, { chatId: '', starred: true }, { chatId: 'x'.repeat(MAX_ID_LENGTH + 1), starred: true }, { chatId: 's-1' }, { chatId: 's-1', starred: true, extra: 1 }, 's-1']) {
      await expect(star(own, raw)).rejects.toThrow('Malformed star');
    }
    for (const raw of [
      { kind: 'move', chatId: 's-1', before: null },
      { kind: 'move', chatId: '', before: null, groupId: null },
      { kind: 'move', chatId: 's-1', before: 3, groupId: null },
      { kind: 'move', chatId: 's-1', before: null, groupId: '' },
      { kind: 'move', chatId: 's-1', before: null, groupId: null, extra: 1 },
      { kind: 'moveGroup', groupId: 'g', before: undefined },
      { kind: 'newGroup', chatId: 'x'.repeat(MAX_ID_LENGTH + 1) },
      { kind: 'newGroup', chatId: 's-1', with: null },
      { kind: 'newGroup', chatId: 's-1', with: 's-2', groupId: 'g' },
      { kind: 'addToGroup', chatId: 's-1' },
      { kind: 'removeFromGroup', chatId: 7 },
      { kind: 'setCollapsed', groupId: 'g', collapsed: 'yes' },
      { kind: 'ungroup' },
      { kind: 'unstarGroup', groupId: 'g', chatId: 's-1' },
      { kind: 'unstarGroup', groupId: 'g' },
      { kind: 'unstarGroup', groupId: 'g', chatIds: [] },
      { kind: 'unstarGroup', groupId: 'g', chatIds: 's-1' },
      { kind: 'unstarGroup', groupId: 'g', chatIds: ['s-1', ''] },
      { kind: 'unstarGroup', groupId: 'g', chatIds: ['x'.repeat(MAX_ID_LENGTH + 1)] },
      // a hole, as a structured clone keeps it
      { kind: 'unstarGroup', groupId: 'g', chatIds: Object.assign(new Array<string>(2), { 1: 's-1' }) },
      { kind: 'unstarGroup', groupId: 'g', chatIds: Array.from({ length: MAX_STARRED_CHATS + 1 }, (_, index) => `s-${index}`) },
      { kind: 'rename', groupId: 'g' },
      { kind: 'editGroup', groupId: 'g', name: 'Auth' },
      { kind: 'editGroup', groupId: 'g', name: 'x'.repeat(MAX_STAR_GROUP_NAME_CHARS + 1), color: 'info' },
      { kind: 'editGroup', groupId: 'g', name: 7, color: 'info' },
      { kind: 'editGroup', groupId: 'g', name: 'Auth', color: 'teal' },
      { kind: 'editGroup', groupId: '', name: 'Auth', color: 'info' },
      { kind: 'editGroup', groupId: 'g', name: 'Auth', color: 'info', collapsed: true },
      ...(['move', 'moveGroup', 'addToGroup', 'setCollapsed', 'ungroup', 'unstarGroup', 'editGroup'] as const).map((kind) => ({ ...edits.find((each) => each.kind === kind), groupId: 'g'.repeat(MAX_STAR_GROUP_ID_LENGTH + 1) })),
      'move',
    ]) {
      await expect(edit(own, raw), JSON.stringify(raw)).rejects.toThrow('Malformed starred edit');
    }
    expect(actions.setStarred).not.toHaveBeenCalled();
    expect(actions.editStarred).not.toHaveBeenCalled();
    await star(own, { chatId: 's-1', starred: true });
    await star(own, { chatId: 's-1', starred: false });
    expect(vi.mocked(actions.setStarred).mock.calls).toEqual([['s-1', true], ['s-1', false]]);
    for (const each of edits) expect(await edit(own, each)).toEqual({ saved: true });
    expect(vi.mocked(actions.editStarred).mock.calls).toEqual(edits.map((each) => [each]));
  });

  it('runs only a known window control', async () => {
    host();
    const control = ipc.handlers.get(SHELL_CHANNELS.windowControl)!;
    await expect(control(own, 'quit')).rejects.toThrow('Unknown window control');
    await expect(control(own, 1)).rejects.toThrow('Unknown window control');
    expect(actions.windowControl).not.toHaveBeenCalled();
    await control(own, 'toggleMaximize');
    expect(actions.windowControl).toHaveBeenCalledWith('toggleMaximize');
  });

  it('accepts only the sender\'s own in-range layout fields and only the shell parts as focused part', () => {
    host();
    const { sidebarWidth, dock, scm, chatGrouping } = DEFAULT_SHELL_LAYOUT;
    ipc.listeners.get(SHELL_CHANNELS.sidebarLayout)!(own, { sidebarWidth: 100, scm }, null);
    ipc.listeners.get(SHELL_CHANNELS.sidebarLayout)!(own, { ...DEFAULT_SHELL_LAYOUT, chatGrouping: 'folder' }, null);
    // a dock that breaks a rule (here a hidden open tab) refuses the whole report
    ipc.listeners.get(SHELL_CHANNELS.sidebarLayout)!(own, { ...DEFAULT_SHELL_LAYOUT, dock: { ...dock, hidden: [dock.open] } }, null);
    // A whole layout reaches main as the sidebar's fields alone, so a stale copy of the grid or the visibility never lands.
    ipc.listeners.get(SHELL_CHANNELS.sidebarLayout)!(own, { ...DEFAULT_SHELL_LAYOUT, sidebarVisible: false }, null);
    ipc.listeners.get(SHELL_CHANNELS.gridSizes)!(own, { sideWidth: -1, bottomHeight: 230 }, null);
    ipc.listeners.get(SHELL_CHANNELS.gridSizes)!(own, { sideWidth: 640, bottomHeight: 300, slots: { main: 'terminal', side: 'chat', bottom: 'editor' } }, null);
    ipc.listeners.get(SHELL_CHANNELS.focusedPart)!(own, 'chat');
    ipc.listeners.get(SHELL_CHANNELS.focusedPart)!(own, 'sidebar');
    ipc.listeners.get(SHELL_CHANNELS.focusedPart)!(own, 'editor');
    ipc.listeners.get(SHELL_CHANNELS.focusedPart)!(own, null);
    expect(vi.mocked(actions.setSidebarLayout).mock.calls).toEqual([[{ sidebarWidth, dock, scm, chatGrouping }, null]]);
    expect(vi.mocked(actions.setGridSizes).mock.calls).toEqual([[{ sideWidth: 640, bottomHeight: 300 }, null]]);
    expect((actions.setFocusedPart as ReturnType<typeof vi.fn>).mock.calls).toEqual([['sidebar'], ['editor'], [null]]);
    expect(lines).toContain('[shell] ignoring a malformed sidebar layout');
    expect(lines).toContain('[shell] ignoring malformed grid sizes');
    expect(lines).toContain('[shell] ignoring a malformed focused part');
  });

  it('takes a view state save of one key only whole, each field by the layout file\'s own rules', () => {
    host();
    const send = ipc.listeners.get(SHELL_CHANNELS.viewStateSave)!;
    const repo = process.platform === 'win32' ? 'C:\\work\\repo' : '/work/repo';
    const search = { pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '', onlyOpenEditors: false, preserveCase: false, detailsOpen: false, viewMode: 'list', history: { query: ['x'], replace: [], include: [], exclude: [] }, replaceText: '' };
    const valid = [
      { kind: 'files', key: rootKey({ projectKey: 'p', worktreeId: 'abcd1234' }), revision: 0, state: { expanded: ['src', 'src/lib'], focused: 'src/a.ts', scrollRows: 3 } },
      { kind: 'search', key: 'p', revision: 0, state: search },
      { kind: 'repositories', key: 'p', revision: 2, rows: ['["group","","tags"]'] },
      { kind: 'folded', key: 'p', revision: 0, groups: ['project'] },
      { kind: 'graph', key: repo, revision: 1, choice: ['refs/heads/main'] },
      { kind: 'graph', key: repo, revision: 0, choice: 'all' },
    ];
    const malformed: unknown[] = [
      null,
      'files',
      { ...valid[1], extra: 1 },
      { kind: 'search', key: 'p', state: search },
      { ...valid[1], revision: -1 },
      { ...valid[1], revision: 1.5 },
      { ...valid[1], revision: '1' },
      { ...valid[1], kind: 'layout' },
      { kind: 'search', key: 'p', revision: 0, rows: [] },
      { ...valid[0], key: '' },
      { ...valid[0], state: { expanded: ['../up'], scrollRows: 0 } },
      { ...valid[0], state: { expanded: [], scrollRows: -1 } },
      { ...valid[1], key: 'p'.repeat(MAX_ID_LENGTH + 1) },
      { ...valid[1], state: { ...search, pattern: undefined } },
      { ...valid[2], rows: [''] },
      { ...valid[2], rows: 'row' },
      { ...valid[3], groups: [1] },
      { ...valid[3], groups: ['g'.repeat(MAX_ID_LENGTH + 1)] },
      { ...valid[4], key: 'relative/repo' },
      { ...valid[4], choice: [] },
      { ...valid[4], choice: ['main'] },
      { ...valid[4], choice: ['refs/heads/main', 'refs/heads/main'] },
    ];
    for (const save of [...malformed, ...valid]) send(own, save);
    expect(vi.mocked(actions.saveViewState).mock.calls).toEqual(valid.map((save) => [save]));
    expect(lines.filter((line) => line === '[shell] ignoring a malformed view state save')).toHaveLength(malformed.length);
  });

  it('takes a layout report only with no scope or exactly a project key and a chat id, refusing the whole report otherwise', () => {
    host();
    const sizes = { sideWidth: 640, bottomHeight: 300 };
    const longest = { projectKey: 'p'.repeat(MAX_ID_LENGTH), chatId: `new:${'1'.repeat(MAX_ID_LENGTH - 4)}` };
    for (const scope of [undefined, 'p', [], { projectKey: 'p' }, { projectKey: 'p', chatId: '' }, { projectKey: 1, chatId: 'a' }, { projectKey: 'p', chatId: 'x'.repeat(MAX_ID_LENGTH + 1) }, { projectKey: 'p', chatId: 'a', panelId: 'x' }]) {
      ipc.listeners.get(SHELL_CHANNELS.sidebarLayout)!(own, DEFAULT_SHELL_LAYOUT, scope);
      ipc.listeners.get(SHELL_CHANNELS.gridSizes)!(own, sizes, scope);
    }
    expect(actions.setSidebarLayout).not.toHaveBeenCalled();
    expect(actions.setGridSizes).not.toHaveBeenCalled();
    ipc.listeners.get(SHELL_CHANNELS.gridSizes)!(own, sizes, longest);
    ipc.listeners.get(SHELL_CHANNELS.gridSizes)!(own, sizes, { projectKey: 'p', chatId: 's-1' });
    expect(vi.mocked(actions.setGridSizes).mock.calls).toEqual([[sizes, longest], [sizes, { projectKey: 'p', chatId: 's-1' }]]);
    expect(lines.filter((line) => line === '[shell] ignoring a sidebar layout with a malformed scope')).toHaveLength(8);
    expect(lines.filter((line) => line === '[shell] ignoring grid sizes with a malformed scope')).toHaveLength(8);
    expect(lines).not.toContain('[shell] ignoring a malformed sidebar layout');
  });

  it('takes the remote host channels only with an issued host id and a bounded name, and passes them through', async () => {
    actions.renameHost = vi.fn(async () => ({ ok: true as const, name: 'prod' }));
    actions.openConnect = vi.fn(async () => undefined);
    actions.reconnectHost = vi.fn(async () => undefined);
    actions.signInHost = vi.fn(async () => undefined);
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(own, ...args));
    await expect(call(SHELL_CHANNELS.hostsRename, { hostId: 'h1', name: 'prod' })).resolves.toEqual({ ok: true, name: 'prod' });
    for (const raw of [{ hostId: '../x', name: 'a' }, { hostId: 'h1' }, { hostId: 'h1', name: 'a'.repeat(1000) }, { hostId: 'h1', name: 3 }, { hostId: 'h1', name: 'a', more: 1 }]) {
      await expect(call(SHELL_CHANNELS.hostsRename, raw)).rejects.toThrow('Malformed');
    }
    await call(SHELL_CHANNELS.connectOpen, {});
    expect(vi.mocked(actions.openConnect).mock.calls).toEqual([[]]);
    // a host's folders open only through hosts.openFolder, so connect.open names no host
    await expect(call(SHELL_CHANNELS.connectOpen, { hostId: 'h1' })).rejects.toThrow('Malformed');
    await expect(call(SHELL_CHANNELS.hostsReconnect, 'h1')).rejects.toThrow('Malformed');
    await call(SHELL_CHANNELS.hostsReconnect, { hostId: 'h1' });
    await call(SHELL_CHANNELS.hostsSignIn, { hostId: 'h1' });
    expect(actions.reconnectHost).toHaveBeenCalledWith('h1');
    expect(actions.signInHost).toHaveBeenCalledWith('h1');
  });

  it('takes only an action of the private folder banner', async () => {
    host();
    const call = (raw: unknown): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(SHELL_CHANNELS.privateHome)!(own, raw));
    for (const action of ['makePrivate', 'startFresh', 'tryAgain', 'dismiss']) await call({ action });
    expect(vi.mocked(actions.privateHomeAction).mock.calls.flat()).toEqual(['makePrivate', 'startFresh', 'tryAgain', 'dismiss']);
    for (const raw of [undefined, 'makePrivate', { action: 'check' }, { action: 'dismiss', folder: '/' }]) await expect(call(raw)).rejects.toThrow('Malformed');
  });

  it('opens the key replacement on every marked host main holds, or on one, never on a list the page sends', async () => {
    actions.replaceHostKeys = vi.fn(async () => undefined);
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(own, ...args));
    await call(SHELL_CHANNELS.hostsReplaceKeys, {});
    await call(SHELL_CHANNELS.hostsReplaceKeys, { hostId: 'h1' });
    expect(vi.mocked(actions.replaceHostKeys).mock.calls).toEqual([[undefined], ['h1']]);
    for (const raw of [{ hostIds: ['h1'] }, { hostId: '../x' }, 'h1', { hostId: 'h1', more: 1 }]) {
      await expect(call(SHELL_CHANNELS.hostsReplaceKeys, raw)).rejects.toThrow('Malformed');
    }
  });

  it('opens a host\'s folders and its card\'s rename only for a well-formed host id', async () => {
    actions.openHostFolder = vi.fn(async () => undefined);
    actions.renameHostOnCard = vi.fn(async () => undefined);
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(own, ...args));
    for (const channel of [SHELL_CHANNELS.hostsOpenFolder, SHELL_CHANNELS.hostsRenameOnCard]) {
      await call(channel, { hostId: 'h1' });
      for (const raw of ['h1', {}, { hostId: '' }, { hostId: '../x' }, { hostId: 'h1', folder: '/srv' }]) {
        await expect(call(channel, raw)).rejects.toThrow('Malformed');
      }
    }
    expect(vi.mocked(actions.openHostFolder).mock.calls).toEqual([['h1']]);
    expect(vi.mocked(actions.renameHostOnCard).mock.calls).toEqual([['h1']]);
  });

  it('opens a host\'s card only for a well-formed host id and an anchor inside the window\'s bounds', async () => {
    actions.showHostCard = vi.fn(async () => undefined);
    host();
    const call = (raw: unknown): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(SHELL_CHANNELS.hostsShowCard)!(own, raw));
    const anchor = { x: 10, y: 4, width: 80, height: 28 };
    await call({ hostId: 'h1', anchor });
    for (const raw of [{ hostId: 'h1' }, { hostId: '../x', anchor }, { hostId: 'h1', anchor: { ...anchor, x: -1 } }, { hostId: 'h1', anchor: { ...anchor, width: Number.NaN } }, { hostId: 'h1', anchor: { x: 1, y: 1 } }, { hostId: 'h1', anchor: { ...anchor, card: 'rename' } }, { hostId: 'h1', anchor, card: 'rename' }]) {
      await expect(call(raw)).rejects.toThrow('Malformed');
    }
    expect(vi.mocked(actions.showHostCard).mock.calls).toEqual([['h1', anchor]]);
  });

  it('passes Retry and Stop moving of a project\'s paused move to main only with a well-formed key', async () => {
    actions.retryRelocation = vi.fn(async () => undefined);
    actions.abandonRelocation = vi.fn(async () => undefined);
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(own, ...args));
    await call(SHELL_CHANNELS.abandonRelocation, 'p1');
    await call(SHELL_CHANNELS.retryRelocation, 'p1');
    for (const key of ['', 3, 'x'.repeat(MAX_ID_LENGTH + 1)]) await expect(call(SHELL_CHANNELS.abandonRelocation, key)).rejects.toThrow('Malformed');
    expect(vi.mocked(actions.abandonRelocation).mock.calls).toEqual([['p1']]);
    expect(vi.mocked(actions.retryRelocation).mock.calls).toEqual([['p1']]);
  });

  it('takes the project rail calls only well-formed, and hands main copies of the lists', async () => {
    actions.setProjectsView = vi.fn(async () => undefined);
    actions.setProjectGroupCollapsed = vi.fn(async () => undefined);
    actions.reorderProjects = vi.fn(async () => true);
    actions.reorderProjectGroups = vi.fn(async () => false);
    actions.openAsProject = vi.fn(async () => ({ projectKey: 'k', added: true }));
    host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(own, ...args));
    await call(SHELL_CHANNELS.projectsSetView, { view: 'grouped' });
    for (const raw of [{ view: 'tree' }, { view: 'flat', more: 1 }, 'flat', {}]) await expect(call(SHELL_CHANNELS.projectsSetView, raw)).rejects.toThrow('Malformed');
    expect(vi.mocked(actions.setProjectsView).mock.calls).toEqual([['grouped']]);

    await call(SHELL_CHANNELS.projectsSetGroupCollapsed, { group: 'ssh+h1', collapsed: true });
    for (const raw of [{ group: 'local', collapsed: 'yes' }, { group: '', collapsed: true }, { group: 'x'.repeat(300), collapsed: true }, { group: 'local' }]) {
      await expect(call(SHELL_CHANNELS.projectsSetGroupCollapsed, raw)).rejects.toThrow('Malformed');
    }
    expect(vi.mocked(actions.setProjectGroupCollapsed).mock.calls).toEqual([['ssh+h1', true]]);

    const order = ['b', 'a'];
    await expect(call(SHELL_CHANNELS.projectsReorder, { order })).resolves.toBe(true);
    expect(vi.mocked(actions.reorderProjects).mock.calls[0]![0]).toEqual(order);
    expect(vi.mocked(actions.reorderProjects).mock.calls[0]![0]).not.toBe(order);
    await expect(call(SHELL_CHANNELS.projectsReorderGroups, { groupOrder: ['ssh+h1', 'local'] })).resolves.toBe(false);
    for (const [channel, field] of [[SHELL_CHANNELS.projectsReorder, 'order'], [SHELL_CHANNELS.projectsReorderGroups, 'groupOrder']] as const) {
      for (const list of ['a', [1], [''], ['a', null], Object.assign(new Array<unknown>(2), ['a']), Array.from({ length: 10_001 }, (_, i) => `k${i}`)]) {
        await expect(call(channel, { [field]: list })).rejects.toThrow('Malformed');
      }
      await expect(call(channel, { [field]: [], more: 1 })).rejects.toThrow('Malformed');
    }
    expect(actions.reorderProjects).toHaveBeenCalledTimes(1);
    expect(actions.reorderProjectGroups).toHaveBeenCalledTimes(1);

    await expect(call(SHELL_CHANNELS.projectsOpenAsProject, { projectKey: 'p', relativePath: 'src/api' })).resolves.toEqual({ projectKey: 'k', added: true });
    for (const relativePath of ['', '../x', 'src/../..', '/etc', 'C:/x', 'src\\api', 'a//b', 3]) {
      await expect(call(SHELL_CHANNELS.projectsOpenAsProject, { projectKey: 'p', relativePath })).rejects.toThrow('Malformed');
    }
    await expect(call(SHELL_CHANNELS.projectsOpenAsProject, { projectKey: '', relativePath: 'src' })).rejects.toThrow('Malformed');
    await expect(call(SHELL_CHANNELS.projectsOpenAsProject, { projectKey: 'p', relativePath: 'src', after: 'q' })).rejects.toThrow('Malformed');
    expect(vi.mocked(actions.openAsProject).mock.calls).toEqual([[{ projectKey: 'p', relativePath: 'src/api' }]]);
  });

  it('takes the WSL and container calls only from the window page and only well-formed, passing exactly what they name', async () => {
    actions.listWslDistros = vi.fn(async () => []);
    actions.reopenInWsl = vi.fn(async () => ({ ok: true as const, projectKey: 'wsl+Ubuntu|/home/me/app' }));
    actions.dismissWslNotice = vi.fn(async () => undefined);
    actions.reopenInContainer = vi.fn(async () => ({ ok: true as const, projectKey: 'container+k|/workspaces/app' }));
    actions.rebuildContainer = vi.fn(async () => undefined);
    host();
    const foreign = { sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } };
    const subframe = { sender: own.sender, senderFrame: { url: SHELL_PAGE_URL, parent: {} } };
    const call = (channel: string, raw: unknown, sender: unknown = own): Promise<unknown> => Promise.resolve().then(() => ipc.handlers.get(channel)!(sender, raw));
    const calls = [
      [SHELL_CHANNELS.wslListDistros, {}],
      [SHELL_CHANNELS.wslReopen, { projectKey: 'p', distro: 'Ubuntu' }],
      [SHELL_CHANNELS.wslDismissNotice, { projectKey: 'p' }],
      [SHELL_CHANNELS.containersReopen, { projectKey: 'p' }],
      [SHELL_CHANNELS.containersRebuild, { projectKey: 'p' }],
    ] as const;
    for (const [channel, raw] of calls) {
      for (const sender of [foreign, subframe]) await expect(call(channel, raw, sender), channel).rejects.toThrow('Rejected');
    }
    expect(actions.listWslDistros).not.toHaveBeenCalled();
    expect(actions.reopenInWsl).not.toHaveBeenCalled();
    expect(actions.dismissWslNotice).not.toHaveBeenCalled();
    expect(actions.reopenInContainer).not.toHaveBeenCalled();
    expect(actions.rebuildContainer).not.toHaveBeenCalled();

    await expect(call(SHELL_CHANNELS.wslListDistros, {})).resolves.toEqual([]);
    for (const raw of [undefined, null, 'list', { distro: 'Ubuntu' }]) await expect(call(SHELL_CHANNELS.wslListDistros, raw)).rejects.toThrow('Malformed');
    expect(actions.listWslDistros).toHaveBeenCalledTimes(1);

    await call(SHELL_CHANNELS.wslReopen, { projectKey: 'p' });
    await call(SHELL_CHANNELS.wslReopen, { projectKey: 'p', distro: 'Ubuntu-24.04' });
    // a distro name wsl.exe would read as an option, a path or nothing, an unknown field, a key out of bounds
    for (const raw of [{ projectKey: 'p', distro: '-u' }, { projectKey: 'p', distro: '../x' }, { projectKey: 'p', distro: 'a b' }, { projectKey: 'p', distro: '' }, { projectKey: 'p', distro: 3 }, { projectKey: 'p', distro: 'Ubuntu', folder: '/' }, { projectKey: 'p', more: 1 }, { projectKey: '' }, { projectKey: 'x'.repeat(MAX_ID_LENGTH + 1) }, { distro: 'Ubuntu' }, 'p']) {
      await expect(call(SHELL_CHANNELS.wslReopen, raw), JSON.stringify(raw)).rejects.toThrow('Malformed');
    }
    expect(vi.mocked(actions.reopenInWsl).mock.calls).toEqual([['p', undefined], ['p', 'Ubuntu-24.04']]);

    for (const channel of [SHELL_CHANNELS.wslDismissNotice, SHELL_CHANNELS.containersReopen, SHELL_CHANNELS.containersRebuild]) {
      await call(channel, { projectKey: 'p' });
      for (const raw of [{ projectKey: '' }, { projectKey: 3 }, { projectKey: 'x'.repeat(MAX_ID_LENGTH + 1) }, { projectKey: 'p', distro: 'Ubuntu' }, {}, 'p', null]) {
        await expect(call(channel, raw), `${channel} ${JSON.stringify(raw)}`).rejects.toThrow('Malformed');
      }
    }
    expect(vi.mocked(actions.dismissWslNotice).mock.calls).toEqual([['p']]);
    expect(vi.mocked(actions.reopenInContainer).mock.calls).toEqual([['p']]);
    expect(vi.mocked(actions.rebuildContainer).mock.calls).toEqual([['p']]);
  });

  it('runs only a known update action from the page, and pushes the update state once the page has loaded', async () => {
    actions.update = vi.fn(() => ({ state: { kind: 'idle' as const }, lastCheckedAt: null, platform: 'win32' as const }));
    actions.runUpdateAction = vi.fn(async () => undefined);
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => ipc.handlers.get(channel)!(own, ...args) as Promise<unknown>;
    for (const action of ['install', 'openExternal', '', null, ['restart'], { action: 'restart' }]) {
      await expect(call(SHELL_CHANNELS.updateRun, action)).rejects.toThrow('Unknown update action');
    }
    await expect(ipc.handlers.get(SHELL_CHANNELS.updateRun)!({ sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } }, 'restart')).rejects.toThrow('Rejected');
    expect(actions.runUpdateAction).not.toHaveBeenCalled();
    await call(SHELL_CHANNELS.updateRun, 'restart');
    expect(actions.runUpdateAction).toHaveBeenCalledWith('restart');
    await expect(call(SHELL_CHANNELS.updateGet)).resolves.toEqual({ state: { kind: 'idle' }, lastCheckedAt: null, platform: 'win32' });

    const snapshot = { state: { kind: 'downloading', version: '3.5.0', percent: 4 }, lastCheckedAt: 1, platform: 'win32' } as const;
    contents.send.mockClear();
    shell.updateChanged(snapshot);
    expect(contents.send).not.toHaveBeenCalled();
    contents.emit('did-finish-load');
    shell.updateChanged(snapshot);
    expect(contents.send).toHaveBeenCalledWith(SHELL_CHANNELS.updateState, snapshot);
  });

  // The shell's custom CSS reaches it only over this channel, so a theme given before the page loads, or before a reload, must arrive.
  it('gives each loaded document the latest theme, also one given before it loaded', () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    const first = { kind: 'dark', css: ':root{}', customCss: '@layer damocles-user{}' } as never;
    const second = { kind: 'light', css: ':root{}', customCss: '' } as never;
    shell.sendTheme(first);
    expect(contents.send).not.toHaveBeenCalledWith(SHELL_CHANNELS.theme, first);
    contents.emit('did-finish-load');
    expect(contents.send).toHaveBeenCalledWith(SHELL_CHANNELS.theme, first);
    shell.sendTheme(second);
    contents.emit('did-navigate', {}, SHELL_PAGE_URL, 200, 'OK');
    contents.send.mockClear();
    contents.emit('did-finish-load');
    expect(contents.send).toHaveBeenCalledWith(SHELL_CHANNELS.theme, second);
    expect(contents.send).not.toHaveBeenCalledWith(SHELL_CHANNELS.theme, first);
  });

  // A reload by any route (DevTools, Ctrl+R) commits a new document whose listeners exist only once it has loaded.
  it('sends nothing and asks for no flush between a reload committing and the reloaded page loading', () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    contents.emit('did-finish-load');
    expect(shell.editorFlush('flush-1', [])).toBe(true);
    contents.emit('did-navigate', {}, SHELL_PAGE_URL, 200, 'OK');
    contents.send.mockClear();
    expect(shell.editorFlush('flush-2', [])).toBe(false);
    shell.chatsChanged('p');
    expect(contents.send).not.toHaveBeenCalled();
    contents.emit('did-finish-load');
    expect(contents.send).toHaveBeenCalledWith(SHELL_CHANNELS.state, expect.anything());
    expect(shell.editorFlush('flush-3', [])).toBe(true);
  });

  // Electron emits did-finish-load after a failed load too (electron/electron#5128).
  it('sends nothing to a page that failed to load, and loads as usual once a page loads again', () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    contents.emit('did-finish-load');
    contents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', SHELL_PAGE_URL, true);
    contents.send.mockClear();
    vi.mocked(actions.terminal.shellLoaded).mockClear();
    contents.emit('did-finish-load');
    expect(contents.send).not.toHaveBeenCalled();
    expect(actions.terminal.shellLoaded).not.toHaveBeenCalled();
    expect(shell.editorFlush('flush-1', [])).toBe(false);
    expect(lines).toContain('[shell] the page did not load (-6)');

    contents.emit('did-navigate', {}, SHELL_PAGE_URL, 200, 'OK');
    contents.emit('did-finish-load');
    expect(contents.send).toHaveBeenCalledWith(SHELL_CHANNELS.state, expect.anything());
    expect(shell.editorFlush('flush-2', [])).toBe(true);
  });

  it('keeps its page for a load another navigation aborted or a subframe that failed', () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    contents.emit('did-finish-load');
    contents.emit('did-fail-load', {}, -3, 'ERR_ABORTED', SHELL_PAGE_URL, true);
    contents.emit('did-fail-load', {}, -6, 'ERR_FILE_NOT_FOUND', 'app://damocles/shell/x.png', false);
    expect(shell.editorFlush('flush-1', [])).toBe(true);
  });

  // The page asks by the state it holds while main may already have changed the list and sent the next state.
  it('answers a chat list only for a project of the state the page names; one that left the list since answers null after the state without it', async () => {
    const projects = (...keys: string[]): ShellState['projects'] => keys.map((key) => ({ key, name: key, fsPath: key, trusted: true, authority: { key: 'local', kind: 'local', name: 'This computer' }, platform: 'win32', connection: 'connected', trash: true, running: 0, waiting: 0 }));
    let body: Pick<ShellState, 'projects' | 'selected'> = { projects: projects('a', 'b'), selected: { projectKey: 'a' } };
    const known = new Set(['a', 'b']);
    const listed = (key: string): ShellChatList | undefined => (known.has(key) ? { projectKey: key, chats: [], tags: [], worktrees: [], projectFolder: { counts: { needsYou: 0, running: 0 } } } : undefined);
    actions.state = vi.fn(() => body as never);
    actions.listChats = vi.fn(async (key: string) => listed(key));
    actions.searchChats = vi.fn(async (key: string) => listed(key));
    const shell = host();
    contents.emit('did-finish-load');
    const call = (channel: string, ...args: unknown[]): Promise<unknown> => ipc.handlers.get(channel)!(own, ...args) as Promise<unknown>;
    const held = (await call(SHELL_CHANNELS.getState)) as ShellState;
    await expect(call(SHELL_CHANNELS.chatsList, 'b', held.revision)).resolves.toEqual({ projectKey: 'b', chats: [], tags: [], worktrees: [], projectFolder: { counts: { needsYou: 0, running: 0 } } });

    known.delete('b');
    body = { projects: projects('a'), selected: { projectKey: 'a' } };
    contents.send.mockClear();
    await expect(call(SHELL_CHANNELS.chatsList, 'b', held.revision)).resolves.toBeNull();
    await expect(call(SHELL_CHANNELS.chatsSearch, 'b', 'fix', held.revision)).resolves.toBeNull();
    const sent = contents.send.mock.calls.filter(([channel]) => channel === SHELL_CHANNELS.state).map(([, state]) => state as ShellState);
    expect(sent.map((state) => state.projects.map((project) => project.key))).toEqual([['a'], ['a']]);
    const latest = sent.at(-1)!.revision;
    expect(latest).toBeGreaterThan(held.revision);

    // A key the named state never held, or that a later state dropped, is refused, as is a revision the page was never given.
    await expect(call(SHELL_CHANNELS.chatsList, 'c', held.revision)).rejects.toThrow('Unknown project');
    await expect(call(SHELL_CHANNELS.chatsList, 'b', latest)).rejects.toThrow('Unknown project');
    await expect(call(SHELL_CHANNELS.chatsSearch, 'b', 'fix', latest)).rejects.toThrow('Unknown project');
    for (const revision of [latest + 1, 0, String(held.revision), undefined]) {
      await expect(call(SHELL_CHANNELS.chatsList, 'a', revision)).rejects.toThrow('Malformed state revision');
    }
    expect(actions.listChats).not.toHaveBeenCalledWith('c');

    // Main publishing a project its list refuses is a fault of main's, never answered as the page's lag.
    body = { projects: projects('a'), selected: { projectKey: 'b' } };
    await expect(call(SHELL_CHANNELS.chatsList, 'b', held.revision)).rejects.toThrow('A published project is not in the project list');

    // A reloaded page holds only the states given to it.
    shell.load();
    await expect(call(SHELL_CHANNELS.chatsList, 'a', latest)).rejects.toThrow('Malformed state revision');
  });

  // Reveal in Files reads the shown folder and its Files place from the state that reaches the page before showFolder resolves.
  it('sends a state at once, before the request that changed it is answered, in place of the coalesced one pending', async () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    const shell = host();
    contents.emit('did-finish-load');
    contents.send.mockClear();
    const states = (): number => contents.send.mock.calls.filter(([channel]) => channel === SHELL_CHANNELS.state).length;
    actions.showFolder = vi.fn(async () => {
      shell.stateChanged();
      shell.sendStateNow();
    });
    await ipc.handlers.get(SHELL_CHANNELS.showFolder)!(own, { projectKey: 'p', show: 'project' });
    expect(states()).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(states()).toBe(1);
  });

  it('logs an action that fails before the page sees the rejection', async () => {
    host();
    await expect(ipc.handlers.get(SHELL_CHANNELS.chatsNew)!(own, undefined)).rejects.toThrow('no session');
    expect(lines).toContain(`[shell] ${SHELL_CHANNELS.chatsNew} failed: no session`);
  });

  it('settles once every request it was still answering when its page went has been answered, a failed one included', async () => {
    let answer!: (result: { ok: true }) => void;
    actions.selectChat = vi.fn(() => new Promise<{ ok: true }>((resolve) => (answer = resolve)));
    const shell = host();
    const selected = ipc.handlers.get(SHELL_CHANNELS.chatsSelect)!(own, 's-1') as Promise<unknown>;
    const failed = ipc.handlers.get(SHELL_CHANNELS.chatsNew)!(own, undefined) as Promise<unknown>;
    shell.dispose();
    let settled = false;
    const done = shell.settled().then(() => {
      settled = true;
    });
    // no page waits for it any more
    await expect(failed).resolves.toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toBe(false);

    answer({ ok: true });
    await expect(selected).resolves.toEqual({ ok: true });
    await done;
    expect(settled).toBe(true);
  });

  it('reloads a crashed page until the crash limit, then hands it to the host once and restarts on request', () => {
    const shell = host();
    shell.load();
    const crash = (): void => {
      contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    };
    for (let i = 0; i < 3; i++) crash();
    expect(contents.loadURL).toHaveBeenCalledTimes(4);
    crash();
    expect(contents.loadURL).toHaveBeenCalledTimes(4);
    expect(gaveUp).toBe(1);
    // every crash reaches the theme crash loop, which counts only those under a custom look
    expect(actions.rendererGone).toHaveBeenCalledTimes(4);
    contents.emit('render-process-gone', {}, { reason: 'clean-exit', exitCode: 0 });
    expect(actions.rendererGone).toHaveBeenCalledTimes(4);
    shell.restart();
    expect(contents.loadURL).toHaveBeenCalledTimes(5);
  });

  it('reports no focus once a closing window destroyed its page, before the window itself is destroyed', () => {
    const page = Object.assign(new EventEmitter(), {
      isDestroyed: () => true,
      isFocused: (): boolean => {
        throw new TypeError('Object has been destroyed');
      },
    });
    const closing = { webContents: page, isDestroyed: () => false } as never;
    expect(new ShellHost(closing, actions, () => undefined, () => undefined).focused).toBe(false);
  });

  it('closes the editor focus overlay main holds when its page loads or its renderer goes, since a new page starts without it', () => {
    actions.state = vi.fn(() => ({ projects: [], selected: {} }) as never);
    host();
    const setFocusOverlay = vi.mocked(actions.editor.setFocusOverlay);
    ipc.handlers.get(SHELL_CHANNELS.editorFocusOverlay)!(own, { open: true });
    expect(setFocusOverlay).toHaveBeenLastCalledWith(true);
    contents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 1 });
    expect(setFocusOverlay).toHaveBeenLastCalledWith(false);
    ipc.handlers.get(SHELL_CHANNELS.editorFocusOverlay)!(own, { open: true });
    contents.emit('did-finish-load');
    expect(setFocusOverlay).toHaveBeenLastCalledWith(false);
  });
});

describe('editor, Files, layout and Quick Open channels', () => {
  // whether the shell page holds keyboard focus
  let shellFocused = false;
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: { url: SHELL_PAGE_URL, parent: null },
    loadURL: vi.fn(async () => undefined),
    getZoomFactor: () => 1,
    isFocused: (): boolean => shellFocused,
    isDestroyed: () => false,
    isCrashed: () => false,
    send: vi.fn(),
    focus: vi.fn(),
  });
  const window = { webContents: contents, isDestroyed: () => false } as never;
  const own = { sender: contents, senderFrame: contents.mainFrame };
  const foreign = { sender: { id: 2 }, senderFrame: { url: 'app://damocles/webview/x', parent: null } };
  let editor: Record<string, ReturnType<typeof vi.fn>>;
  let files: Record<string, ReturnType<typeof vi.fn>>;
  let actions: ShellActions;
  let lines: string[];
  let shell: ShellHost;

  beforeEach(() => {
    ipc.handlers.clear();
    ipc.listeners.clear();
    contents.removeAllListeners();
    lines = [];
    editor = Object.fromEntries(['state', 'content', 'open', 'tab', 'edit', 'save', 'conflict', 'format', 'formatFailed', 'openLink', 'selection', 'mention', 'setFocusOverlay', 'flushed', 'clipboard'].map((name) => [name, vi.fn(async () => ({ ok: true }))]));
    files = Object.fromEntries(['list', 'create', 'rename', 'deleteMany', 'copyPaths', 'reveal', 'mention'].map((name) => [name, vi.fn(async () => ({ ok: true }))]));
    actions = {
      editor,
      files,
      layoutMove: vi.fn(),
      toggleMaximize: vi.fn(),
      dropZonesPointer: vi.fn(),
      state: vi.fn(() => ({ projects: [], selected: {} })),
      terminal: { setInputFocused: vi.fn(), shellLoaded: vi.fn() },
      design: { shellLoaded: vi.fn() },
    } as unknown as ShellActions;
    shell = new ShellHost(window, actions, (line) => lines.push(line), () => undefined);
  });

  const call = (channel: string, payload?: unknown, sender: unknown = own): Promise<unknown> => Promise.resolve(ipc.handlers.get(channel)!(sender, payload));
  const send = (channel: string, payload: unknown, sender: unknown = own): void => ipc.listeners.get(channel)!(sender, payload);

  it.each([
    ['a parent escape', '../secret.txt'],
    ['a nested escape', 'src/../../secret.txt'],
    ['a Windows absolute path', 'C:\\Windows\\win.ini'],
    ['a drive-relative path', 'C:win.ini'],
    ['a POSIX absolute path', '/etc/passwd'],
    ['a UNC path', '\\\\server\\share\\x'],
    ['a NUL byte', 'a\0b'],
    ['the project folder itself', ''],
    ['an overlong path', 'a/'.repeat(2049)],
  ])('refuses %s in editor:open and every Files channel before main sees it', async (_name, relativePath) => {
    await expect(call(SHELL_CHANNELS.editorOpen, { projectKey: 'p', relativePath })).resolves.toEqual({ ok: false, reason: 'outside' });
    await expect(call(SHELL_CHANNELS.filesDeleteMany, { projectKey: 'p', relativePaths: [relativePath] })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesRename, { projectKey: 'p', relativePath, newName: 'x' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesMention, { projectKey: 'p', relativePaths: [relativePath] })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesCopyPath, { refs: { projectKey: 'p', relativePaths: [relativePath] }, relative: false })).rejects.toThrow(/Malformed/);
    expect(editor['open']).not.toHaveBeenCalled();
    expect(files['deleteMany']).not.toHaveBeenCalled();
    expect(files['rename']).not.toHaveBeenCalled();
    expect(files['mention']).not.toHaveBeenCalled();
    expect(files['copyPaths']).not.toHaveBeenCalled();
  });

  it('passes a clean copy of a confined request on, and refuses every channel from another sender', async () => {
    await call(SHELL_CHANNELS.editorOpen, { projectKey: 'p', relativePath: 'src/a.ts', line: 3, as: 'preview', extra: 1 });
    expect(editor['open']).toHaveBeenCalledWith({ projectKey: 'p', relativePath: 'src/a.ts', line: 3, as: 'preview' });
    await call(SHELL_CHANNELS.filesList, { projectKey: 'p', relativeDir: '', report: false });
    expect(files['list']).toHaveBeenCalledWith('p', '', false);
    await call(SHELL_CHANNELS.filesList, { projectKey: 'p', relativeDir: 'src', report: true });
    expect(files['list']).toHaveBeenLastCalledWith('p', 'src', true);
    await expect(call(SHELL_CHANNELS.filesList, { projectKey: 'p', relativeDir: '', report: 'yes' })).rejects.toThrow(/Malformed/);
    for (const channel of [SHELL_CHANNELS.editorOpen, SHELL_CHANNELS.editorSave, SHELL_CHANNELS.filesDeleteMany, SHELL_CHANNELS.filesList, SHELL_CHANNELS.layoutMove, SHELL_CHANNELS.quickOpen]) {
      await expect(call(channel, { projectKey: 'p', relativePath: 'a' }, foreign)).rejects.toThrow('Rejected');
    }
  });

  it('passes a Files delete on only as exact distinct FileRefs from the shell page, and nothing from another sender', async () => {
    await expect(call(SHELL_CHANNELS.filesDeleteMany, { projectKey: 'p', relativePaths: ['src', 'a.ts'] })).resolves.toEqual({ ok: true });
    expect(files['deleteMany']).toHaveBeenCalledWith({ projectKey: 'p', relativePaths: ['src', 'a.ts'] });
    for (const relativePaths of [[], [''], ['a', 'a'], ['src', 'src/a.ts'], ['../x']]) {
      await expect(call(SHELL_CHANNELS.filesDeleteMany, { projectKey: 'p', relativePaths }), JSON.stringify(relativePaths)).rejects.toThrow(/Malformed/);
    }
    await expect(call(SHELL_CHANNELS.filesDeleteMany, { projectKey: 'p', relativePaths: ['a'], extra: 1 })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesDeleteMany, { projectKey: 'p', relativePaths: ['a'] }, foreign)).rejects.toThrow('Rejected');
    expect(files['deleteMany']).toHaveBeenCalledTimes(1);
  });

  it('passes a Files mention and Copy Path on only as exact distinct FileRefs from the shell page, past MAX_COPY_IN_PATHS too, which each action refuses with its notice', async () => {
    const refs = { projectKey: 'p', relativePaths: ['src/a.ts', 'b.ts'] };
    const many = { projectKey: 'p', relativePaths: Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`) };
    for (const each of [refs, many]) {
      await call(SHELL_CHANNELS.filesMention, each);
      expect(files['mention']).toHaveBeenLastCalledWith(each);
      await call(SHELL_CHANNELS.filesCopyPath, { refs: each, relative: true });
      expect(files['copyPaths']).toHaveBeenLastCalledWith(each, true);
    }
    for (const bad of [
      ...[[], [''], ['a', 'a'], ['src', 'src/a.ts'], ['../x'], 'a.ts'].map((relativePaths) => ({ projectKey: 'p', relativePaths })),
      { ...refs, extra: 1 },
      { projectKey: 'p', relativePath: 'a.ts' },
      { projectKey: '', relativePaths: ['a.ts'] },
    ]) {
      await expect(call(SHELL_CHANNELS.filesMention, bad), JSON.stringify(bad)).rejects.toThrow('Malformed mention');
      await expect(call(SHELL_CHANNELS.filesCopyPath, { refs: bad, relative: false }), JSON.stringify(bad)).rejects.toThrow('Malformed copy path');
    }
    for (const bad of [{ refs }, { refs, relative: 'yes' }, { refs, relative: true, extra: 1 }, { ...refs, relative: true }]) {
      await expect(call(SHELL_CHANNELS.filesCopyPath, bad), JSON.stringify(bad)).rejects.toThrow('Malformed copy path');
    }
    await expect(call(SHELL_CHANNELS.filesMention, refs, foreign)).rejects.toThrow('Rejected');
    await expect(call(SHELL_CHANNELS.filesCopyPath, { refs, relative: true }, foreign)).rejects.toThrow('Rejected');
    expect(files['mention']).toHaveBeenCalledTimes(2);
    expect(files['copyPaths']).toHaveBeenCalledTimes(2);
  });

  it('passes a tab move on only as an exact { tabId, toIndex } with a whole index in bounds, answering whether main moved it', async () => {
    editor['moveTab'] = vi.fn(() => true);
    await expect(call(SHELL_CHANNELS.editorMoveTab, { tabId: 't1', toIndex: 2 })).resolves.toBe(true);
    expect(editor['moveTab']).toHaveBeenCalledWith({ tabId: 't1', toIndex: 2 });
    for (const payload of [{ tabId: 't1', toIndex: -1 }, { tabId: 't1', toIndex: 1.5 }, { tabId: 't1', toIndex: MAX_EDITOR_TAB_INDEX + 1 }, { tabId: 't1', toIndex: '2' }, { tabId: '', toIndex: 0 }, { tabId: 't1', toIndex: 0, extra: 1 }, { tabId: 't1' }, 't1']) {
      await expect(call(SHELL_CHANNELS.editorMoveTab, payload), JSON.stringify(payload)).rejects.toThrow('Malformed tab move');
    }
    await expect(call(SHELL_CHANNELS.editorMoveTab, { tabId: 't1', toIndex: 0 }, foreign)).rejects.toThrow('Rejected');
    expect(editor['moveTab']).toHaveBeenCalledTimes(1);
  });

  it('passes on a collapsed folder only as an exact confined folder of the shell page', () => {
    files['collapsed'] = vi.fn();
    send(SHELL_CHANNELS.filesCollapsed, { projectKey: 'p', relativePath: 'linked/sub' });
    for (const payload of [{ projectKey: 'p', relativePath: '' }, { projectKey: 'p', relativePath: '../x' }, { projectKey: 'p', relativePath: 'a', extra: 1 }, 'a']) send(SHELL_CHANNELS.filesCollapsed, payload);
    send(SHELL_CHANNELS.filesCollapsed, { projectKey: 'p', relativePath: 'a' }, foreign);
    expect(files['collapsed']!.mock.calls).toEqual([[{ projectKey: 'p', relativePath: 'linked/sub' }]]);
    expect(lines.filter((line) => line.includes('malformed Files collapse'))).toHaveLength(4);
  });

  it('focuses a tab\'s page only for an exact { tabId } asked while the shell page holds focus, answering whether focus moved', async () => {
    editor['focusPage'] = vi.fn((tabId: string) => tabId === 'shown');
    await expect(call(SHELL_CHANNELS.editorFocusPage, { tabId: 'shown' })).resolves.toBe(false);
    expect(editor['focusPage']).not.toHaveBeenCalled();
    shellFocused = true;
    try {
      await expect(call(SHELL_CHANNELS.editorFocusPage, { tabId: 'shown' })).resolves.toBe(true);
      await expect(call(SHELL_CHANNELS.editorFocusPage, { tabId: 'hidden' })).resolves.toBe(false);
      for (const payload of [{ tabId: 3 }, { tabId: 'shown', extra: 1 }, 'shown', { tabId: '' }]) {
        await expect(call(SHELL_CHANNELS.editorFocusPage, payload)).rejects.toThrow(/Malformed/);
      }
      await expect(call(SHELL_CHANNELS.editorFocusPage, { tabId: 'shown' }, foreign)).rejects.toThrow('Rejected');
    } finally {
      shellFocused = false;
    }
    expect(editor['focusPage']!.mock.calls).toEqual([['shown'], ['hidden']]);
  });

  it('bounds lines, versions, text, selections, names, enums and pointers', async () => {
    await expect(call(SHELL_CHANNELS.editorOpen, { projectKey: 'p', relativePath: 3 })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorOpen, 'src/a.ts')).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorOpen, { projectKey: 'p', relativePath: 'a', line: 0 })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorOpen, { projectKey: 'p', relativePath: '../a', as: 'html' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorSave, { documentId: 'd', version: -1, text: '' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorSave, { documentId: 'd', version: 1.5, text: '' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorSave, { documentId: 'd', version: 1, text: 3 })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorTab, { action: 'delete', tabId: 't' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorConflict, { documentId: 'd', action: 'discard' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesCreate, { projectKey: 'p', relativeDir: '', name: 'x'.repeat(256), kind: 'file' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.filesCreate, { projectKey: 'p', relativeDir: '', name: 'x', kind: 'link' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.layoutMove, { pane: 'browser', slot: 'main' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.toggleMaximize, { pane: 'sidebar' })).rejects.toThrow(/Malformed/);
    await expect(call(SHELL_CHANNELS.editorFocusOverlay, { open: 'yes' })).rejects.toThrow(/Malformed/);
    send(SHELL_CHANNELS.editorSelection, { documentId: 'd', selection: { startLine: 0, startColumn: 1, endLine: 1, endColumn: 1 } });
    send(SHELL_CHANNELS.editorEdit, { documentId: 'd', version: 1 });
    send(SHELL_CHANNELS.editorEdit, { documentId: 3, version: 1, seq: 1, changes: [] });
    send(SHELL_CHANNELS.dropZonesPointer, { x: Number.NaN, y: 0, released: false });
    expect(editor['selection']).not.toHaveBeenCalled();
    // a malformed edit of a named document is refused whole, which asks the shell for its buffer
    expect(editor['edit']).toHaveBeenCalledOnce();
    expect(editor['edit']).toHaveBeenCalledWith('d', undefined);
    expect(actions.dropZonesPointer).not.toHaveBeenCalled();

    send(SHELL_CHANNELS.editorSelection, { documentId: 'd', selection: { startLine: 2, startColumn: 1, endLine: 1, endColumn: 4 } });
    send(SHELL_CHANNELS.editorSelection, { documentId: 'd', selection: null });
    send(SHELL_CHANNELS.dropZonesPointer, { x: 10, y: 20, released: true });
    await call(SHELL_CHANNELS.layoutMove, { pane: 'terminal', slot: 'side' });
    expect(editor['selection']).toHaveBeenCalledWith('d', { startLine: 2, startColumn: 1, endLine: 1, endColumn: 4 });
    expect(editor['selection']).toHaveBeenCalledWith('d', null);
    expect(actions.dropZonesPointer).toHaveBeenCalledWith({ x: 10, y: 20, released: true });
    expect(actions.layoutMove).toHaveBeenCalledWith('terminal', 'side');
  });

  it('takes a format request only from the window page, type-checked and bounded, as a clean copy', async () => {
    const request = { documentId: 'd', text: 'const a=1', options: { tabSize: 2, insertSpaces: true }, reason: 'save' };
    await expect(call(SHELL_CHANNELS.editorFormat, request, foreign)).rejects.toThrow('Rejected');
    for (const bad of [
      { ...request, documentId: '' },
      { ...request, documentId: 'x'.repeat(MAX_ID_LENGTH + 1) },
      { ...request, text: 3 },
      { ...request, text: 'x'.repeat(MAX_EDITOR_TEXT_CHARS + 1) },
      { ...request, reason: 'agent' },
      { ...request, options: { tabSize: 0, insertSpaces: true } },
      { ...request, options: { tabSize: 33, insertSpaces: true } },
      { ...request, options: { tabSize: 2.5, insertSpaces: true } },
      { ...request, options: { tabSize: 2, insertSpaces: 'yes' } },
      { ...request, options: null },
      { documentId: 'd', text: '', reason: 'save' },
    ]) await expect(call(SHELL_CHANNELS.editorFormat, bad)).rejects.toThrow('Malformed format request');
    expect(editor['format']).not.toHaveBeenCalled();
    await call(SHELL_CHANNELS.editorFormat, { ...request, path: 'C:\\evil.js', options: { ...request.options, prettier: 'x' } });
    expect(editor['format']).toHaveBeenCalledWith({ documentId: 'd', text: 'const a=1', options: { tabSize: 2, insertSpaces: true }, reason: 'save' });

    send(SHELL_CHANNELS.editorFormatFailed, { documentId: 'd', reason: 'save', timedOut: true, message: 'x' }, foreign);
    send(SHELL_CHANNELS.editorFormatFailed, { documentId: 'd', reason: 'save', timedOut: 'yes', message: 'x' });
    send(SHELL_CHANNELS.editorFormatFailed, { documentId: 'd', reason: 'save', timedOut: false, message: 'x'.repeat(MAX_FORMAT_ERROR_CHARS + 1) });
    expect(editor['formatFailed']).not.toHaveBeenCalled();
    send(SHELL_CHANNELS.editorFormatFailed, { documentId: 'd', reason: 'command', timedOut: false, message: 'worker died' });
    expect(editor['formatFailed']).toHaveBeenCalledWith({ documentId: 'd', reason: 'command', timedOut: false, message: 'worker died' });
    expect(lines).toContain('[shell] ignoring a malformed format failure');
  });

  it('passes a web link clicked in an editor tab with the tab\'s id, bounded, and drops a malformed one or another page\'s', () => {
    const url = `http://localhost:3000/${'a'.repeat(MAX_EDITOR_LINK_CHARS - 22)}`;
    send(SHELL_CHANNELS.editorOpenLink, { tabId: 'tab-1', url }, foreign);
    for (const payload of [{ tabId: 'tab-1', url: `${url}a` }, { tabId: 'tab-1', url: '' }, { tabId: 'x'.repeat(MAX_ID_LENGTH + 1), url }, { tabId: 'tab-1', url, projectKey: 'ssh+h|/srv' }, { tabId: 'tab-1', url: 7 }, null]) {
      send(SHELL_CHANNELS.editorOpenLink, payload);
    }
    expect(editor['openLink']).not.toHaveBeenCalled();
    send(SHELL_CHANNELS.editorOpenLink, { tabId: 'tab-1', url });
    expect(editor['openLink']).toHaveBeenCalledWith({ tabId: 'tab-1', url });
    expect(lines).toContain('[shell] ignoring a malformed editor link');
  });

  it('sends the shell state, which shows an editor pane main just opened, before it asks for a tab\'s focus', () => {
    contents.emit('did-finish-load');
    contents.focus.mockClear();
    contents.send.mockClear();
    shell.focusEditorTab('tab-1');
    expect(contents.focus).toHaveBeenCalledOnce();
    expect(contents.send.mock.calls.map(([channel]) => channel)).toEqual([SHELL_CHANNELS.state, SHELL_CHANNELS.editorFocus]);
    expect(contents.send).toHaveBeenLastCalledWith(SHELL_CHANNELS.editorFocus, { tabId: 'tab-1' });
  });

  it('tells the page of an ask for focus without moving it, and names the ask as its tab shows', () => {
    contents.emit('did-finish-load');
    contents.focus.mockClear();
    shell.editorFocusAsked(3);
    expect(contents.focus).not.toHaveBeenCalled();
    expect(contents.send).toHaveBeenLastCalledWith(SHELL_CHANNELS.editorFocusAsk, { ask: 3 });
    shell.focusEditorTab('tab-1', 3);
    expect(contents.send).toHaveBeenLastCalledWith(SHELL_CHANNELS.editorFocus, { tabId: 'tab-1', ask: 3 });
  });

  it('has no channel through which the page could run cut, copy or paste itself', () => {
    expect([...ipc.handlers.keys(), ...ipc.listeners.keys()].filter((channel) => /clipboard/i.test(channel))).toEqual([]);
  });
});

describe('reportFailure', () => {
  it('hands a failed shell action to the reporter and resolves, since the page cannot show the error', async () => {
    const reported: unknown[] = [];
    const failing = reportFailure(async (key: string) => {
      throw new Error(`${key} is not open`);
    }, (err) => reported.push(err));
    await expect(failing('p1')).resolves.toBeUndefined();
    expect(reported).toEqual([new Error('p1 is not open')]);
  });

  it('answers a failed call that returns a value with the fallback, and passes a success through', async () => {
    const reported: unknown[] = [];
    const request = reportFailure(async (ok: boolean): Promise<{ kind: string; itemId?: string }> => {
      if (!ok) throw new Error('The overlay did not respond');
      return { kind: 'menu', itemId: 'open' };
    }, (err) => reported.push(err), { kind: 'dismissed' });
    await expect(request(false)).resolves.toEqual({ kind: 'dismissed' });
    await expect(request(true)).resolves.toEqual({ kind: 'menu', itemId: 'open' });
    expect(reported).toEqual([new Error('The overlay did not respond')]);
  });
});

describe('terminal channels', () => {
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: { url: SHELL_PAGE_URL, parent: null },
    loadURL: vi.fn(async () => undefined),
    getZoomFactor: () => 1,
    isFocused: () => false,
    isDestroyed: () => false,
    isCrashed: () => false,
    send: vi.fn(),
    focus: vi.fn(),
    paste: vi.fn(),
  });
  const window = { webContents: contents, isDestroyed: () => false } as never;
  const own = { sender: contents, senderFrame: contents.mainFrame };
  const foreign = { sender: { id: 2 }, senderFrame: { url: 'app://damocles/webview/x', parent: null } };
  let terminal: Record<string, ReturnType<typeof vi.fn>>;
  let gestures: Record<string, ReturnType<typeof vi.fn>>;
  let openAppMenu: ReturnType<typeof vi.fn>;
  let showSidebar: ReturnType<typeof vi.fn>;
  let userFocused: ReturnType<typeof vi.fn>;
  let lines: string[];
  let shell: ShellHost;

  beforeEach(() => {
    ipc.handlers.clear();
    ipc.listeners.clear();
    contents.removeAllListeners();
    contents.send.mockClear();
    contents.paste.mockClear();
    lines = [];
    terminal = Object.fromEntries([
      'state', 'create', 'openNew', 'input', 'resize', 'ack', 'kill', 'restart', 'select', 'split', 'unsplit', 'move', 'joinPick', 'resizePanes', 'setListWidth', 'shellLoaded', 'paste', 'setInputFocused', 'openLink', 'openWebLink', 'rename', 'pickIcon', 'pickColor', 'selectDefaultProfile',
    ].map((name) => [name, vi.fn(() => ({ ok: true, id: 'term-1' }))]));
    terminal['resolveLinks'] = vi.fn(async () => ['file']);
    terminal['openNewMenu'] = vi.fn(async () => undefined);
    terminal['has'] = vi.fn((id: string) => id === 'term-1');
    gestures = Object.fromEntries(['pasteKey', 'middleClick', 'contextMenu', 'blurred'].map((name) => [name, vi.fn()]));
    openAppMenu = vi.fn();
    showSidebar = vi.fn();
    userFocused = vi.fn();
    const actions = { terminal, gestures, openAppMenu, showSidebar, userFocused, state: vi.fn(() => ({ projects: [], selected: {} })), setFocusedPart: vi.fn(), documentGone: vi.fn(), editor: { setFocusOverlay: vi.fn() }, design: { shellLoaded: vi.fn() } } as unknown as ShellActions;
    shell = new ShellHost(window, actions, (line) => lines.push(line), () => undefined);
  });

  const send = (channel: string, payload: unknown, sender: unknown = own): void => ipc.listeners.get(channel)!(sender, payload);
  const call = (channel: string, payload?: unknown, sender: unknown = own): Promise<unknown> => Promise.resolve(ipc.handlers.get(channel)!(sender, payload));

  it.each([
    ['a cwd', { profileId: null, target: { project: 'p' }, cwd: 'C:\\Windows' }],
    ['a shell path', { profileId: 'C:\\evil.exe', target: { project: 'p' }, file: 'C:\\evil.exe' }],
    ['args', { profileId: 'pwsh', target: { project: 'p' }, args: ['-c', 'x'] }],
    ['an environment', { profileId: 'pwsh', target: { project: 'p' }, env: {} }],
    ['a missing field', { profileId: 'pwsh' }],
    ['a number', { profileId: 1, target: { project: 'p' } }],
    ['an empty key', { profileId: 'pwsh', target: { project: '' } }],
    ['a folder in the target', { profileId: 'pwsh', target: { project: 'p', cwd: 'C:\\Windows' } }],
    ['two targets', { profileId: 'pwsh', target: { home: true, current: true } }],
    ['a false target', { profileId: 'pwsh', target: { home: false } }],
    ['a null target', { profileId: 'pwsh', target: null }],
    ['a bare project key', { profileId: 'pwsh', projectKey: null }],
    ['an array', ['pwsh', 'p']],
  ])('refuses a create carrying %s before main sees it', async (_name, payload) => {
    expect(parseTerminalCreate(payload)).toBeUndefined();
    await expect(call(TERMINAL_CHANNELS.create, payload)).rejects.toThrow('Malformed terminal create');
    expect(terminal['create']).not.toHaveBeenCalled();
  });

  it('passes a create of a profile id, possibly null, and a project, home or current target, and nothing else', async () => {
    await expect(call(TERMINAL_CHANNELS.create, { profileId: null, target: { current: true } })).resolves.toEqual({ ok: true, id: 'term-1' });
    await call(TERMINAL_CHANNELS.create, { profileId: 'wsl:Ubuntu', target: { project: 'c:\\work\\alpha' } });
    await call(TERMINAL_CHANNELS.create, { profileId: 'pwsh', target: { home: true } });
    expect(terminal['create']!.mock.calls).toEqual([
      [{ profileId: null, target: { current: true } }],
      [{ profileId: 'wsl:Ubuntu', target: { project: 'c:\\work\\alpha' } }],
      [{ profileId: 'pwsh', target: { home: true } }],
    ]);
  });

  it('opens the New Terminal menu under an anchor within the shell bounds, and refuses any other payload', async () => {
    const anchor = { x: 900, y: 40, width: 26, height: 26 };
    await expect(call(TERMINAL_CHANNELS.newMenu, { anchor })).resolves.toBeUndefined();
    expect(terminal['openNewMenu']!.mock.calls).toEqual([[anchor]]);
    for (const payload of [{ anchor: { ...anchor, x: -1 } }, { anchor: { ...anchor, width: Number.NaN } }, { anchor: { x: 1, y: 2 } }, { anchor: { ...anchor, projectKey: 'p' } }, { anchor, projectKey: 'p' }, {}, null]) {
      await expect(call(TERMINAL_CHANNELS.newMenu, payload)).rejects.toThrow('Malformed New Terminal menu request');
    }
    expect(terminal['openNewMenu']).toHaveBeenCalledTimes(1);
  });

  it('passes a clicked web link with its terminal id, bounded, and drops a malformed one', () => {
    const url = `https://example.test/${'a'.repeat(MAX_TERMINAL_WEB_LINK_CHARS - 21)}`;
    for (const payload of [{ id: 'term-1', url: `${url}a` }, { id: 'term-1', url: '' }, { id: '../term-1', url: 'https://example.test/' }, { id: 'term-1', url: 'https://example.test/', path: 'x' }, { id: 'term-1', url: 7 }]) {
      send(TERMINAL_CHANNELS.openWebLink, payload);
    }
    expect(terminal['openWebLink']).not.toHaveBeenCalled();
    send(TERMINAL_CHANNELS.openWebLink, { id: 'term-1', url });
    expect(terminal['openWebLink']).toHaveBeenCalledWith({ id: 'term-1', url });
  });

  it('bounds input, resize, ack, ids and the list width, dropping and logging a malformed payload', () => {
    send(TERMINAL_CHANNELS.input, { id: 'term-1', data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS + 1) });
    send(TERMINAL_CHANNELS.input, { id: '../term-1', data: 'ls' });
    send(TERMINAL_CHANNELS.input, { id: 'term-1', data: 'ls', extra: true });
    send(TERMINAL_CHANNELS.resize, { id: 'term-1', cols: 0, rows: 10 });
    send(TERMINAL_CHANNELS.resize, { id: 'term-1', cols: 80.5, rows: 10 });
    send(TERMINAL_CHANNELS.resize, { id: 'term-1', cols: 2001, rows: 10 });
    send(TERMINAL_CHANNELS.ack, { id: 'term-1', chars: 0 });
    send(TERMINAL_CHANNELS.ack, { id: 'term-1', chars: 1_000_001 });
    send(TERMINAL_CHANNELS.kill, { id: 'term-0' });
    send(TERMINAL_CHANNELS.listWidth, { rem: Number.NaN });
    for (const name of ['input', 'resize', 'ack', 'kill', 'setListWidth']) expect(terminal[name], name).not.toHaveBeenCalled();
    expect(lines).toContain(`[shell] ignoring a malformed ${TERMINAL_CHANNELS.input}`);
    expect(lines.filter((line) => line.includes(TERMINAL_CHANNELS.input))).toHaveLength(1);

    send(TERMINAL_CHANNELS.input, { id: 'term-1', data: 'x'.repeat(MAX_TERMINAL_INPUT_CHARS) });
    send(TERMINAL_CHANNELS.resize, { id: 'term-1', cols: 2000, rows: 1000 });
    send(TERMINAL_CHANNELS.ack, { id: 'term-1', chars: 5000 });
    send(TERMINAL_CHANNELS.listWidth, { rem: 99 });
    send(TERMINAL_CHANNELS.restart, { id: 'term-1' });
    send(TERMINAL_CHANNELS.select, { id: 'term-1' });
    send(TERMINAL_CHANNELS.kill, { id: 'term-1' });
    expect(terminal['input']).toHaveBeenCalledWith('term-1', 'x'.repeat(MAX_TERMINAL_INPUT_CHARS));
    expect(terminal['resize']).toHaveBeenCalledWith('term-1', 2000, 1000);
    expect(terminal['ack']).toHaveBeenCalledWith('term-1', 5000);
    expect(terminal['setListWidth']).toHaveBeenCalledWith(99);
    for (const name of ['restart', 'select', 'kill']) expect(terminal[name], name).toHaveBeenCalledWith('term-1');
  });

  it('refuses every terminal channel from another sender', async () => {
    for (const channel of [TERMINAL_CHANNELS.input, TERMINAL_CHANNELS.kill, TERMINAL_CHANNELS.new, TERMINAL_CHANNELS.paste, TERMINAL_CHANNELS.ack]) send(channel, { id: 'term-1', data: 'x', chars: 1 }, foreign);
    await expect(call(TERMINAL_CHANNELS.create, { profileId: null, projectKey: null }, foreign)).rejects.toThrow('Rejected');
    await expect(call(TERMINAL_CHANNELS.getState, undefined, foreign)).rejects.toThrow('Rejected');
    for (const name of ['input', 'kill', 'openNew', 'ack', 'create', 'state', 'paste']) expect(terminal[name], name).not.toHaveBeenCalled();
  });

  it('hands a well-formed paste to main, which reads the clipboard itself; the page never sends or gets its text', () => {
    for (const payload of [
      { id: 'term-1' },
      { id: 'term-1', bracketedPasteMode: false, source: 'clipboard', text: 'x' },
      { id: 'term-1', bracketedPasteMode: 'yes', source: 'clipboard' },
      { id: 'term-1', bracketedPasteMode: true, source: 'primary' },
      { id: '../term-1', bracketedPasteMode: true, source: 'clipboard' },
    ]) send(TERMINAL_CHANNELS.paste, payload);
    expect(terminal['paste']).not.toHaveBeenCalled();
    send(TERMINAL_CHANNELS.paste, { id: 'term-1', bracketedPasteMode: true, source: 'selection' });
    expect(terminal['paste']).toHaveBeenCalledWith({ id: 'term-1', bracketedPasteMode: true, source: 'selection' });
    send(TERMINAL_CHANNELS.paste, { id: 'term-1', bracketedPasteMode: false, source: 'clipboard' }, foreign);
    expect(terminal['paste']).toHaveBeenCalledOnce();
    expect(contents.paste).not.toHaveBeenCalled();
  });

  it('takes only a bounded terminal id or null as the input focus from the window page, and forgets it when the page loads or its renderer goes', () => {
    send(TERMINAL_CHANNELS.inputFocus, { id: 'term-1' }, foreign);
    send(TERMINAL_CHANNELS.inputFocus, { focused: true });
    send(TERMINAL_CHANNELS.inputFocus, { id: '../term-1' });
    send(TERMINAL_CHANNELS.inputFocus, { id: `term-${'1'.repeat(16)}` });
    send(TERMINAL_CHANNELS.inputFocus, { id: 'term-1', focused: true });
    send(TERMINAL_CHANNELS.inputFocus, {});
    expect(terminal['setInputFocused']).not.toHaveBeenCalled();
    send(TERMINAL_CHANNELS.inputFocus, { id: 'term-1' });
    expect(terminal['setInputFocused']).toHaveBeenLastCalledWith('term-1');
    send(TERMINAL_CHANNELS.inputFocus, { id: null });
    expect(terminal['setInputFocused']).toHaveBeenLastCalledWith(null);
    send(TERMINAL_CHANNELS.inputFocus, { id: 'term-2' });
    contents.emit('did-finish-load');
    expect(terminal['setInputFocused']).toHaveBeenLastCalledWith(null);
    send(TERMINAL_CHANNELS.inputFocus, { id: 'term-2' });
    contents.emit('render-process-gone', {}, { reason: 'clean-exit' });
    expect(terminal['setInputFocused']).toHaveBeenLastCalledWith(null);
  });

  describe('user input main observes in its page', () => {
    const platform = process.platform;
    const onPlatform = (value: NodeJS.Platform): void => {
      Object.defineProperty(process, 'platform', { value, configurable: true });
    };
    const key = (code: string, modifiers: { control?: boolean; shift?: boolean; alt?: boolean; meta?: boolean } = {}, type = 'keyDown', isComposing = false) => ({
      type, code, key: '', isAutoRepeat: false, isComposing, control: false, shift: false, alt: false, meta: false, location: 0, modifiers: [], ...modifiers,
    });
    const press = (input: ReturnType<typeof key>): void => {
      contents.emit('before-input-event', { preventDefault: vi.fn() }, input);
    };
    const mouse = (button: 'left' | 'middle' | 'right', type = 'mouseDown', modifiers: string[] = []): void => {
      contents.emit('before-mouse-event', { preventDefault: vi.fn() }, { type, button, x: 1, y: 1, modifiers });
    };
    const restore = (): void => onPlatform(platform);

    // terminal-essentials.test.ts holds the shell's key handler to the same predicate over the same chords.
    it.each(PASTE_CHORD_CASES)('on %s, V with control %s, shift %s, alt %s, meta %s is a paste key: %s', (os, control, shift, alt, meta, pastes) => {
      expect(isTerminalPasteChord({ code: 'KeyV', ctrl: control, shift, alt, meta }, os)).toBe(pastes);
      onPlatform(os);
      try {
        press(key('KeyV', { control, shift, alt, meta }));
        expect(gestures['pasteKey']).toHaveBeenCalledTimes(pastes ? 1 : 0);
      } finally {
        restore();
      }
    });

    it('ignores a key release, a composing key and another key, and takes an auto-repeated chord', () => {
      onPlatform('win32');
      try {
        press(key('KeyV', { control: true }, 'keyUp'));
        press(key('KeyV', { control: true }, 'keyDown', true));
        press(key('KeyC', { control: true }));
        expect(gestures['pasteKey']).not.toHaveBeenCalled();
        press({ ...key('KeyV', { control: true }), isAutoRepeat: true });
        expect(gestures['pasteKey']).toHaveBeenCalledOnce();
      } finally {
        restore();
      }
    });

    it('takes the context menu key, Shift+F10, a right press and on macOS a Control+click as a context-menu gesture', () => {
      onPlatform('win32');
      try {
        press(key('F10'));
        press(key('F10', { shift: true, control: true }));
        press(key('ContextMenu', {}, 'keyUp'));
        mouse('right', 'mouseUp');
        mouse('left', 'mouseDown', ['control']);
        expect(gestures['contextMenu']).not.toHaveBeenCalled();
        press(key('ContextMenu'));
        press(key('F10', { shift: true }));
        mouse('right');
        expect(gestures['contextMenu']).toHaveBeenCalledTimes(3);
        onPlatform('darwin');
        mouse('left', 'mouseDown', ['control']);
        expect(gestures['contextMenu']).toHaveBeenCalledTimes(4);
      } finally {
        restore();
      }
    });

    it('takes a middle press as a selection paste gesture only on Linux, and reports the page losing focus', () => {
      onPlatform('win32');
      try {
        mouse('middle');
        expect(gestures['middleClick']).not.toHaveBeenCalled();
        onPlatform('linux');
        mouse('middle', 'mouseUp');
        mouse('left');
        expect(gestures['middleClick']).not.toHaveBeenCalled();
        mouse('middle');
        expect(gestures['middleClick']).toHaveBeenCalledOnce();
      } finally {
        restore();
      }
      contents.emit('blur');
      expect(gestures['blurred']).toHaveBeenCalledOnce();
    });

    it('opens the application menu once per click or activation key it saw, never on the page\'s own call', async () => {
      const openMenu = (): Promise<unknown> => call(SHELL_CHANNELS.appMenu, { x: 4, y: 8 });
      await openMenu();
      press(key('Enter', {}, 'keyUp'));
      press(key('Space'));
      press(key('Enter', { control: true }));
      press(key('Enter', {}, 'keyDown', true));
      mouse('left');
      mouse('right', 'mouseUp');
      await openMenu();
      expect(openAppMenu).not.toHaveBeenCalled();
      expect(lines).toContain('[shell] not opening the application menu: no click or key of the user asked for it');

      mouse('left', 'mouseUp');
      await openMenu();
      await openMenu();
      expect(openAppMenu).toHaveBeenCalledOnce();
      expect(openAppMenu).toHaveBeenCalledWith({ x: 4, y: 8 });
      press(key('Enter'));
      await openMenu();
      press(key('NumpadEnter'));
      await openMenu();
      press(key('Space', {}, 'keyUp'));
      await openMenu();
      expect(openAppMenu).toHaveBeenCalledTimes(4);

      onPlatform('darwin');
      try {
        mouse('left', 'mouseUp', ['control']);
        await openMenu();
        expect(openAppMenu).toHaveBeenCalledTimes(4);
      } finally {
        restore();
      }
      mouse('left', 'mouseUp');
      contents.emit('blur');
      await openMenu();
      expect(openAppMenu).toHaveBeenCalledTimes(4);
    });
  });

  it('resolves only bounded link paths of a terminal id, and refuses anything else', async () => {
    await expect(call(TERMINAL_CHANNELS.resolveLinks, { id: 'term-1', paths: ['src/app.ts'] })).resolves.toEqual(['file']);
    expect(terminal['resolveLinks']).toHaveBeenCalledWith({ id: 'term-1', paths: ['src/app.ts'] });
    for (const payload of [
      { id: 'term-1', paths: [] },
      { id: 'term-1', paths: Array.from({ length: MAX_TERMINAL_LINK_PATHS + 1 }, () => 'a') },
      { id: 'term-1', paths: ['a'.repeat(MAX_TERMINAL_LINK_PATH_LENGTH + 1)] },
      { id: 'term-1', paths: [''] },
      { id: 'term-1', paths: ['a\u0000b'] },
      { id: 'term-1', paths: [7] },
      { id: 'term-1', paths: 'src/app.ts' },
      { id: 'term-1', paths: ['a'], projectKey: 'c:\\' },
      { id: 'nope', paths: ['a'] },
    ]) await expect(call(TERMINAL_CHANNELS.resolveLinks, payload), JSON.stringify(payload).slice(0, 80)).rejects.toThrow('Malformed terminal link resolution');
    await expect(call(TERMINAL_CHANNELS.resolveLinks, { id: 'term-1', paths: ['a'] }, foreign)).rejects.toThrow('Rejected');
    expect(terminal['resolveLinks']).toHaveBeenCalledOnce();
  });

  it('opens a link only with an integer line and column in range, or none', () => {
    send(TERMINAL_CHANNELS.openLink, { id: 'term-1', path: 'src/app.ts', line: 42, column: 7 });
    send(TERMINAL_CHANNELS.openLink, { id: 'term-1', path: 'src', line: null, column: null });
    for (const payload of [
      { id: 'term-1', path: 'src/app.ts', line: 0, column: null },
      { id: 'term-1', path: 'src/app.ts', line: 1.5, column: null },
      { id: 'term-1', path: 'src/app.ts', line: MAX_TERMINAL_LINK_POSITION + 1, column: null },
      { id: 'term-1', path: 'src/app.ts', line: 1, column: -1 },
      { id: 'term-1', path: 'src/app.ts', line: 1 },
      { id: 'term-1', path: '', line: null, column: null },
      { id: 'term-1', path: 'a'.repeat(MAX_TERMINAL_LINK_PATH_LENGTH + 1), line: null, column: null },
    ]) send(TERMINAL_CHANNELS.openLink, payload);
    expect(terminal['openLink']!.mock.calls).toEqual([
      [{ id: 'term-1', path: 'src/app.ts', line: 42, column: 7 }],
      [{ id: 'term-1', path: 'src', line: null, column: null }],
    ]);
  });

  it('splits and unsplits by terminal id only, and passes pane sizes only as a group id with finite numbers', () => {
    send(TERMINAL_CHANNELS.split, { id: 'term-1' });
    send(TERMINAL_CHANNELS.split, { id: 'term-1', cwd: 'C:\\' });
    send(TERMINAL_CHANNELS.split, { id: 'term-1', profileId: 'cmd' });
    send(TERMINAL_CHANNELS.split, { id: '../term-1' });
    send(TERMINAL_CHANNELS.unsplit, { id: 'term-2' });
    send(TERMINAL_CHANNELS.unsplit, 'term-2');
    expect(terminal['split']!.mock.calls).toEqual([['term-1']]);
    expect(terminal['unsplit']!.mock.calls).toEqual([['term-2']]);
    send(TERMINAL_CHANNELS.resizePanes, { groupId: 'group-1', sizes: [0.25, 0.75] });
    send(TERMINAL_CHANNELS.resizePanes, { groupId: 'group-10', sizes: [1] });
    for (const payload of [
      { groupId: 'group-0', sizes: [1] },
      { groupId: 'group-01', sizes: [1] },
      { groupId: 'group-1', sizes: [0.5, Number.POSITIVE_INFINITY] },
      { groupId: 'group-1', sizes: ['0.5', 0.5] },
      { groupId: 'group-1', sizes: Array.from({ length: MAX_TERMINAL_GROUP_PANES + 1 }, () => 1 / (MAX_TERMINAL_GROUP_PANES + 1)) },
      { groupId: 'group-1', sizes: [] },
      { groupId: 'term-1', sizes: [1] },
      { groupId: 'group-1x', sizes: [1] },
      { groupId: 'group-1', sizes: [1], paneIds: ['term-1'] },
      { groupId: 'group-1', sizes: { 0: 1, length: 1 } },
    ]) send(TERMINAL_CHANNELS.resizePanes, payload);
    expect(terminal['resizePanes']!.mock.calls).toEqual([['group-1', [0.25, 0.75]], ['group-10', [1]]]);
    expect(lines.filter((line) => line.includes(TERMINAL_CHANNELS.resizePanes))).toHaveLength(1);
  });

  it('passes a move only as one closed kind with exactly its fields, bounded ids, a known side and a delta of one, answering whether main took it', async () => {
    terminal['move'] = vi.fn((move: { kind: string }) => move.kind !== 'detach');
    const valid = [
      { kind: 'reorder', id: 'term-1', target: 'term-2', side: 'before' },
      { kind: 'join', id: 'term-123456789012345', target: 'term-2', side: 'after' },
      { kind: 'detach', id: 'term-1' },
      { kind: 'step', id: 'term-1', delta: -1 },
      { kind: 'step', id: 'term-1', delta: 1 },
      { kind: 'toEditor', id: 'term-1' },
      { kind: 'toEditor', id: 'term-1', toIndex: 0 },
      { kind: 'toEditor', id: 'term-1', toIndex: 7 },
    ];
    const answers = [];
    for (const payload of valid) answers.push(await call(TERMINAL_CHANNELS.move, payload));
    expect(answers).toEqual(valid.map((move) => move.kind !== 'detach'));
    for (const payload of [
      { kind: 'swap', id: 'term-1', target: 'term-2', side: 'before' },
      { kind: 'reorder', id: 'term-1', target: 'term-2', side: 'left' },
      { kind: 'reorder', id: 'term-1', target: 'term-2' },
      { kind: 'join', id: 'term-1', target: '../term-2', side: 'after' },
      { kind: 'join', id: `term-${'1'.repeat(16)}`, target: 'term-2', side: 'after' },
      { kind: 'join', id: 'term-1', target: 'term-2', side: 'after', groupId: 'group-1' },
      { kind: 'detach', id: 'term-1', target: 'term-2' },
      { kind: 'detach' },
      { kind: 'toEditor', id: 'term-1', target: 'term-2' },
      { kind: 'toEditor', id: '../term-1' },
      { kind: 'toEditor', id: 'term-1', toIndex: -1 },
      { kind: 'toEditor', id: 'term-1', toIndex: 1.5 },
      { kind: 'toEditor', id: 'term-1', toIndex: '1' },
      { kind: 'toEditor', id: 'term-1', toIndex: null },
      { kind: 'toEditor', id: 'term-1', toIndex: MAX_EDITOR_TAB_INDEX + 1 },
      { kind: 'detach', id: 'term-1', toIndex: 0 },
      { kind: 'step', id: 'term-1', delta: 2 },
      { kind: 'step', id: 'term-1', delta: 0 },
      { kind: 'step', id: 'term-1', delta: '1' },
      { kind: 'step', id: 'term-1', delta: 1, index: 0 },
      { id: 'term-1' },
      'term-1',
      null,
    ]) await expect(call(TERMINAL_CHANNELS.move, payload), JSON.stringify(payload)).rejects.toThrow('Malformed terminal move');
    expect(terminal['move']!.mock.calls).toEqual(valid.map((move) => [move]));
    await expect(call(TERMINAL_CHANNELS.move, valid[0], foreign)).rejects.toThrow('Rejected');
    send(TERMINAL_CHANNELS.joinPick, { id: 'term-2' });
    send(TERMINAL_CHANNELS.joinPick, { id: 'term-2', ids: ['term-3'] });
    send(TERMINAL_CHANNELS.joinPick, 'term-2');
    expect(terminal['joinPick']!.mock.calls).toEqual([['term-2']]);
  });

  it('renames with a trimmed, bounded name without control or bidi characters, and opens the pickers by id', () => {
    send(TERMINAL_CHANNELS.rename, { id: 'term-1', name: '  build  ' });
    send(TERMINAL_CHANNELS.rename, { id: 'term-1', name: '' });
    for (const name of ['x'.repeat(MAX_TERMINAL_NAME_LENGTH + 1), 'a\nb', 'evil\u202Etxt', 5]) send(TERMINAL_CHANNELS.rename, { id: 'term-1', name });
    send(TERMINAL_CHANNELS.rename, { id: 'term-1', name: 'x', color: 'red' });
    expect(terminal['rename']!.mock.calls).toEqual([['term-1', 'build'], ['term-1', null]]);
    send(TERMINAL_CHANNELS.pickIcon, { id: 'term-1' });
    send(TERMINAL_CHANNELS.pickColor, { id: 'term-1' });
    send(TERMINAL_CHANNELS.pickColor, { id: 'term-1', color: 'red' });
    send(TERMINAL_CHANNELS.selectDefaultProfile, undefined);
    expect(terminal['pickIcon']).toHaveBeenCalledWith('term-1');
    expect(terminal['pickColor']).toHaveBeenCalledOnce();
    expect(terminal['selectDefaultProfile']).toHaveBeenCalledOnce();
  });

  it('passes Add to Chat only as a selection without a command id or a command with one, its text within the cap', () => {
    terminal['addToChat'] = vi.fn();
    const ok = { id: 'term-1', source: 'command', commandId: 3, text: 'FAIL\nsrc/a.test.ts', omittedLines: 12 };
    send(TERMINAL_CHANNELS.addToChat, ok);
    send(TERMINAL_CHANNELS.addToChat, { ...ok, source: 'selection', commandId: null, omittedLines: 0 });
    for (const payload of [
      { ...ok, commandId: null },
      { ...ok, source: 'selection' },
      { ...ok, source: 'file' },
      { ...ok, commandId: 0 },
      { ...ok, commandId: 1.5 },
      { ...ok, text: 'x'.repeat(MAX_TERMINAL_ATTACHMENT_CHARS + 1) },
      { ...ok, omittedLines: -1 },
      { ...ok, omittedLines: MAX_TERMINAL_ATTACHMENT_OMITTED_LINES + 1 },
      { ...ok, id: 'term-x' },
      { ...ok, label: 'Terminal: rm -rf' },
    ]) send(TERMINAL_CHANNELS.addToChat, payload);
    send(TERMINAL_CHANNELS.addToChat, ok, foreign);
    expect(terminal['addToChat']!.mock.calls).toEqual([[ok], [{ ...ok, source: 'selection', commandId: null, omittedLines: 0 }]]);
  });

  it('sends a palette buffer command to its own page after focusing it', () => {
    contents.emit('did-finish-load');
    contents.focus.mockClear();
    contents.send.mockClear();
    shell.runTerminalAction('term-1', 'copyLastCommandOutput');
    expect(contents.focus).toHaveBeenCalledOnce();
    expect(contents.send.mock.calls.at(-1)).toEqual([TERMINAL_CHANNELS.runAction, { id: 'term-1', action: 'copyLastCommandOutput' }]);
  });

  it('focuses its own page before it starts a rename or reveals a folder, and asks for a paste without focusing', () => {
    contents.emit('did-finish-load');
    contents.focus.mockClear();
    shell.startTerminalRename('term-1');
    expect(contents.focus).toHaveBeenCalledOnce();
    expect(contents.send).toHaveBeenLastCalledWith(TERMINAL_CHANNELS.startRename, { id: 'term-1' });
    contents.send.mockClear();
    shell.revealInFiles({ projectKey: 'p', relativePath: 'src' });
    // A hidden sidebar shows first, and the state saying so reaches the shell before the reveal.
    expect(showSidebar).toHaveBeenCalledOnce();
    expect(showSidebar.mock.invocationCallOrder[0]).toBeLessThan(contents.send.mock.invocationCallOrder[0]!);
    expect(contents.send.mock.calls.map(([channel]) => channel)).toEqual([SHELL_CHANNELS.state, TERMINAL_CHANNELS.revealInFiles]);
    expect(contents.send).toHaveBeenLastCalledWith(TERMINAL_CHANNELS.revealInFiles, { projectKey: 'p', relativePath: 'src' });
    contents.focus.mockClear();
    shell.requestTerminalPaste('term-1');
    expect(contents.focus).not.toHaveBeenCalled();
    expect(contents.send).toHaveBeenLastCalledWith(TERMINAL_CHANNELS.requestPaste, { id: 'term-1' });
  });

  it('asks for the terminal state on each page load, and sends the shell state before a focus', () => {
    contents.emit('did-finish-load');
    expect(terminal['shellLoaded']).toHaveBeenCalledOnce();
    contents.send.mockClear();
    shell.focusTerminal('term-1');
    expect(contents.send.mock.calls.map(([channel]) => channel)).toEqual([SHELL_CHANNELS.state, TERMINAL_CHANNELS.focus]);
    expect(contents.send).toHaveBeenLastCalledWith(TERMINAL_CHANNELS.focus, { id: 'term-1' });
  });

  it('reports each focus a user\'s action gives the page, and none that an open or a part\'s return gives', () => {
    const given: Array<() => void> = [
      () => shell.focusTerminal('term-1'),
      () => shell.startTerminalRename('term-1'),
      () => shell.runTerminalAction('term-1', 'copyLastCommandOutput'),
      () => shell.revealInFiles({ projectKey: 'p', relativePath: 'src' }),
      () => shell.searchCommand({ command: 'focusNextResult' } as unknown as Parameters<ShellHost['searchCommand']>[0]),
      () => shell.focusSearch({ replace: false }),
      () => shell.scmCommand({ command: 'chooseAccount', repoId: 'r' }),
    ];
    for (const [index, give] of given.entries()) {
      give();
      expect(userFocused).toHaveBeenCalledTimes(index + 1);
    }
    shell.focusEditorTab('tab-1');
    shell.focusPart('editor');
    expect(userFocused).toHaveBeenCalledTimes(given.length);
  });
});

describe('ShellHost source control channels', () => {
  const contents = Object.assign(new EventEmitter(), {
    id: 1,
    mainFrame: { url: SHELL_PAGE_URL, parent: null },
    loadURL: vi.fn(async () => undefined),
    getZoomFactor: () => 1,
    isFocused: () => false,
    isDestroyed: () => false,
    isCrashed: () => false,
    send: vi.fn(),
  });
  const window = { webContents: contents, isDestroyed: () => false } as never;
  const own = { sender: contents, senderFrame: contents.mainFrame };
  const foreigners = [
    { sender: { id: 2 }, senderFrame: { url: SHELL_PAGE_URL, parent: null } },
    { sender: contents, senderFrame: { url: SHELL_PAGE_URL, parent: {} } },
    { sender: contents, senderFrame: { url: 'app://damocles/webview/index.html', parent: null } },
  ];

  it('refuses every damocles:scm:* and damocles:review:* invoke from a sender other than the window page\'s main frame, before main sees it', async () => {
    ipc.handlers.clear();
    ipc.listeners.clear();
    contents.removeAllListeners();
    const scm = Object.fromEntries(['state', 'select', 'run', 'commit', 'generateMessage', 'fileDiff', 'copy', 'commitInput', 'amend', 'artifacts', 'quickDiffBase', 'blame', 'timeline', 'history', 'commitDetails', 'mergeInputs', 'mergeFile', 'resource'].map((name) => [name, vi.fn(async () => ({ ok: true }))]));
    const review = Object.fromEntries(['fileDiff', 'setScope', 'send', 'discard', 'setDrafts'].map((name) => [name, vi.fn(async () => ({ ok: true }))]));
    new ShellHost(window, { scm, review } as unknown as ShellActions, () => undefined, () => undefined);
    const invokes = [...Object.values(SCM_CHANNELS), ...Object.values(REVIEW_CHANNELS)].filter((channel) => ipc.handlers.has(channel));
    expect(invokes).toHaveLength(23);
    for (const channel of invokes) {
      for (const sender of foreigners) await expect(Promise.resolve(ipc.handlers.get(channel)!(sender, { repoId: 'repo-1' })), channel).rejects.toThrow('Rejected');
    }
    for (const action of [...Object.values(scm), ...Object.values(review)]) expect(action).not.toHaveBeenCalled();
    await ipc.handlers.get(SCM_CHANNELS.commitInput)!(own, { repoId: 'repo-1' });
    expect(scm['commitInput']).toHaveBeenCalledWith({ repoId: 'repo-1' });
  });
});

describe('Files transfer payloads', () => {
  it('takes a copy-in with exactly its fields and bounded paths, and refuses anything else', () => {
    const request = { projectKey: 'p', relativeDir: 'src', paths: ['/a', '/b'], withoutPath: 1, origin: 'drop' };
    expect(parseFilesCopyIn(request)).toEqual(request);
    expect(parseFilesCopyIn({ ...request, relativeDir: '' })).toEqual({ ...request, relativeDir: '' });
    for (const bad of [
      { ...request, extra: 1 },
      { ...request, relativeDir: '../x' },
      { ...request, paths: [''] },
      { ...request, paths: ['x'.repeat(MAX_COPY_IN_PATH_LENGTH + 1)] },
      { ...request, paths: '/a' },
      { ...request, withoutPath: -1 },
      { ...request, withoutPath: 1.5 },
      { ...request, origin: 'target' },
    ]) expect(parseFilesCopyIn(bad), JSON.stringify(bad).slice(0, 80)).toBeUndefined();
    // a drop past MAX_COPY_IN_PATHS parses, so main can refuse it with a notice
    expect(parseFilesCopyIn({ ...request, paths: Array.from({ length: MAX_COPY_IN_PATHS + 1 }, () => '/a') })?.paths).toHaveLength(MAX_COPY_IN_PATHS + 1);
  });

  it('takes FileRefs with exactly their fields and distinct, confined, bounded paths, and refuses anything else', () => {
    const refs = { projectKey: 'p', relativePaths: ['src', 'README.md', 'srcs/a.ts'] };
    expect(parseFileRefs(refs)).toEqual(refs);
    expect(parseFileRefs(refs)!.relativePaths).not.toBe(refs.relativePaths);
    for (const bad of [
      { ...refs, extra: 1 },
      { projectKey: 'p' },
      { relativePaths: ['a'] },
      { ...refs, projectKey: '' },
      { ...refs, relativePaths: [] },
      { ...refs, relativePaths: 'src' },
      { ...refs, relativePaths: [''] },
      { ...refs, relativePaths: ['src', ''] },
      { ...refs, relativePaths: ['src', 'src'] },
      { ...refs, relativePaths: ['src', 'src/a.ts'] },
      { ...refs, relativePaths: ['src/a/b.ts', 'src/a'] },
      { ...refs, relativePaths: ['../secret'] },
      { ...refs, relativePaths: ['src/../../secret'] },
      { ...refs, relativePaths: ['/etc/passwd'] },
      { ...refs, relativePaths: ['C:\\Windows'] },
      { ...refs, relativePaths: ['a\\b'] },
      { ...refs, relativePaths: [7] },
      { ...refs, relativePaths: ['a'.repeat(4097)] },
      { ...refs, relativePaths: Array.from({ length: MAX_COPY_IN_REQUEST_PATHS + 1 }, (_, index) => `f${index}`) },
      'src',
      null,
    ]) expect(parseFileRefs(bad), JSON.stringify(bad)?.slice(0, 80)).toBeUndefined();
    // past MAX_COPY_IN_PATHS it parses, so the action can refuse it with its notice
    expect(parseFileRefs({ projectKey: 'p', relativePaths: Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`) })?.relativePaths).toHaveLength(MAX_COPY_IN_PATHS + 1);
  });

  it('takes a row drop and a clipboard set with exact FileRefs and an exact folder only', () => {
    const from = { projectKey: 'p', relativePaths: ['src/app.ts', 'README.md'] };
    const toDir = { projectKey: 'p', relativePath: '' };
    expect(parseFilesDropRow({ from, toDir, copy: false })).toEqual({ from, toDir, copy: false });
    expect(parseFilesDropRow({ from, toDir, copy: false })!.from.relativePaths).not.toBe(from.relativePaths);
    expect(parseFilesClipboardSet({ op: 'cut', refs: from })).toEqual({ op: 'cut', refs: from });
    expect(parseFilesClipboardSet({ op: 'cut', refs: from })!.refs.relativePaths).not.toBe(from.relativePaths);
    const badRefs = [
      { projectKey: 'p', relativePath: 'src/app.ts' },
      { ...from, extra: 1 },
      { ...from, relativePaths: [] },
      { ...from, relativePaths: [''] },
      { ...from, relativePaths: ['src', 'src/app.ts'] },
      { ...from, relativePaths: ['a.ts', 'a.ts'] },
      { ...from, relativePaths: [['a.ts']] },
      { ...from, relativePaths: Array.from({ length: MAX_COPY_IN_REQUEST_PATHS + 1 }, (_, index) => `f${index}`) },
    ];
    for (const bad of badRefs) {
      expect(parseFilesDropRow({ from: bad, toDir, copy: false }), JSON.stringify(bad).slice(0, 80)).toBeUndefined();
      expect(parseFilesClipboardSet({ op: 'copy', refs: bad }), JSON.stringify(bad).slice(0, 80)).toBeUndefined();
    }
    for (const bad of [
      { from, toDir, copy: false, extra: 1 },
      { from, toDir: { ...toDir, extra: 1 }, copy: true },
      { from, toDir: { projectKey: 'p', relativePath: '../x' }, copy: true },
      { from, toDir, copy: 'yes' },
      { from: { from }, toDir, copy: false },
    ]) expect(parseFilesDropRow(bad), JSON.stringify(bad)).toBeUndefined();
    for (const bad of [
      { op: 'move', refs: from },
      { op: 'cut', ref: from },
      { op: 'cut', refs: from, extra: 1 },
      { op: 'cut', refs: { refs: from } },
    ]) expect(parseFilesClipboardSet(bad), JSON.stringify(bad)).toBeUndefined();
    // past MAX_COPY_IN_PATHS both parse, so the action refuses them with its notice
    const many = { projectKey: 'p', relativePaths: Array.from({ length: MAX_COPY_IN_PATHS + 1 }, (_, index) => `f${index}`) };
    expect(parseFilesDropRow({ from: many, toDir, copy: true })?.from.relativePaths).toHaveLength(MAX_COPY_IN_PATHS + 1);
    expect(parseFilesClipboardSet({ op: 'cut', refs: many })?.refs.relativePaths).toHaveLength(MAX_COPY_IN_PATHS + 1);
  });
});

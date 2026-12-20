import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MenuItemConstructorOptions } from 'electron';

const electron = vi.hoisted(() => ({ template: [] as MenuItemConstructorOptions[], menu: null as { getMenuItemById(id: string): { enabled: boolean } | null } | null }));

vi.mock('electron', () => ({
  Menu: {
    buildFromTemplate: (template: MenuItemConstructorOptions[]) => {
      electron.template = template;
      return {};
    },
    setApplicationMenu: vi.fn(),
    getApplicationMenu: () => electron.menu,
  },
}));

import { GIT_COMMAND_IDS } from '../commands';
import { installApplicationMenu, installedTerminalPassKeys, MENU_IDS, shellShortcutLabels, updateMenuState, type MenuActions, type MenuState } from '../menu';
import { createDesktopLocalizationService } from '../../local-services/localization-service';
import { NO_SCM_MENU_STATE } from '../scm/scm-host';

function flatten(items: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [item, ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])]);
}

const calls: string[] = [];
const actions = new Proxy({} as MenuActions, {
  get: (_target, name: string) => (...args: unknown[]) => calls.push([name, ...args.map((arg) => (typeof arg === 'object' ? JSON.stringify(arg) : arg))].join(':')),
});

const CHAT: MenuState = { chat: true, liveChat: true, artifacts: true, editor: false, browser: true, page: false, focus: 'chat', updateCheck: true, terminalCreate: true, terminal: undefined, terminalEditor: false, terminalTask: false, terminalSplit: false, terminalJoin: false, terminalInput: false, search: { editorActive: false, viewHasSearch: false, viewHasResults: false, viewRunning: false, viewVisible: false }, scm: NO_SCM_MENU_STATE, editorKind: undefined, pdfPrint: false, pdfSaveCopy: false, editorDocument: undefined, editorGit: null, selectedChatHasChanges: false, finishedDesign: false, worktree: undefined, handOff: undefined, newChatInWorktree: undefined, remoteHostConnected: false, remoteHostSaved: false, clientCertificateSite: false, locatableProject: false };
const NONE: MenuState = { chat: false, liveChat: false, artifacts: false, editor: false, browser: false, page: false, focus: undefined, updateCheck: false, terminalCreate: false, terminal: undefined, terminalEditor: false, terminalTask: false, terminalSplit: false, terminalJoin: false, terminalInput: false, search: { editorActive: false, viewHasSearch: false, viewHasResults: false, viewRunning: false, viewVisible: false }, scm: NO_SCM_MENU_STATE, editorKind: undefined, pdfPrint: false, pdfSaveCopy: false, editorDocument: undefined, editorGit: null, selectedChatHasChanges: false, finishedDesign: false, worktree: undefined, handOff: undefined, newChatInWorktree: undefined, remoteHostConnected: false, remoteHostSaved: false, clientCertificateSite: false, locatableProject: false };
const EDITOR: MenuState = { ...CHAT, editor: true, focus: 'editor', editorKind: 'code', editorDocument: { writable: true, formattable: true } };

function build(platform: NodeJS.Platform, state: MenuState, language: 'en' | 'el' = 'en'): MenuItemConstructorOptions[] {
  installApplicationMenu([], actions, createDesktopLocalizationService(process.cwd(), language, () => undefined), state, platform);
  return flatten(electron.template);
}

const byId = (items: MenuItemConstructorOptions[], id: string): MenuItemConstructorOptions => {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) throw new Error(`no ${id}`);
  return item;
};

beforeEach(() => {
  calls.length = 0;
  electron.menu = null;
});

describe('application menu', () => {
  it('binds the three contributed keybindings and the chat and window accelerators', () => {
    const items = build('win32', CHAT);
    expect(byId(items, MENU_IDS.openChat).accelerator).toBe('CmdOrCtrl+Shift+U');
    expect(byId(items, MENU_IDS.togglePromptNavigator).accelerator).toBe('CmdOrCtrl+K');
    expect(byId(items, MENU_IDS.toggleBrowserDevTools).accelerator).toBe('F12');
    expect(byId(items, MENU_IDS.newBrowserPage).accelerator).toBeUndefined();
    expect(byId(items, MENU_IDS.focusNextPart).accelerator).toBe('F6');
    expect(byId(items, MENU_IDS.focusPreviousPart).accelerator).toBe('Shift+F6');
    expect(byId(items, MENU_IDS.newChat).accelerator).toBe('CmdOrCtrl+N');
    expect(byId(items, MENU_IDS.toggleSidebar).accelerator).toBe('CmdOrCtrl+B');
    expect(byId(items, MENU_IDS.closeEditor).accelerator).toBe('CmdOrCtrl+W');
    expect(byId(items, MENU_IDS.save).accelerator).toBe('CmdOrCtrl+S');
    expect(byId(items, MENU_IDS.quickOpen).accelerator).toBe('CmdOrCtrl+P');
    expect(byId(items, MENU_IDS.toggleTerminal).accelerator).toBe('Ctrl+`');
    expect(byId(items, MENU_IDS.nextEditor)).toMatchObject({ accelerator: 'Ctrl+Tab', registerAccelerator: false });
    expect(byId(items, MENU_IDS.previousEditor)).toMatchObject({ accelerator: 'Ctrl+Shift+Tab', registerAccelerator: false });
    expect(byId(items, MENU_IDS.nextChat).accelerator).toBe('Ctrl+Tab');
    expect(byId(items, MENU_IDS.previousChat).accelerator).toBe('Ctrl+Shift+Tab');
    expect(byId(items, `${MENU_IDS.nextChat}.pageDown`)).toMatchObject({ accelerator: 'CmdOrCtrl+PageDown', visible: false, acceleratorWorksWhenHidden: true });
    expect(byId(items, `${MENU_IDS.previousChat}.pageUp`)).toMatchObject({ accelerator: 'CmdOrCtrl+PageUp', visible: false });
    expect(items.some((item) => item.accelerator === 'CmdOrCtrl+T')).toBe(false);
    expect(items.some((item) => item.accelerator === 'CmdOrCtrl+Shift+B')).toBe(false);
  });

  it('uses the Cmd variants on macOS and adds the app menu', () => {
    const items = build('darwin', NONE);
    expect(byId(items, MENU_IDS.nextChat).accelerator).toBe('Cmd+Shift+]');
    expect(byId(items, MENU_IDS.previousChat).accelerator).toBe('Cmd+Shift+[');
    expect(byId(items, `${MENU_IDS.nextChat}.ctrlTab`).accelerator).toBe('Ctrl+Tab');
    expect(electron.template[0]?.role).toBe('appMenu');
    expect(items.some((item) => item.id === 'damocles.quit')).toBe(false);
  });

  it('enables F12 only for an active page tab, New Browser Page only with the browser on, and Ctrl+K only for a chat tab', () => {
    let items = build('linux', CHAT);
    expect(byId(items, MENU_IDS.togglePromptNavigator).enabled).toBe(true);
    expect(byId(items, MENU_IDS.newBrowserPage).enabled).toBe(true);
    expect(byId(items, MENU_IDS.toggleBrowserDevTools).enabled).toBe(false);
    items = build('linux', { ...CHAT, page: true });
    expect(byId(items, MENU_IDS.toggleBrowserDevTools).enabled).toBe(true);
    items = build('linux', { ...CHAT, browser: false });
    expect(byId(items, MENU_IDS.newBrowserPage).enabled).toBe(false);
    items = build('linux', NONE);
    expect(byId(items, MENU_IDS.togglePromptNavigator).enabled).toBe(false);
    expect(byId(items, MENU_IDS.newBrowserPage).enabled).toBe(false);
  });

  it('enables Save, Save As, Format Document and Close Editor over a tab wherever focus is, and fires their keys only from the editor', () => {
    const editorItems = [MENU_IDS.save, MENU_IDS.saveAs, MENU_IDS.formatDocument, MENU_IDS.closeEditor];
    for (const id of editorItems) {
      for (const focus of ['editor', 'chat', 'sidebar', 'terminal', undefined] as const) expect(byId(build('win32', { ...EDITOR, focus }), id).enabled, `${id} ${focus}`).toBe(true);
      expect(byId(build('win32', { ...EDITOR, editor: false, editorKind: undefined, editorDocument: undefined }), id).enabled).toBe(false);
    }
    const press = (state: MenuState, id: string) => (byId(build('win32', state), id).click as (...args: unknown[]) => void)(undefined, undefined, { triggeredByAccelerator: true });
    for (const id of editorItems) press({ ...EDITOR, focus: 'chat' }, id);
    expect(calls).toEqual([]);
    for (const id of editorItems) press(EDITOR, id);
    for (const id of editorItems) (byId(build('win32', { ...EDITOR, focus: undefined }), id).click as () => void)();
    expect(calls).toEqual(['saveEditor', 'saveEditorAs', 'formatDocument', 'closeEditor', 'saveEditor', 'saveEditorAs', 'formatDocument', 'closeEditor']);
    expect(byId(build('win32', EDITOR), MENU_IDS.nextEditor).enabled).toBe(true);
    expect(byId(build('win32', CHAT), MENU_IDS.nextEditor).enabled).toBe(false);
  });

  it("follows the active tab's document as the active tab changes: none for a preview, page or terminal, Save As only for a read-only one", () => {
    const enabled = new Map<string, boolean>();
    electron.menu = { getMenuItemById: (id) => ({ set enabled(value: boolean) { enabled.set(id, value); }, get enabled() { return enabled.get(id) ?? true; } }) };
    const ids = [MENU_IDS.save, MENU_IDS.saveAs, MENU_IDS.formatDocument, MENU_IDS.closeEditor];
    const shown = (): Array<boolean | undefined> => ids.map((id) => enabled.get(id));
    build('win32', EDITOR);
    for (const kind of ['terminal', 'browser', 'designPreview', 'markdownPreview', 'htmlPreview'] as const) {
      updateMenuState({ ...EDITOR, editorKind: kind, editorDocument: undefined });
      expect(shown(), kind).toEqual([false, false, false, true]);
      updateMenuState(EDITOR);
      expect(shown(), kind).toEqual([true, true, true, true]);
    }
    updateMenuState({ ...EDITOR, editorKind: 'code', editorDocument: { writable: false, formattable: false } });
    expect(shown()).toEqual([false, true, false, true]);
  });

  it('never runs an item from a key it only shows, which macOS registers as a key equivalent anyway', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const items = build(platform, { ...EDITOR, terminal: 'running', focus: 'terminal' });
      for (const id of [MENU_IDS.nextEditor, MENU_IDS.previousEditor, MENU_IDS.scrollToPreviousTerminalCommand, MENU_IDS.scrollToNextTerminalCommand]) {
        expect(byId(items, id).enabled, `${platform} ${id}`).toBe(true);
        (byId(items, id).click as (...args: unknown[]) => void)(undefined, undefined, { triggeredByAccelerator: true });
      }
    }
    expect(calls).toEqual([]);
  });

  it('has no Close Page: Ctrl+W belongs to Close Editor alone', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const items = build(platform, EDITOR);
      expect(items.some((item) => item.id === 'damocles.closePage')).toBe(false);
      expect(items.filter((item) => item.accelerator === 'CmdOrCtrl+W')).toHaveLength(1);
    }
  });

  it('routes Ctrl+Tab by focus only when the accelerator fired, and a menu click always picks a chat', () => {
    const items = build('win32', EDITOR);
    const click = (id: string, event?: { triggeredByAccelerator: boolean }) => (byId(items, id).click as (...args: unknown[]) => void)(undefined, undefined, event);
    click(MENU_IDS.nextChat, { triggeredByAccelerator: true });
    click(MENU_IDS.previousChat, { triggeredByAccelerator: true });
    click(MENU_IDS.nextChat, { triggeredByAccelerator: false });
    click(MENU_IDS.nextEditor);
    expect(calls).toEqual(['relativeByKeyboard:1', 'relativeByKeyboard:-1', 'selectRelativeChat:1', 'cycleEditor:1']);
  });

  it('keeps New Chat, Toggle Sidebar and Settings unique and labels them per platform for the shell', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const accelerators = build(platform, CHAT).flatMap((item) => (typeof item.accelerator === 'string' ? [item.accelerator] : []));
      expect(accelerators.filter((accelerator) => accelerator === 'CmdOrCtrl+N')).toHaveLength(1);
      expect(accelerators.filter((accelerator) => accelerator === 'CmdOrCtrl+B')).toHaveLength(1);
      expect(accelerators.filter((accelerator) => accelerator === 'CmdOrCtrl+,')).toHaveLength(1);
    }
    expect(shellShortcutLabels('win32')).toEqual({
      newChat: 'Ctrl+N', newChatInWorktree: 'Shift+Alt+N', toggleSidebar: 'Ctrl+B', settings: 'Ctrl+,', quickOpen: 'Ctrl+P', toggleTerminal: 'Ctrl+`', newTerminal: 'Ctrl+Shift+`', splitTerminal: 'Ctrl+Shift+5', closeEditor: 'Ctrl+W', moveTabLeft: 'Ctrl+Shift+PageUp', moveTabRight: 'Ctrl+Shift+PageDown', searchAgain: 'Ctrl+Shift+R', toggleQueryDetails: 'Ctrl+Shift+J', focusNextSearchResult: 'F4',
      editorMenu: { goToDefinition: 'F12', goToReferences: 'Shift+F12', renameSymbol: 'F2', changeAllOccurrences: 'Ctrl+F2', formatDocument: 'Shift+Alt+F', cut: 'Ctrl+X', copy: 'Ctrl+C', paste: 'Ctrl+V', commandPalette: 'Ctrl+Shift+P' },
    });
    expect(shellShortcutLabels('darwin')).toEqual({
      newChat: '⌘N', newChatInWorktree: '⌥⌘N', toggleSidebar: '⌘B', settings: '⌘,', quickOpen: '⌘P', toggleTerminal: '⌃`', newTerminal: '⌃⇧`', splitTerminal: '⌘\\', closeEditor: '⌘W', moveTabLeft: '⌃⇧PageUp', moveTabRight: '⌃⇧PageDown', searchAgain: '⇧⌘R', toggleQueryDetails: '⇧⌘J', focusNextSearchResult: 'F4',
      editorMenu: { goToDefinition: 'F12', goToReferences: '⇧F12', renameSymbol: 'F2', changeAllOccurrences: '⌘F2', formatDocument: '⌥⇧F', cut: '⌘X', copy: '⌘C', paste: '⌘V', commandPalette: '⇧⌘P' },
    });
  });

  it('opens the settings from the app menu on macOS and from File elsewhere', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      calls.length = 0;
      const items = build(platform, CHAT);
      const menu = items.find((item) => Array.isArray(item.submenu) && item.submenu.some((child) => child.id === MENU_IDS.openSettings));
      expect(menu?.id).toBe(platform === 'darwin' ? 'damocles.menu.app' : 'damocles.menu.file');
      byId(items, MENU_IDS.openSettings).click?.(undefined as never, undefined, undefined as never);
      expect(calls).toEqual(['openSettings']);
    }
  });

  it('puts About, Release Notes and Check for Updates in Help, or in the app menu instead of the about role on macOS', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      calls.length = 0;
      build(platform, CHAT);
      const menu = electron.template.find((item) => Array.isArray(item.submenu) && item.submenu.some((child) => child.id === MENU_IDS.about))!;
      expect(menu.id).toBe(platform === 'darwin' ? 'damocles.menu.app' : 'damocles.menu.help');
      if (platform !== 'darwin') expect(electron.template.at(-1)).toBe(menu);
      const items = flatten(electron.template);
      expect(items.some((item) => item.role === 'about')).toBe(false);
      expect(items.filter((item) => item.id === MENU_IDS.about)).toHaveLength(1);
      for (const id of [MENU_IDS.about, MENU_IDS.releaseNotes, MENU_IDS.checkForUpdates]) (byId(items, id).click as () => void)();
      expect(calls).toEqual(['about', 'releaseNotes', 'checkForUpdates']);
    }
  });

  it('enables Check for Updates only while the update state takes a check', () => {
    expect(byId(build('win32', CHAT), MENU_IDS.checkForUpdates).enabled).toBe(true);
    expect(byId(build('darwin', NONE), MENU_IDS.checkForUpdates).enabled).toBe(false);
  });

  it('has the Edit and Window roles on every platform and never a Chromium DevTools role', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const items = build(platform, CHAT);
      expect(items.map((item) => item.role)).toEqual(expect.arrayContaining(['editMenu', 'windowMenu', 'copy', 'selectAll']));
      expect(items.some((item) => item.role === 'toggleDevTools' || item.role === 'viewMenu' || item.role === 'forceReload' || item.role === 'reload')).toBe(false);
    }
  });

  it('pastes through main instead of the paste roles, which would hand the clipboard to a focused terminal\'s page', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const items = build(platform, CHAT);
      expect(items.some((item) => item.role === 'paste' || item.role === 'pasteAndMatchStyle'), platform).toBe(false);
      expect(byId(items, 'damocles.edit.paste')).toMatchObject({ label: 'Paste', accelerator: 'CmdOrCtrl+V' });
      (byId(items, 'damocles.edit.paste').click as () => void)();
    }
    (byId(build('darwin', CHAT), 'damocles.edit.pasteAndMatchStyle').click as () => void)();
    expect(build('win32', CHAT).some((item) => item.id === 'damocles.edit.pasteAndMatchStyle')).toBe(false);
    expect(calls).toEqual(['paste:false', 'paste:false', 'paste:false', 'paste:true']);
  });

  it('puts the terminal palette commands in View › Terminal and routes them to the active terminal', () => {
    const items = build('win32', { ...CHAT, terminal: 'running' });
    for (const id of [
      MENU_IDS.newTerminalWithProfile,
      MENU_IDS.selectDefaultTerminalProfile,
      MENU_IDS.renameTerminal,
      MENU_IDS.changeTerminalIcon,
      MENU_IDS.changeTerminalColor,
      MENU_IDS.focusNextTerminal,
      MENU_IDS.focusPreviousTerminal,
      MENU_IDS.killAllTerminals,
    ]) {
      expect(byId(items, id).enabled, id).toBe(true);
      expect(byId(items, id).accelerator, id).toBeUndefined();
      (byId(items, id).click as () => void)();
    }
    expect(calls).toEqual(['newTerminal', 'selectDefaultTerminalProfile', 'renameTerminal', 'changeTerminalIcon', 'changeTerminalColor', 'focusRelativeTerminal:1', 'focusRelativeTerminal:-1', 'killAllTerminals']);
    const none = build('win32', { ...CHAT, terminal: undefined });
    for (const id of [MENU_IDS.renameTerminal, MENU_IDS.changeTerminalIcon, MENU_IDS.changeTerminalColor, MENU_IDS.focusNextTerminal, MENU_IDS.killAllTerminals]) expect(byId(none, id).enabled, id).toBe(false);
    expect(byId(none, MENU_IDS.selectDefaultTerminalProfile).enabled).toBe(true);
  });

  it('puts a PDF tab\'s zoom items in View › PDF and Find in PDF in Edit, keeping their keys, and leaves Focus Next Part with the editor items', () => {
    const PDF: MenuState = { ...EDITOR, editorKind: 'pdf', editorDocument: undefined };
    for (const [language, pdf, find] of [['en', 'PDF', 'Find in PDF'], ['el', 'PDF', 'Εύρεση στο PDF']] as const) {
      build('win32', PDF, language);
      const menu = (id: string): MenuItemConstructorOptions[] => electron.template.find((candidate) => candidate.id === id)!.submenu as MenuItemConstructorOptions[];
      const submenu = menu('damocles.menu.view').find((item) => item.id === 'damocles.menu.pdf')!;
      expect(submenu.label, language).toBe(pdf);
      const zoom = submenu.submenu as MenuItemConstructorOptions[];
      expect(zoom.map((item) => [item.id, item.accelerator, item.enabled])).toEqual([
        [MENU_IDS.pdfFitWidth, 'CmdOrCtrl+0', true],
        [MENU_IDS.pdfZoomIn, 'CmdOrCtrl+=', true],
        [MENU_IDS.pdfZoomOut, 'CmdOrCtrl+-', true],
      ]);
      const editMenu = menu('damocles.menu.edit');
      expect(editMenu.find((item) => item.id === MENU_IDS.pdfFind), language).toMatchObject({ label: find, accelerator: 'CmdOrCtrl+F', enabled: true });
      const view = menu('damocles.menu.view').map((item) => item.id ?? item.type);
      expect(view.indexOf(MENU_IDS.focusNextPart)).toBe(view.indexOf(MENU_IDS.moveEditorRight) + 1);
      expect(view.filter((id) => id === MENU_IDS.pdfFitWidth)).toEqual([]);
    }
    expect(byId(build('win32', EDITOR), MENU_IDS.pdfZoomIn).enabled).toBe(false);
  });

  it('lists every git command once in View › Source Control, grouped by separators, enabled where the palette lists it', () => {
    const OPEN: MenuState = { ...CHAT, scm: { ...NO_SCM_MENU_STATE, available: true, openRepositoryCount: 1, gitFound: true, allowForcePush: true, stashStaged: true } };
    build('win32', OPEN);
    const view = electron.template.find((menu) => menu.id === 'damocles.menu.view')!.submenu as MenuItemConstructorOptions[];
    const submenu = view.find((item) => item.id === 'damocles.menu.sourceControl')!.submenu as MenuItemConstructorOptions[];
    const ids = submenu.filter((item) => item.type !== 'separator').map((item) => item.id);
    expect([...ids].sort()).toEqual([...GIT_COMMAND_IDS].sort());
    const groups = submenu.map((item) => (item.type === 'separator' ? '|' : item.id)).join(' ').split('|').map((group) => group.trim().split(' '));
    expect(groups.length).toBeGreaterThan(5);
    expect(groups.every((group) => group.length > 0 && group[0] !== '')).toBe(true);
    const groupOf = (id: string): number => groups.findIndex((group) => group.includes(id));
    expect(groupOf(MENU_IDS.gitViewChanges)).not.toBe(groupOf(MENU_IDS.gitOpenChange));
    expect(groupOf(MENU_IDS.gitCommitAmend)).not.toBe(groupOf(MENU_IDS.gitCommit));
    expect(groupOf(MENU_IDS.gitShowOutput)).toBe(groups.length - 1);

    const items = new Map(submenu.map((item) => [item.id, item]));
    expect(items.get(MENU_IDS.gitRefresh)!.enabled).toBe(true);
    expect(items.get(MENU_IDS.gitCommitNoVerify)!.enabled).toBe(false);
    expect(items.get(MENU_IDS.gitReopenClosedRepositories)!.enabled).toBe(false);
    (items.get(MENU_IDS.gitStageAllTracked)!.click as () => void)();
    (items.get(MENU_IDS.gitViewStagedChanges)!.click as () => void)();
    expect(calls).toEqual(['scmRun:{"op":"stageAll","scope":"tracked"}', 'scmRun:{"op":"openGroupChanges","group":"index"}']);

    expect(items.get(MENU_IDS.gitPushForce)!.enabled).toBe(true);
    expect(items.get(MENU_IDS.gitClone)!.enabled).toBe(true);

    // the force push variants exist only while allowForcePush is on; Clone needs git alone, whatever the project's trust
    const noForce = build('win32', { ...OPEN, scm: { ...OPEN.scm, allowForcePush: false } });
    expect(noForce.map((item) => item.id).filter((id) => [MENU_IDS.gitPushForce, MENU_IDS.gitPushToForce, MENU_IDS.gitPushWithTagsForce].includes(id as never))).toEqual([]);
    const untrusted = build('win32', { ...CHAT, scm: { ...NO_SCM_MENU_STATE, gitFound: true } });
    expect(byId(untrusted, MENU_IDS.gitClone).enabled).toBe(true);
    expect(byId(untrusted, MENU_IDS.gitPush).enabled).toBe(false);
    const running = build('win32', { ...OPEN, scm: { ...OPEN.scm, remoteRunning: true } });
    expect(byId(running, MENU_IDS.gitPull).enabled).toBe(false);

    const closed = build('win32', CHAT);
    expect(byId(closed, MENU_IDS.gitRefresh).enabled).toBe(false);
    expect(byId(closed, MENU_IDS.gitShowOutput).enabled).toBe(true);
  });

  it('titles the Source Control commit items by the commit box\'s amend mode, rebuilding the menu when it changes, and leaves the amend items out', () => {
    const OPEN: MenuState = { ...CHAT, scm: { ...NO_SCM_MENU_STATE, available: true, openRepositoryCount: 1 } };
    const enabledById = new Map<string, boolean>();
    electron.menu = { getMenuItemById: (id: string) => ({ set enabled(value: boolean) { enabledById.set(id, value); }, get enabled() { return enabledById.get(id) ?? true; } }) };
    let items = build('win32', OPEN);
    expect(byId(items, MENU_IDS.gitCommit).label).toBe('Commit');
    const template = electron.template;

    updateMenuState({ ...OPEN, focus: 'editor' });
    expect(electron.template).toBe(template);
    updateMenuState({ ...OPEN, scm: { ...OPEN.scm, amending: true } });
    expect(electron.template).not.toBe(template);
    items = flatten(electron.template);
    expect(byId(items, MENU_IDS.gitCommit).label).toBe('Commit (Amend)');
    expect(byId(items, MENU_IDS.gitCommitStagedSigned).label).toBe('Commit Staged (Amend, Signed Off)');
    expect(byId(items, MENU_IDS.gitCommitEmpty).label).toBe('Commit Empty (Amend)');
    for (const id of [MENU_IDS.gitCommitAmend, MENU_IDS.gitCommitAllAmend, MENU_IDS.gitCommitStagedAmendNoVerify]) expect(items.some((item) => item.id === id), id).toBe(false);
    const view = electron.template.find((menu) => menu.id === 'damocles.menu.view')!.submenu as MenuItemConstructorOptions[];
    const submenu = view.find((item) => item.id === 'damocles.menu.sourceControl')!.submenu as MenuItemConstructorOptions[];
    expect(submenu.every((item, index) => item.type !== 'separator' || (index > 0 && submenu[index - 1]!.type !== 'separator'))).toBe(true);
    (byId(items, MENU_IDS.gitCommit).click as (...args: unknown[]) => void)(undefined, undefined, {});
    expect(calls).toEqual(['scmCommit:{"scope":"auto","amend":false,"signoff":false,"noVerify":false,"empty":false}']);

    updateMenuState(OPEN);
    items = flatten(electron.template);
    expect(byId(items, MENU_IDS.gitCommit).label).toBe('Commit');
    expect(byId(items, MENU_IDS.gitCommitAmend)).toMatchObject({ label: 'Commit (Amend)', enabled: true });
  });

  it('routes each item to its action', () => {
    const items = build('win32', { ...EDITOR, page: true });
    for (const id of [MENU_IDS.openChat, MENU_IDS.newChat, MENU_IDS.toggleBrowserDevTools, MENU_IDS.nextChat, MENU_IDS.previousChat, MENU_IDS.focusNextPart, MENU_IDS.focusPreviousPart, MENU_IDS.newBrowserPage, MENU_IDS.toggleSidebar, MENU_IDS.closeEditor, MENU_IDS.save, MENU_IDS.saveAs, MENU_IDS.quickOpen, MENU_IDS.toggleEditor, MENU_IDS.toggleTerminal, MENU_IDS.previousEditor]) {
      (byId(items, id).click as () => void)();
    }
    expect(calls).toEqual(['openChat', 'newChat', 'toggleBrowserDevTools', 'selectRelativeChat:1', 'selectRelativeChat:-1', 'focusPart:1', 'focusPart:-1', 'newBrowserPage', 'toggleSidebar', 'closeEditor', 'saveEditor', 'saveEditorAs', 'quickOpen', 'toggleEditor', 'toggleTerminal:false', 'cycleEditor:-1']);
  });

  it('tells Ctrl+` from a click on Toggle Terminal, and routes the terminal commands', () => {
    const items = build('win32', { ...CHAT, terminal: 'exited' });
    const click = (id: string, event?: { triggeredByAccelerator: boolean }) => (byId(items, id).click as (...args: unknown[]) => void)(undefined, undefined, event);
    click(MENU_IDS.toggleTerminal, { triggeredByAccelerator: true });
    click(MENU_IDS.toggleTerminal, { triggeredByAccelerator: false });
    click(MENU_IDS.newTerminal);
    click(MENU_IDS.killTerminal);
    click(MENU_IDS.restartTerminal);
    expect(calls).toEqual(['toggleTerminal:true', 'toggleTerminal:false', 'newTerminal', 'killTerminal', 'restartTerminal']);
    expect(byId(items, MENU_IDS.newTerminal).accelerator).toBe('Ctrl+Shift+`');
  });

  it('enables New Terminal only with a project, Kill Terminal with a terminal and Restart Terminal for an exited one', () => {
    expect(byId(build('win32', NONE), MENU_IDS.newTerminal).enabled).toBe(false);
    expect(byId(build('win32', CHAT), MENU_IDS.newTerminal).enabled).toBe(true);
    expect(byId(build('win32', CHAT), MENU_IDS.killTerminal).enabled).toBe(false);
    expect(byId(build('win32', { ...CHAT, terminal: 'running' }), MENU_IDS.killTerminal).enabled).toBe(true);
    expect(byId(build('win32', { ...CHAT, terminal: 'running' }), MENU_IDS.restartTerminal).enabled).toBe(false);
    expect(byId(build('win32', { ...CHAT, terminal: 'exited' }), MENU_IDS.restartTerminal).enabled).toBe(true);
  });

  // The skip list (VS Code's commandsToSkipShell): every other key a focused terminal leaves unhandled runs nothing.
  const SKIP_LIST = [MENU_IDS.quickOpen, MENU_IDS.showCommands, MENU_IDS.toggleTerminal, MENU_IDS.toggleSidebar, MENU_IDS.openSettings, MENU_IDS.newChat, MENU_IDS.focusNextPart, MENU_IDS.focusPreviousPart, MENU_IDS.resetTheme, MENU_IDS.toggleWallpapers, MENU_IDS.nextWallpaper];
  const TERMINAL: MenuState = { ...CHAT, editor: true, page: true, focus: 'terminal', terminal: 'running', terminalInput: true };
  const YIELDING = [MENU_IDS.togglePromptNavigator, MENU_IDS.openChat, MENU_IDS.findInFiles, MENU_IDS.replaceInFiles, MENU_IDS.newTerminal, MENU_IDS.nextChat, MENU_IDS.previousChat, `${MENU_IDS.nextChat}.pageDown`, `${MENU_IDS.previousChat}.pageUp`, MENU_IDS.toggleBrowserDevTools];
  const pressIn = (items: MenuItemConstructorOptions[], id: string) => (byId(items, id).click as (...args: unknown[]) => void)(undefined, undefined, { triggeredByAccelerator: true });

  it('keeps every item enabled by its precondition while a terminal has focus, and runs only the skip list\'s keys there', () => {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      calls.length = 0;
      const items = build(platform, TERMINAL);
      for (const id of [...SKIP_LIST, ...YIELDING, MENU_IDS.addProject, MENU_IDS.killTerminal]) expect(byId(items, id).enabled, `${platform} ${id}`).toBe(true);
      for (const id of YIELDING) pressIn(items, id);
      expect(calls, platform).toEqual([]);
      for (const id of SKIP_LIST) pressIn(items, id);
      expect(calls, platform).toHaveLength(SKIP_LIST.length);
      calls.length = 0;
      for (const id of YIELDING) (byId(items, id).click as (...args: unknown[]) => void)(undefined, undefined, { triggeredByAccelerator: false });
      expect(calls, `${platform} menu clicks`).toHaveLength(YIELDING.length);
      calls.length = 0;
      const chat = build(platform, { ...TERMINAL, focus: 'chat' });
      for (const id of YIELDING) pressIn(chat, id);
      expect(calls, `${platform} keys in the chat`).toHaveLength(YIELDING.length);
    }
  });

  it('publishes the skip list\'s accelerators for xterm to leave unhandled, without New Terminal', () => {
    build('win32', CHAT);
    expect(installedTerminalPassKeys({ split: false, editor: false }).sort()).toEqual(['CmdOrCtrl+,', 'CmdOrCtrl+Alt+Shift+0', 'CmdOrCtrl+Alt+Shift+W', 'CmdOrCtrl+Alt+Shift+.', 'CmdOrCtrl+B', 'CmdOrCtrl+N', 'CmdOrCtrl+P', 'CmdOrCtrl+Shift+P', 'Ctrl+`', 'Ctrl+Shift+5', 'F6', 'Shift+Alt+N', 'Shift+F6'].sort());
    expect(installedTerminalPassKeys({ split: true, editor: false }).sort()).toEqual(['Alt+Left', 'Alt+Right', 'CmdOrCtrl+,', 'CmdOrCtrl+Alt+Shift+0', 'CmdOrCtrl+Alt+Shift+W', 'CmdOrCtrl+Alt+Shift+.', 'CmdOrCtrl+B', 'CmdOrCtrl+N', 'CmdOrCtrl+P', 'CmdOrCtrl+Shift+P', 'Ctrl+`', 'Ctrl+Shift+5', 'F6', 'Shift+Alt+N', 'Shift+F6'].sort());
    // an editor terminal's target: Split Terminal cannot run, so its key reaches the pty
    expect(installedTerminalPassKeys({ split: false, editor: true }).sort()).toEqual(['CmdOrCtrl+,', 'CmdOrCtrl+Alt+Shift+0', 'CmdOrCtrl+Alt+Shift+W', 'CmdOrCtrl+Alt+Shift+.', 'CmdOrCtrl+B', 'CmdOrCtrl+N', 'CmdOrCtrl+P', 'CmdOrCtrl+Shift+P', 'Ctrl+`', 'F6', 'Shift+Alt+N', 'Shift+F6'].sort());
  });

  it('decides each key in the state focus moved to, and leaves the installed items enabled by their preconditions', () => {
    const items = new Map<string, { enabled: boolean }>();
    electron.menu = { getMenuItemById: (id) => items.get(id) ?? null };
    const built = build('win32', CHAT);
    for (const item of built) if (item.id !== undefined) items.set(item.id, { enabled: item.enabled !== false });
    updateMenuState(TERMINAL);
    for (const id of [...SKIP_LIST, ...YIELDING]) expect(items.get(id)!.enabled, id).toBe(true);
    for (const id of YIELDING) pressIn(built, id);
    expect(calls).toEqual([]);
    updateMenuState({ ...TERMINAL, focus: 'chat' });
    for (const id of YIELDING) pressIn(built, id);
    expect(calls).toHaveLength(YIELDING.length);
    // The title bar's application menu button takes focus from the terminal; the split group items stay enabled.
    updateMenuState({ ...TERMINAL, terminalSplit: true, focus: undefined });
    for (const id of [MENU_IDS.splitTerminal, MENU_IDS.focusPreviousTerminalPane, MENU_IDS.focusNextTerminalPane]) expect(items.get(id)!.enabled, id).toBe(true);
  });

  it('enables the split group items wherever focus is, and fires their keys only from a terminal, the pane keys only in a split group', () => {
    const PANES = [MENU_IDS.splitTerminal, MENU_IDS.focusPreviousTerminalPane, MENU_IDS.focusNextTerminalPane, MENU_IDS.resizeTerminalPaneLeft, MENU_IDS.resizeTerminalPaneRight];
    const SPLIT: MenuState = { ...TERMINAL, terminalSplit: true };
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      // the chat, the sidebar and the title bar's application menu
      for (const focus of ['chat', 'sidebar', undefined] as const) {
        calls.length = 0;
        const items = build(platform, { ...SPLIT, focus });
        for (const id of PANES) expect(byId(items, id).enabled, `${platform} ${id} ${focus}`).toBe(true);
        for (const id of PANES) pressIn(items, id);
        expect(calls, `${platform} keys ${focus}`).toEqual([]);
        (byId(items, MENU_IDS.splitTerminal).click as () => void)();
        (byId(items, MENU_IDS.focusNextTerminalPane).click as () => void)();
        expect(calls, `${platform} clicks ${focus}`).toEqual(['splitTerminal', 'focusTerminalPane:1']);
      }
      calls.length = 0;
      const single = build(platform, TERMINAL);
      for (const id of [MENU_IDS.splitTerminal, MENU_IDS.focusPreviousTerminalPane, MENU_IDS.focusNextTerminalPane]) pressIn(single, id);
      expect(calls, platform).toEqual(['splitTerminal']);
      calls.length = 0;
      const split = build(platform, SPLIT);
      for (const id of [MENU_IDS.focusPreviousTerminalPane, MENU_IDS.focusNextTerminalPane]) pressIn(split, id);
      expect(calls, platform).toEqual(['focusTerminalPane:-1', 'focusTerminalPane:1']);
    }
    expect(byId(build('win32', { ...CHAT, terminal: undefined }), MENU_IDS.splitTerminal).enabled).toBe(false);
  });

  it('lists Move Terminal into Editor Area and into Panel after Join Terminals..., enabled by the command target\'s place', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      calls.length = 0;
      const items = build(platform, { ...TERMINAL, focus: 'chat' }, 'el');
      const [toEditor, toPanel] = [byId(items, MENU_IDS.moveTerminalToEditor), byId(items, MENU_IDS.moveTerminalToPanel)];
      expect([toEditor.label, toPanel.label]).toEqual(['Μετακίνηση τερματικού στην περιοχή επεξεργασίας', 'Μετακίνηση τερματικού στο πάνελ']);
      expect(items.indexOf(toEditor)).toBe(items.indexOf(byId(items, MENU_IDS.joinTerminals)) + 1);
      expect(items.indexOf(toPanel)).toBe(items.indexOf(toEditor) + 1);
      expect([toEditor.enabled, toPanel.enabled], platform).toEqual([true, false]);
      (toEditor.click as () => void)();
      const editor = build(platform, { ...TERMINAL, focus: 'editor', terminalEditor: true });
      expect([byId(editor, MENU_IDS.moveTerminalToEditor).enabled, byId(editor, MENU_IDS.moveTerminalToPanel).enabled, byId(editor, MENU_IDS.splitTerminal).enabled, byId(editor, MENU_IDS.killTerminal).enabled], platform).toEqual([false, true, false, true]);
      (byId(editor, MENU_IDS.moveTerminalToPanel).click as () => void)();
      expect(calls, platform).toEqual(['moveTerminalToEditor', 'moveTerminalToPanel']);
      // a worktree Setup task row: no Join, no Move into Editor Area
      const task = build(platform, { ...TERMINAL, focus: 'chat', terminalTask: true });
      expect([byId(task, MENU_IDS.joinTerminals).enabled, byId(task, MENU_IDS.moveTerminalToEditor).enabled], platform).toEqual([false, false]);
    }
  });

  it('lists Join Terminals... in the Terminal menu after Unsplit, enabled only while the active group can take a terminal', () => {
    for (const platform of ['win32', 'darwin'] as const) {
      calls.length = 0;
      const items = build(platform, { ...TERMINAL, terminalJoin: true, focus: 'chat' }, 'el');
      const join = byId(items, MENU_IDS.joinTerminals);
      expect(join.enabled, platform).toBe(true);
      expect(join.label).toBe('Ένωση τερματικών...');
      expect(items.indexOf(join)).toBe(items.indexOf(byId(items, MENU_IDS.unsplitTerminal)) + 1);
      (join.click as () => void)();
      expect(calls, platform).toEqual(['joinTerminals']);
      expect(byId(build(platform, TERMINAL), MENU_IDS.joinTerminals).enabled, platform).toBe(false);
    }
  });

  it('runs a Search Editor command from the menu on the active Search Editor wherever focus is, and its key only from the editor', () => {
    const search = { editorActive: true, viewHasSearch: true, viewHasResults: true, viewRunning: false, viewVisible: true };
    const items = build('win32', { ...EDITOR, focus: undefined, search });
    for (const id of [MENU_IDS.searchAgain, MENU_IDS.focusNextSearchResult, MENU_IDS.toggleQueryDetails]) expect(byId(items, id).enabled, id).toBe(true);
    (byId(items, MENU_IDS.focusNextSearchResult).click as () => void)();
    (byId(items, MENU_IDS.searchAgain).click as () => void)();
    pressIn(items, MENU_IDS.searchAgain);
    pressIn(items, MENU_IDS.focusNextSearchResult);
    pressIn(build('win32', { ...EDITOR, search }), MENU_IDS.focusNextSearchResult);
    expect(calls).toEqual(['searchEditorCommand:focusNextResult', 'searchEditorCommand:rerun', 'searchViewCommand:focusNextResult', 'searchEditorCommand:focusNextResult']);
  });

  it('localizes labels, including package.nls command titles', () => {
    const items = build('win32', CHAT, 'el');
    expect(byId(items, MENU_IDS.openChat).label).toBe('Άνοιγμα Συνομιλίας');
    expect(byId(items, MENU_IDS.closeEditor).label).toBe('Κλείσιμο επεξεργαστή');
    expect(byId(items, MENU_IDS.quickOpen).label).toBe('Γρήγορο άνοιγμα...');
    expect(byId(items, MENU_IDS.newChat).label).toBe('Νέα συνομιλία');
    expect(byId(items, 'damocles.menu.edit').label).toBe('Επεξεργασία');
    expect(byId(items, 'damocles.menu.help').label).toBe('Βοήθεια');
    expect(byId(items, MENU_IDS.releaseNotes).label).toBe('Σημειώσεις έκδοσης');
    expect(byId(items, MENU_IDS.checkForUpdates).label).toBe('Έλεγχος για ενημερώσεις...');
  });
});

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, type ShellLayout, type ShellLayoutScope } from '../../preload/shell-channels';
import { applyChatLayout, chatCleared, chatClosed, focusAfterSwitch, layoutReported, type ChatScopes, type ChatSwitch } from '../chat-pane-layout';
import type { FocusPart } from '../menu';
import { MAX_PANE_CHATS } from '../pane-layouts';
import { DEFAULT_SHELL_LAYOUT, WindowLayoutStore } from '../window-layout-store';

let dir: string;
let store: WindowLayoutStore;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-chat-pane-'));
  store = new WindowLayoutStore(dir, () => undefined);
});

afterEach(async () => {
  await store.flush();
  fs.rmSync(dir, { recursive: true, force: true });
});

const A = { projectKey: 'p', chatId: 'a' };
const B = { projectKey: 'p', chatId: 'b' };
const wide = (sidebarWidth: number): ShellLayout => ({ ...DEFAULT_SHELL_LAYOUT, sidebarWidth });
const editorShown = (editor: boolean): ShellLayout => ({ ...DEFAULT_SHELL_LAYOUT, grid: { ...DEFAULT_SHELL_LAYOUT.grid, visible: { ...DEFAULT_SHELL_LAYOUT.grid.visible, editor } } });
const order = [...DEFAULT_DOCK_LAYOUT.order].reverse();
// a report's per-chat part (the width) and window-wide part (the dock's order)
const report = (sidebarWidth: number) => (layout: ShellLayout): ShellLayout => ({ ...layout, sidebarWidth, dock: { ...layout.dock, order } });

// Main's loaded chats by id, each where main places it now.
function chats(loaded: Record<string, ShellLayoutScope>): ChatScopes<ShellLayoutScope> {
  return { loadedChat: (chatId) => (Object.hasOwn(loaded, chatId) ? loaded[chatId] : undefined), scopeOf: (chat) => chat };
}

describe('layoutReported', () => {
  it('a report under a chat main has not loaded creates no entry, and only its window-wide parts apply', () => {
    store.setSidebar(wide(300), A);
    layoutReported(store, chats({ a: A }), { projectKey: 'q', chatId: 'closed' }, A, report(500));
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 'closed' })).toBeUndefined();
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(store.sidebar()).toEqual({ ...wide(300), dock: { ...DEFAULT_DOCK_LAYOUT, order } });
  });

  it('a report under a loaded chat records it under the project main places it in, whatever project the report names', () => {
    store.setSidebar(wide(300), A);
    layoutReported(store, chats({ a: A, b: B }), { projectKey: 'q', chatId: 'b' }, A, report(500));
    expect(store.paneLayoutFor(B)?.sidebarWidth).toBe(500);
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 'b' })).toBeUndefined();
    expect(store.sidebar().sidebarWidth).toBe(300);
  });

  it('a report under the chat on screen changes the shown layout and records it, a new chat named by its panel included', () => {
    const saved = { projectKey: 'p', chatId: 's1' };
    layoutReported(store, chats({ 'new:1': saved }), { projectKey: 'q', chatId: 'new:1' }, saved, report(500));
    expect(store.sidebar().sidebarWidth).toBe(500);
    expect(store.paneLayoutFor(saved)?.sidebarWidth).toBe(500);
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 'new:1' })).toBeUndefined();
  });

  it('a report made with no chat selected changes the shown layout while none shows, and only its window-wide parts once one does', () => {
    layoutReported(store, chats({}), null, undefined, report(400));
    expect(store.sidebar().sidebarWidth).toBe(400);
    expect(store.paneLayoutFor(A)).toBeUndefined();
    store.setSidebar(wide(300), A);
    layoutReported(store, chats({ a: A }), null, A, report(500));
    expect(store.sidebar().sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
  });
});

describe('applyChatLayout', () => {
  function switchTo(owed: boolean, focused?: FocusPart) {
    let owes = owed;
    const deps = {
      store,
      scopeOf: (chat: ShellLayoutScope) => chat,
      takeOwed: vi.fn(() => {
        const was = owes;
        owes = false;
        return was;
      }),
      focused: () => focused,
      shownChanged: vi.fn(),
      focusChat: vi.fn(),
    } satisfies ChatSwitch<ShellLayoutScope>;
    return deps;
  }

  it('shows the chat\'s saved layout and reports the change', () => {
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(400), B);
    const deps = switchTo(false);
    expect(applyChatLayout(deps, A)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(300);
    expect(deps.shownChanged).toHaveBeenCalledWith(wide(400), wide(300));
    expect(applyChatLayout(deps, { projectKey: 'q', chatId: 'none' })).toBe(false);
    expect(applyChatLayout(deps, undefined)).toBe(false);
    expect(deps.takeOwed).toHaveBeenCalledTimes(2);
  });

  // a reset or a theme's arrangement made while no chat showed
  it('a layout owed to the next chat becomes that chat\'s own instead of its saved one, once', () => {
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(400));
    const deps = switchTo(true);
    expect(applyChatLayout(deps, undefined)).toBe(false);
    expect(applyChatLayout(deps, A)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(400);
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(400);
    expect(deps.shownChanged).not.toHaveBeenCalled();
    store.setSidebar(wide(500), B);
    expect(applyChatLayout(deps, A)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(400);
  });

  // chat A shows an artifact with the editor open; a new chat B hides the empty editor; A comes back with the editor open
  it('a chat shown with no layout of its own keeps the one it showed, whatever another chat of its project changes later', () => {
    store.setSidebar(editorShown(true));
    const deps = switchTo(false);
    expect(applyChatLayout(deps, A)).toBe(false);
    expect(store.paneLayoutFor(A)?.grid.visible.editor).toBe(true);
    // the adoption gave the project no last-changed layout
    expect(store.paneLayoutFor(B)).toBeUndefined();
    expect(applyChatLayout(deps, B)).toBe(false);
    store.setSidebar(editorShown(false), B);
    expect(applyChatLayout(deps, A)).toBe(true);
    expect(store.sidebar().grid.visible.editor).toBe(true);
  });

  it('a chat shown first with its project\'s last-changed layout keeps that one as its own, and the project\'s stays the last changed', () => {
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(400), B);
    store.setSidebar(wide(500));
    const C = { projectKey: 'p', chatId: 'c' };
    const fresh = { projectKey: 'p', chatId: 'new:9' };
    const deps = switchTo(false);
    expect(applyChatLayout(deps, C)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(400);
    // showing A again changes no layout, so B's stays the project's
    expect(applyChatLayout(deps, A)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(400);
    store.setSidebar(wide(600), B);
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(600);
    expect(applyChatLayout(deps, C)).toBe(true);
    expect(store.sidebar().sidebarWidth).toBe(400);
  });

  it('a shown chat outlives, under the bound, the chats changed after it', () => {
    const deps = switchTo(false);
    const glanced = { projectKey: 'q', chatId: 'glanced' };
    store.setSidebar(wide(300), A);
    expect(applyChatLayout(deps, glanced)).toBe(false);
    store.setSidebar(wide(350), B);
    for (let index = 3; index < MAX_PANE_CHATS; index++) store.setSidebar(wide(400), { projectKey: 'r', chatId: `c${index}` });
    expect(applyChatLayout(deps, A)).toBe(true);
    store.setSidebar(wide(500), { projectKey: 'r', chatId: 'newest' });
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(glanced)).toBeUndefined();
  });

  it('gives focus to the chat when the switch hides the part that holds it', () => {
    store.setSidebar({ ...wide(300), sidebarVisible: false }, A);
    store.setSidebar(wide(400), B);
    const deps = switchTo(false, 'sidebar');
    applyChatLayout(deps, A);
    expect(deps.focusChat).toHaveBeenCalledTimes(1);
  });
});

describe('focusAfterSwitch', () => {
  const shown = (sidebarVisible: boolean, editor: boolean, terminal: boolean): ShellLayout => ({ ...DEFAULT_SHELL_LAYOUT, sidebarVisible, grid: { ...DEFAULT_GRID_LAYOUT, visible: { editor, terminal } } });
  const all = shown(true, true, true);

  it('moves focus to the chat when the sidebar, the editor or the terminal it was in hides', () => {
    expect(focusAfterSwitch('sidebar', all, shown(false, true, true))).toBe(true);
    expect(focusAfterSwitch('editor', all, shown(true, false, true))).toBe(true);
    expect(focusAfterSwitch('terminal', all, shown(true, true, false))).toBe(true);
  });

  it('leaves focus where it is when its part stays, or it is in no part a layout hides', () => {
    expect(focusAfterSwitch('sidebar', all, shown(true, false, false))).toBe(false);
    expect(focusAfterSwitch('sidebar', shown(false, true, true), shown(false, true, true))).toBe(false);
    expect(focusAfterSwitch('editor', all, shown(false, true, false))).toBe(false);
    expect(focusAfterSwitch('terminal', all, shown(false, false, true))).toBe(false);
    expect(focusAfterSwitch('chat', all, shown(false, false, false))).toBe(false);
    expect(focusAfterSwitch(undefined, all, shown(false, false, false))).toBe(false);
  });
});

describe('chatClosed', () => {
  it('a new chat closed for good loses its entry; one kept for a restore, and a stored chat, keep theirs', () => {
    const fresh = { projectKey: 'p', chatId: 'new:1' };
    store.setSidebar(wide(300), fresh);
    store.setSidebar(wide(400), A);
    store.setSidebar(wide(500), { projectKey: 'q', chatId: 'x' });
    chatClosed(store, 'new:1', { keptForRestore: true });
    chatClosed(store, 'a', { keptForRestore: false });
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(400);
    chatClosed(store, 'new:1', { keptForRestore: false });
    // the project's last-changed layout is what a chat without its own gets
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(400);
  });

  // a kept or parked remote new chat reopens under its record's panel, so its new:<panelId> id comes back as a local one's does
  it('a remote new chat kept for a restore or parked keeps its entry, and loses it once closed for good', () => {
    const fresh = { projectKey: 'ssh+h|/srv', chatId: 'new:2' };
    const stored = { projectKey: 'ssh+h|/srv', chatId: 's2' };
    store.setSidebar(wide(300), fresh);
    store.setSidebar(wide(400), stored);
    chatClosed(store, 'new:2', { keptForRestore: true });
    chatClosed(store, 's2', { keptForRestore: false });
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(stored)?.sidebarWidth).toBe(400);
    chatClosed(store, 'new:2', { keptForRestore: false });
    expect(store.paneLayoutFor(fresh)?.sidebarWidth).toBe(400);
  });
});

describe('chatCleared', () => {
  it('moves the conversation\'s layout to the chat in its place, replacing the one the chat took when it showed first, once', () => {
    const cleared = { projectKey: 'p', chatId: 'new:1' };
    store.setSidebar(wide(300), { projectKey: 'p', chatId: 's1' });
    store.setSidebar(wide(450), B);
    // the entry change lands before the clear's event, and the chat shows under its new: id with the layout shown then
    store.setSidebar(wide(500));
    store.chatShown(cleared);
    expect(store.paneLayoutFor(cleared)?.sidebarWidth).toBe(500);
    chatCleared(store, 's1', 'new:1');
    expect(store.paneLayoutFor(cleared)?.sidebarWidth).toBe(300);
    // the left conversation has none of its own, so it shows its project's last-changed layout
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 's1' })?.sidebarWidth).toBe(450);
    chatCleared(store, 's1', 'new:1');
    expect(store.paneLayoutFor(cleared)?.sidebarWidth).toBe(300);
  });

  it('leaves the chat\'s layout alone when the conversation had none', () => {
    const cleared = { projectKey: 'p', chatId: 'new:1' };
    store.setSidebar(wide(500), cleared);
    chatCleared(store, 'unknown', 'new:1');
    expect(store.paneLayoutFor(cleared)?.sidebarWidth).toBe(500);
  });
});

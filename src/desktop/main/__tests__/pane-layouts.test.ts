import { describe, expect, it } from 'vitest';
import { MAX_ID_LENGTH, MAX_PANE_SIZE, MIN_PANE_SIZE, MIN_SIDEBAR_WIDTH } from '../../preload/shell-channels';
import {
  chatShown,
  forgetChat,
  forgetProjectsExcept,
  MAX_PANE_CHATS,
  MAX_PANE_PROJECTS,
  moveChat,
  paneFor,
  paneLayoutOf,
  parsePaneLayouts,
  recordPane,
  relocate,
  renameChat,
  withPaneLayout,
  type PaneLayout,
  type PaneLayouts,
} from '../pane-layouts';
import { DEFAULT_SHELL_LAYOUT } from '../window-layout-store';

const pane = (sidebarWidth: number, overrides: Partial<PaneLayout> = {}): PaneLayout => ({ ...paneLayoutOf(DEFAULT_SHELL_LAYOUT), sidebarWidth, ...overrides });
const widthOf = (map: PaneLayouts, projectKey: string, chatId: string): number | undefined => paneFor(map, { projectKey, chatId })?.sidebarWidth;

describe('pane layouts', () => {
  it('falls back from the chat\'s own layout to its project\'s last-changed one, else to none', () => {
    let map = recordPane({}, { projectKey: 'p', chatId: 'a' }, pane(300));
    map = recordPane(map, { projectKey: 'p', chatId: 'b' }, pane(400));
    expect(widthOf(map, 'p', 'a')).toBe(300);
    expect(widthOf(map, 'p', 'b')).toBe(400);
    expect(widthOf(map, 'p', 'new:9')).toBe(400);
    expect(widthOf(map, 'q', 'a')).toBeUndefined();
    // a report that changes nothing leaves the map as it is
    expect(recordPane(map, { projectKey: 'p', chatId: 'b' }, pane(400))).toBe(map);
  });

  it('keeps the newest saved 500 chats in total and the newest 100 projects', () => {
    let map: PaneLayouts = {};
    for (let index = 0; index <= MAX_PANE_CHATS; index++) map = recordPane(map, { projectKey: `p${index % 3}`, chatId: `c${index}` }, pane(MIN_SIDEBAR_WIDTH + index));
    const chats = Object.values(map).flatMap((project) => Object.keys(project.chats));
    expect(chats).toHaveLength(MAX_PANE_CHATS);
    expect(chats).not.toContain('c0');
    expect(widthOf(map, 'p1', 'c1')).toBe(MIN_SIDEBAR_WIDTH + 1);
    // saving the oldest again makes it the newest, so the next oldest goes
    map = recordPane(map, { projectKey: 'p1', chatId: 'c1' }, pane(999));
    map = recordPane(map, { projectKey: 'p0', chatId: 'c-new' }, pane(1000));
    expect(widthOf(map, 'p1', 'c1')).toBe(999);
    expect(Object.hasOwn(map['p2']!.chats, 'c2')).toBe(false);
    let projects: PaneLayouts = {};
    for (let index = 0; index <= MAX_PANE_PROJECTS; index++) projects = recordPane(projects, { projectKey: `p${index}`, chatId: 'c' }, pane(300));
    expect(Object.keys(projects)).toHaveLength(MAX_PANE_PROJECTS);
    expect(Object.hasOwn(projects, 'p0')).toBe(false);
  });

  it('a shown chat adopts the pane on screen only while it has none in any project, its project\'s last-changed one unchanged', () => {
    let map = recordPane({}, { projectKey: 'p', chatId: 'b' }, pane(400));
    map = chatShown(map, { projectKey: 'p', chatId: 'a' }, pane(300));
    expect(widthOf(map, 'p', 'a')).toBe(300);
    expect(map['p']!.last?.sidebarWidth).toBe(400);
    // already the newest used: nothing to write
    expect(chatShown(map, { projectKey: 'p', chatId: 'a' }, pane(500))).toBe(map);
    map = chatShown(map, { projectKey: 'q', chatId: 'c' }, pane(300));
    expect(map['q']!.last).toBeUndefined();
    expect(widthOf(map, 'q', 'c')).toBe(300);
    // shown under p while its entry is q's: moveChat carries it, the view never replaces it
    map = chatShown(map, { projectKey: 'p', chatId: 'a' }, pane(500));
    map = chatShown(map, { projectKey: 'p', chatId: 'c' }, pane(350));
    expect(widthOf(map, 'q', 'c')).toBe(300);
    expect(Object.hasOwn(map['p']!.chats, 'c')).toBe(false);
    expect(widthOf(map, 'p', 'a')).toBe(300);
  });

  it('a shown chat becomes the most recently used, so the bound evicts the least recently used, and its project\'s last-changed one stays', () => {
    let map: PaneLayouts = {};
    for (let index = 0; index < MAX_PANE_CHATS; index++) map = recordPane(map, { projectKey: `p${index % 3}`, chatId: `c${index}` }, pane(MIN_SIDEBAR_WIDTH + index));
    const last = map['p0']!.last;
    map = chatShown(map, { projectKey: 'p0', chatId: 'c0' }, pane(999));
    expect(map['p0']!.last).toBe(last);
    map = recordPane(map, { projectKey: 'p1', chatId: 'c-new' }, pane(1000));
    expect(widthOf(map, 'p0', 'c0')).toBe(MIN_SIDEBAR_WIDTH);
    expect(Object.hasOwn(map['p1']!.chats, 'c1')).toBe(false);
  });

  it('renames a new chat to its stored id, moves a chat between projects and forgets a deleted one', () => {
    let map = recordPane({}, { projectKey: 'p', chatId: 'new:1' }, pane(300));
    map = recordPane(map, { projectKey: 'p', chatId: 'b' }, pane(400));
    // a new chat with no session file yet keeps its id, so its activity changes nothing
    expect(renameChat(map, 'new:1', 'new:1')).toBe(map);
    map = renameChat(map, 'new:1', 's1');
    expect(Object.keys(map['p']!.chats).sort()).toEqual(['b', 's1']);
    expect(widthOf(map, 'p', 's1')).toBe(300);
    expect(renameChat(map, 'new:1', 's1')).toBe(map);
    map = moveChat(map, 's1', 'q');
    expect(Object.keys(map['p']!.chats)).toEqual(['b']);
    expect(widthOf(map, 'q', 's1')).toBe(300);
    // the project it moved into has no last-changed layout of its own yet
    expect(map['q']!.last).toBeUndefined();
    expect(moveChat(map, 's1', 'q')).toBe(map);
    map = forgetChat(map, 's1');
    expect(Object.hasOwn(map, 'q')).toBe(false);
    map = forgetChat(map, 'b');
    expect(map['p']!.chats).toEqual({});
    expect(widthOf(map, 'p', 'b')).toBe(400);
  });

  it('drops a removed project\'s layouts and keeps a staying one\'s', () => {
    let map = recordPane({}, { projectKey: 'gone', chatId: 'a' }, pane(300));
    map = recordPane(map, { projectKey: 'stays', chatId: 'b' }, pane(400));
    map = forgetProjectsExcept(map, (key) => key === 'stays');
    expect(Object.keys(map)).toEqual(['stays']);
    expect(forgetProjectsExcept(map, (key) => key === 'stays')).toBe(map);
  });

  it('moves a relocated project\'s layouts to its new key, the target\'s winning where it has its own', () => {
    let map = recordPane({}, { projectKey: 'from', chatId: 'a' }, pane(300));
    map = recordPane(map, { projectKey: 'from', chatId: 'shared' }, pane(310));
    expect(Object.keys(relocate(map, 'from', 'to'))).toEqual(['to']);
    expect(widthOf(relocate(map, 'from', 'to'), 'to', 'a')).toBe(300);
    map = recordPane(map, { projectKey: 'to', chatId: 'shared' }, pane(500));
    map = relocate(map, 'from', 'to');
    expect(Object.keys(map)).toEqual(['to']);
    expect(widthOf(map, 'to', 'a')).toBe(300);
    expect(widthOf(map, 'to', 'shared')).toBe(500);
    expect(map['to']!.last?.sidebarWidth).toBe(500);
    expect(relocate(map, 'from', 'to')).toBe(map);
  });

  it('applies a pane\'s per-chat parts and keeps the window-wide ones, a split it does not name keeping its size', () => {
    const shown = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_SHELL_LAYOUT.dock, order: [...DEFAULT_SHELL_LAYOUT.dock.order].reverse(), splits: [{ tool: 'scm' as const, size: 100 }, { tool: 'graph' as const, size: 120 }] } };
    const own = pane(333, { sidebarVisible: false, dock: { height: 400, folded: true, splits: [{ tool: 'graph', size: 200 }, { tool: 'search', size: 90 }] }, grid: { visible: { editor: false, terminal: true }, sideWidth: 600, bottomHeight: 300, maximized: 'terminal' } });
    const next = withPaneLayout(shown, own);
    expect(next.dock).toEqual({ ...shown.dock, height: 400, folded: true, splits: [{ tool: 'scm', size: 100 }, { tool: 'graph', size: 200 }] });
    expect(next.grid).toEqual({ ...shown.grid, visible: { editor: false, terminal: true }, sideWidth: 600, bottomHeight: 300, maximized: 'terminal' });
    expect({ sidebarVisible: next.sidebarVisible, sidebarWidth: next.sidebarWidth }).toEqual({ sidebarVisible: false, sidebarWidth: 333 });
  });

  it('reads the file field by field: a malformed project or chat goes alone, with one log line', () => {
    const good = { ...pane(300), saved: 1 };
    const lines: string[] = [];
    const map = parsePaneLayouts({
      p: {
        last: good,
        chats: {
          a: good,
          narrow: { ...good, sidebarWidth: MIN_SIDEBAR_WIDTH - 1 },
          split: { ...good, dock: { ...good.dock, splits: [{ tool: 'scm', size: MAX_PANE_SIZE + 1 }] } },
          twice: { ...good, dock: { ...good.dock, splits: [{ tool: 'scm', size: MIN_PANE_SIZE }, { tool: 'scm', size: MIN_PANE_SIZE }] } },
          low: { ...good, dock: { ...good.dock, height: MIN_PANE_SIZE - 1 } },
          grid: { ...good, grid: { ...good.grid, sideWidth: -1 } },
          pane: { ...good, grid: { ...good.grid, maximized: 'sidebar' } },
          unsaved: { ...good, saved: 0 },
          [`x${'y'.repeat(MAX_ID_LENGTH)}`]: good,
        },
      },
      lastBroken: { last: { ...good, sidebarVisible: 'yes' }, chats: { a: good } },
      noChats: { last: good },
      q: { chats: { b: { ...good, dock: { ...good.dock, splits: [{ tool: 'search', size: MAX_PANE_SIZE }] } } } },
    }, (line) => lines.push(line));
    expect(Object.keys(map)).toEqual(['p', 'q']);
    expect(Object.keys(map['p']!.chats)).toEqual(['a']);
    expect(map['p']!.last).toEqual(good);
    expect(map['q']!.chats['b']!.dock.splits).toEqual([{ tool: 'search', size: MAX_PANE_SIZE }]);
    expect(lines).toEqual(['[layout] dropping malformed pane layouts: 2 projects, 8 chats']);
    expect(parsePaneLayouts([], (line) => lines.push(line))).toEqual({});
    expect(lines.at(-1)).toBe('[layout] dropping malformed pane layouts');
  });
});

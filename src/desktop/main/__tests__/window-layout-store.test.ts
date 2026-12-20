import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  boundsToPersist,
  clampToWorkAreas,
  DEFAULT_SHELL_LAYOUT,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  defaultWindowBounds,
  EMPTY_EDITOR,
  EMPTY_VIEW_STATES,
  isGraphRoot,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  parseDockLayout,
  parseFilesViewState,
  parseFoldedGroups,
  parseGraphChoice,
  parseGridLayout,
  parseGridSizes,
  parsePersistedEditor,
  parsePersistedTab,
  parsePersistedTerminals,
  parseRepositoryRows,
  parseSearchEditorConfig,
  parseSearchHistory,
  parseSearchViewState,
  parseShellLayout,
  parseSidebarLayout,
  WINDOW_LAYOUT_FILE,
  WindowLayoutStore,
} from '../window-layout-store';
import { MAX_CHAT_VIEW_PROJECTS, MAX_EXPANDED_FOLDERS, MAX_FILES_VIEW_CHARS, MAX_FILES_VIEW_STATES, MAX_FOLDED_GROUPS, MAX_ID_LENGTH, MAX_RELATIVE_PATH_LENGTH, MAX_SHELL_COORDINATE, MIN_SECTION_SIZE, MIN_SIDEBAR_WIDTH, SIDEBAR_SECTIONS, type SearchViewState, type ShellViewStateSave } from '../../preload/shell-channels';
import { parseSectionOrder } from '../../../shared/themes/arrangement';
import { DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, MAX_GRAPH_CHOICE_REFS, MAX_GRAPH_CHOICES, MAX_REPOSITORY_ROW_ID_LENGTH, MAX_REPOSITORY_VIEW_CHARS, moveGridPane, toggleGridMaximize, toggleGridPane, type GraphRefChoice, type ShellDockLayout, type ShellSidebarLayout } from '../../preload/shell-channels';
import { MAX_SCM_HISTORY_REFS } from '../../preload/scm-channels';
import { MAX_TERMINAL_GROUP_PANES, TERMINAL_LIST_DEFAULT_REM, TERMINAL_LIST_MAX_REM, TERMINAL_LIST_MIN_REM } from '../../preload/terminal-channels';
import { DEFAULT_PERSISTED_TERMINALS, type PersistedPane, type PersistedTerminalGroup, type PersistedTerminals } from '../terminal/terminal-service';
import { MAX_TAB_ORDER_KEY_LENGTH, MAX_TAB_ORDER_KEYS, savedTabKey, type OwnedTab, type PersistedEditor, type PersistedTab } from '../editor-pane';
import { flushAcrossHeldRename } from '../../../__mocks__/held-rename';
import { graphRootStays } from '../view-state-saves';

let dir: string;
let lines: string[];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-layout-'));
  lines = [];
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const log = (line: string): void => {
  lines.push(line);
};

function writeFile(content: unknown): void {
  fs.writeFileSync(path.join(dir, WINDOW_LAYOUT_FILE), JSON.stringify(content));
}

// The default sidebar as a version 2 file held it: every tool a stacked section, in sectionOrder.
const V2_SIDEBAR = {
  sidebarVisible: true,
  sidebarWidth: 264,
  sections: { projects: { collapsed: false, size: 180 }, files: { collapsed: false, size: 230 }, search: { collapsed: true, size: 260 }, repos: { collapsed: true, size: 220 }, scm: { collapsed: false, size: 300 }, graph: { collapsed: false, size: 190 }, chats: { collapsed: false } },
  sectionOrder: ['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search'],
  grid: DEFAULT_GRID_LAYOUT,
  search: {},
  scm: { viewMode: 'list', sortKey: 'path' },
  repositories: {},
  graph: {},
};
// What the default version 2 sidebar's tools become.
const V2_DOCK: ShellDockLayout = { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm', size: 300 }, { tool: 'graph', size: 190 }], height: 720 };

// The default sidebar as the file holds it: the layout with the view state in its own fields.
const FILE_SIDEBAR = {
  sidebarVisible: true,
  sidebarWidth: 264,
  dock: DEFAULT_DOCK_LAYOUT,
  grid: DEFAULT_GRID_LAYOUT,
  search: {},
  scm: { viewMode: 'list', sortKey: 'path' },
  repositories: {},
  graph: {},
  chatView: { grouping: 'worktree', folded: {} },
  files: {},
};

const fileViews = (raw: unknown) => parseShellLayout(raw, log)?.views;
const EMPTY_VIEW_HISTORY: SearchViewState['history'] = { query: [], replace: [], include: [], exclude: [] };

// Saves as the shell makes them, each one taken.
function save(store: WindowLayoutStore, ...saves: ShellViewStateSave[]): void {
  for (const one of saves) expect(store.saveViewState(one), one.key).toBe(true);
}

const PRIMARY = { x: 0, y: 0, width: 1920, height: 1040 };
const RIGHT = { x: 1920, y: 0, width: 2560, height: 1400 };

describe('boundsToPersist', () => {
  // Electron 44 on a 150% display: setBounds(960x640) on a frameless window reads back 961x641.
  const lossyRead = (b: { x: number; y: number; width: number; height: number }) => ({ ...b, width: b.width + 1, height: b.height + 1 });

  it('keeps the applied bounds across launches while the window reads what it read when they were applied', () => {
    const first = { x: 40, y: 50, width: 960, height: 640 };
    let saved = first;
    for (let launch = 0; launch < 5; launch++) {
      const read = lossyRead(saved);
      saved = boundsToPersist({ bounds: saved, read }, read);
    }
    expect(saved).toEqual(first);
  });

  it('saves what the window reads once it moved or resized, and keeps that from the next launch on', () => {
    const applied = { x: 40, y: 50, width: 960, height: 640 };
    const moved = { x: 300, y: 50, width: 961, height: 641 };
    expect(boundsToPersist({ bounds: applied, read: lossyRead(applied) }, moved)).toEqual(moved);
    expect(boundsToPersist({ bounds: moved, read: lossyRead(moved) }, lossyRead(moved))).toEqual(moved);
  });

  it('saves the read when main applied nothing', () => {
    expect(boundsToPersist(undefined, { x: 1, y: 2, width: 1281, height: 821 })).toEqual({ x: 1, y: 2, width: 1281, height: 821 });
  });
});

describe('clampToWorkAreas', () => {
  it('keeps bounds that lie on a display', () => {
    expect(clampToWorkAreas({ x: 100, y: 50, width: 1200, height: 800 }, [PRIMARY, RIGHT])).toEqual({ x: 100, y: 50, width: 1200, height: 800 });
    expect(clampToWorkAreas({ x: 2000, y: 100, width: 1200, height: 800 }, [PRIMARY, RIGHT])).toEqual({ x: 2000, y: 100, width: 1200, height: 800 });
  });

  it('moves a window left on a disconnected display onto the nearest one', () => {
    expect(clampToWorkAreas({ x: 5000, y: 200, width: 1200, height: 800 }, [PRIMARY, RIGHT])).toEqual({ x: 1920 + 2560 - 1200, y: 200, width: 1200, height: 800 });
    expect(clampToWorkAreas({ x: -3000, y: -900, width: 1200, height: 800 }, [PRIMARY, RIGHT])).toEqual({ x: 0, y: 0, width: 1200, height: 800 });
  });

  it('pulls a window hanging off an edge fully onto the display it overlaps most', () => {
    expect(clampToWorkAreas({ x: 1500, y: 900, width: 1200, height: 800 }, [PRIMARY])).toEqual({ x: 1920 - 1200, y: 1040 - 800, width: 1200, height: 800 });
  });

  it('shrinks a window larger than the display, never below the window minimum', () => {
    expect(clampToWorkAreas({ x: 0, y: 0, width: 4000, height: 3000 }, [PRIMARY])).toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
    const small = { x: 0, y: 0, width: 800, height: 500 };
    expect(clampToWorkAreas({ x: 0, y: 0, width: 1200, height: 800 }, [small])).toEqual({ x: 0, y: 0, width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT });
  });
});

describe('defaultWindowBounds', () => {
  it('centers the default size on a work area that fits it', () => {
    expect(defaultWindowBounds(PRIMARY)).toEqual({ x: (1920 - DEFAULT_WINDOW_WIDTH) / 2, y: (1040 - DEFAULT_WINDOW_HEIGHT) / 2, width: DEFAULT_WINDOW_WIDTH, height: DEFAULT_WINDOW_HEIGHT });
    expect(defaultWindowBounds(RIGHT)).toMatchObject({ x: 1920 + (2560 - DEFAULT_WINDOW_WIDTH) / 2 });
  });

  it('fits the work area of a display smaller than the default, never below the window minimum', () => {
    expect(defaultWindowBounds({ x: 0, y: 25, width: 1024, height: 743 })).toEqual({ x: 0, y: 25, width: 1024, height: 743 });
    expect(defaultWindowBounds({ x: 0, y: 0, width: 800, height: 500 })).toEqual({ x: 0, y: 0, width: MIN_WINDOW_WIDTH, height: MIN_WINDOW_HEIGHT });
  });
});

describe('parseShellLayout', () => {
  it('reads a complete sidebar of the file as the layout and the view state beside it', () => {
    expect(parseShellLayout(FILE_SIDEBAR, log)).toEqual({ layout: DEFAULT_SHELL_LAYOUT, views: EMPTY_VIEW_STATES });
    expect(lines).toEqual([]);
  });

  it('ignores the Projects and Chats sections an earlier build wrote, well-formed or not', () => {
    for (const sections of [{ projects: { collapsed: true, size: 120 }, chats: { collapsed: false } }, { projects: { collapsed: false, size: 1 } }, 'none']) {
      expect(parseShellLayout({ ...FILE_SIDEBAR, sections }, log)?.layout).toEqual(DEFAULT_SHELL_LAYOUT);
    }
  });

  it.each([
    ['a narrow sidebar', { ...FILE_SIDEBAR, sidebarWidth: 219 }],
    ['a string flag', { ...FILE_SIDEBAR, sidebarVisible: 'yes' }],
    ['an infinite width', { ...FILE_SIDEBAR, sidebarWidth: Number.POSITIVE_INFINITY }],
    ['a malformed grid', { ...FILE_SIDEBAR, grid: {} }],
  ])('rejects the layout of %s and still reads the view state beside it', (_name, raw) => {
    const files = { p: { expanded: ['src'], scrollRows: 2 } };
    expect(parseShellLayout({ ...raw, files, repositories: { p: ['r'] } }, log)).toEqual({ layout: undefined, views: { ...EMPTY_VIEW_STATES, files, repositories: { p: ['r'] } } });
  });

  it('rejects a sidebar that is no record', () => {
    expect(parseShellLayout([], log)).toBeUndefined();
  });
});

// Each shell part reports only its own fields, so neither report can carry a stale copy of the other's.
describe('shell reports', () => {
  it('reads the sidebar\'s fields alone from a report, never the view state, and refuses a report that lacks any of them', () => {
    const { sidebarWidth, dock, scm, chatGrouping } = DEFAULT_SHELL_LAYOUT;
    const report: ShellSidebarLayout = { sidebarWidth, dock, scm, chatGrouping };
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sidebarVisible: false })).toEqual(report);
    expect(parseSidebarLayout({ ...FILE_SIDEBAR, chatGrouping, search: { p: {} }, files: { p: {} } })).toEqual(report);
    expect(parseSidebarLayout({ ...report, chatGrouping: 'tags' })).toBeUndefined();
    const keys: ReadonlyArray<keyof ShellSidebarLayout> = ['sidebarWidth', 'dock', 'scm', 'chatGrouping'];
    for (const key of keys) {
      const { [key]: _left, ...partial } = report;
      expect(parseSidebarLayout(partial), key).toBeUndefined();
    }
  });

  it('keeps the dock the user arranged across a relaunch, and Restore default layout opens Files with no splits', async () => {
    const arranged: ShellDockLayout = { order: ['search', 'files', 'ports', 'scm', 'graph', 'repos'], open: 'scm', folded: true, splits: [{ tool: 'files', size: 120 }, { tool: 'ports', size: 384 }], hidden: ['graph', 'repos'], height: 600.5 };
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, dock: arranged })?.dock).toEqual(arranged);
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, dock: arranged });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).sidebar().dock).toEqual(arranged);
    store.reset();
    await store.flush();
    expect(new WindowLayoutStore(dir, log).sidebar().dock).toEqual({ order: ['files', 'scm', 'graph', 'repos', 'search', 'ports'], open: 'files', folded: false, splits: [], hidden: [], height: 320 });
    expect(lines).toEqual([]);
  });

  const BROKEN_DOCKS: Array<[string, unknown]> = [
    ['an order that leaves a tool out', { ...DEFAULT_DOCK_LAYOUT, order: ['files', 'scm', 'graph', 'repos', 'search'] }],
    ['an order that names a tool twice', { ...DEFAULT_DOCK_LAYOUT, order: ['files', 'files', 'graph', 'repos', 'search', 'ports'] }],
    ['an order with an unknown tool', { ...DEFAULT_DOCK_LAYOUT, order: ['files', 'scm', 'graph', 'repos', 'search', 'terminal'] }],
    ['an unknown open tool', { ...DEFAULT_DOCK_LAYOUT, open: 'projects' }],
    ['a hidden open tool', { ...DEFAULT_DOCK_LAYOUT, hidden: ['files'] }],
    ['every tool but Ports hidden', { ...DEFAULT_DOCK_LAYOUT, open: 'ports', hidden: ['files', 'scm', 'graph', 'repos', 'search'] }],
    ['a tool hidden twice', { ...DEFAULT_DOCK_LAYOUT, hidden: ['scm', 'scm'] }],
    ['a string fold', { ...DEFAULT_DOCK_LAYOUT, folded: 'no' }],
    ['a split of the open tool', { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'files', size: 100 }] }],
    ['a tool split twice', { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm', size: 100 }, { tool: 'scm', size: 100 }] }],
    ['a hidden split', { ...DEFAULT_DOCK_LAYOUT, hidden: ['scm'], splits: [{ tool: 'scm', size: 100 }] }],
    ['a split below a pane\'s minimum', { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm', size: 63 }] }],
    ['a split above a pane\'s maximum', { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm', size: 385 }] }],
    ['a split without a size', { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm' }] }],
    ['a height below a pane\'s minimum', { ...DEFAULT_DOCK_LAYOUT, height: 63 }],
    ['an infinite height', { ...DEFAULT_DOCK_LAYOUT, height: Number.POSITIVE_INFINITY }],
    ['splits that are not a list', { ...DEFAULT_DOCK_LAYOUT, splits: {} }],
    // a structured clone keeps an array's holes
    ['an order with a hole for a tool', { ...DEFAULT_DOCK_LAYOUT, order: Object.assign(new Array<unknown>(6), ['files', 'scm', 'graph', 'repos', 'search']) }],
    ['a hole in the hidden tabs', { ...DEFAULT_DOCK_LAYOUT, hidden: new Array<unknown>(1) }],
    ['a list', []],
  ];

  it.each(BROKEN_DOCKS)('refuses a shell report whole for %s, and reads such a file\'s dock as the default with a log line', (_name, dock) => {
    expect(parseDockLayout(dock)).toBeUndefined();
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, dock })).toBeUndefined();
    expect(parseShellLayout({ ...FILE_SIDEBAR, sidebarWidth: 333, dock }, log)?.layout).toEqual({ ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 333 });
    expect(lines).toEqual(['[layout] dropping the malformed tools dock']);
  });

  it('refuses a saved key with a hole in any of its lists', () => {
    // a structured clone keeps an array's holes
    const holed = (value: string): unknown[] => Object.assign(new Array<unknown>(2), [value]);
    expect(parseSearchHistory({ query: holed('a'), replace: [], include: [], exclude: [] })).toBeUndefined();
    expect(parseGraphChoice(holed('refs/heads/main'))).toBeUndefined();
    expect(parseRepositoryRows(holed('row'))).toBeUndefined();
    expect(parseFoldedGroups(holed('group'))).toBeUndefined();
    expect(parseFilesViewState({ expanded: holed('src'), scrollRows: 0 })).toBeUndefined();
  });

  it('logs a file\'s missing dock or Search states apart from a malformed one, and falls back to their defaults alone', () => {
    const { dock: _dock, search: _search, ...sidebar } = { ...FILE_SIDEBAR, sidebarWidth: 333 };
    expect(parseShellLayout(sidebar, log)).toEqual({ layout: { ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 333 }, views: EMPTY_VIEW_STATES });
    expect(lines).toEqual(['[layout] the file has no tools dock; using the default', '[layout] the file has no Search states; using the default']);
  });

  it('keeps the Graph\'s ref choice per repository root, the newest MAX_GRAPH_CHOICES, refusing a malformed choice and dropping a malformed file entry alone', async () => {
    const root = path.resolve(dir, 'repo');
    const choices: Record<string, GraphRefChoice> = { [root]: ['refs/heads/main', 'refs/remotes/origin/main'], [path.resolve(dir, 'b')]: 'all', [path.resolve(dir, 'c')]: 'auto' };
    expect(fileViews({ ...FILE_SIDEBAR, graph: choices })?.graph).toEqual(choices);
    expect(isGraphRoot('relative')).toBe(false);
    for (const bad of ['some', [], ['main'], ['refs/heads/a..b'], ['refs/heads/main', 'refs/heads/main'], Array.from({ length: MAX_GRAPH_CHOICE_REFS + 1 }, (_, i) => `refs/heads/b${i}`)]) {
      expect(parseGraphChoice(bad), JSON.stringify(bad).slice(0, 60)).toBeUndefined();
    }
    expect(fileViews({ ...FILE_SIDEBAR, graph: { ...choices, relative: 'auto' } })?.graph).toEqual(choices);
    expect(lines).toContain('[layout] dropping a malformed Graph ref choice');
    // the file keeps the newest, and so does a save past the bound, newest last
    const many = Object.fromEntries(Array.from({ length: MAX_GRAPH_CHOICES + 1 }, (_, i) => [path.resolve(dir, `r${i}`), 'all']));
    expect(Object.keys(fileViews({ ...FILE_SIDEBAR, graph: many })?.graph ?? {})).toEqual(Object.keys(many).slice(1));
    expect(MAX_GRAPH_CHOICE_REFS).toBe(MAX_SCM_HISTORY_REFS);
    const store = new WindowLayoutStore(dir, log);
    for (const key of Object.keys(many)) save(store, { kind: 'graph', key, revision: 0, choice: 'all' });
    save(store, { kind: 'graph', key: path.resolve(dir, 'r1'), revision: 0, choice: 'auto' });
    expect(Object.keys(store.views().graph)).toEqual([...Object.keys(many).slice(2), path.resolve(dir, 'r1')]);
    // Restore default layout keeps the choices, as it keeps the Search states
    store.reset();
    expect(store.views().graph[path.resolve(dir, 'r1')]).toBe('auto');
    await store.flush();
  });

  it('keeps each project\'s expanded Repositories rows, bounded, and drops a malformed file entry alone', () => {
    const rows = ['["group","","branches"]', '["folder","","branches","feat"]'];
    const views = fileViews({ ...FILE_SIDEBAR, repositories: { p1: rows, p2: 'x', p3: [1], '': rows, p4: Array.from({ length: 501 }, (_, i) => String(i)), p5: ['x'.repeat(2049)], p6: [''] } });
    expect(views?.repositories).toEqual({ p1: rows });
    expect(fileViews({ ...FILE_SIDEBAR, repositories: [] })?.repositories).toEqual({});
    expect(lines).toContain('[layout] dropping the malformed Repositories expanded rows');
    expect(parseRepositoryRows(rows)).toEqual(rows);
    for (const bad of ['row', [''], ['x'.repeat(MAX_REPOSITORY_ROW_ID_LENGTH + 1)], [1]]) expect(parseRepositoryRows(bad)).toBeUndefined();
  });

  it('bounds the expanded rows on each save, newest last, and trims a file to the newest projects', () => {
    const projects = (count: number, rows: readonly string[] = ['["group","","tags"]']) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, rows]));
    const store = new WindowLayoutStore(dir, log);
    for (const [key, rows] of Object.entries(projects(101))) save(store, { kind: 'repositories', key, revision: 0, rows });
    expect(Object.keys(store.views().repositories)).toEqual(Object.keys(projects(101)).slice(1));
    // a project keeps its newest rows, and the newest project the ids that fit the character budget
    const many = Array.from({ length: 501 }, (_, index) => `r${index}`);
    save(store, { kind: 'repositories', key: 'p5', revision: 0, rows: many });
    expect(store.views().repositories['p5']).toEqual(many.slice(1));
    expect(Object.keys(store.views().repositories).at(-1)).toBe('p5');
    const long = Array.from({ length: 500 }, (_, index) => `${index}`.padEnd(MAX_REPOSITORY_ROW_ID_LENGTH, 'x'));
    save(store, { kind: 'repositories', key: 'p1', revision: 0, rows: long });
    expect(Object.keys(store.views().repositories)).toEqual(['p1']);
    expect(store.views().repositories['p1']).toEqual(long.slice(-Math.floor((MAX_REPOSITORY_VIEW_CHARS - 2) / MAX_REPOSITORY_ROW_ID_LENGTH)));

    // the file keeps the newest 100 projects and the newest ids that fit, and logs what it drops
    const read = fileViews({ ...FILE_SIDEBAR, repositories: projects(101) })?.repositories;
    expect(Object.keys(read ?? {})).toEqual(Object.keys(projects(101)).slice(1));
    const trimmed = fileViews({ ...FILE_SIDEBAR, repositories: { old: ['["group","","tags"]'], p1: long } })?.repositories;
    expect(Object.keys(trimmed ?? {})).toEqual(['p1']);
    expect(lines.filter((line) => line === '[layout] dropping the oldest Repositories expanded rows past the layout\'s bounds')).toHaveLength(2);
  });

  it('bounds the Files states on each save, newest last, refuses a malformed one, and falls back field by field in the file', () => {
    const state = { expanded: ['src', 'src/lib'], focused: 'src/lib/a.ts', scrollRows: 3.5 };
    const worktree = 'p\u0000abcd1234';
    expect(parseFilesViewState(state)).toEqual(state);
    for (const bad of [
      [],
      { ...state, expanded: ['../up'] },
      { ...state, expanded: ['a\\b'] },
      { ...state, expanded: ['x'.repeat(MAX_RELATIVE_PATH_LENGTH + 1)] },
      { ...state, focused: '/abs' },
      { ...state, scrollRows: -1 },
      { ...state, scrollRows: Number.NaN },
      { ...state, scrollRows: Number.POSITIVE_INFINITY },
      { ...state, scrollRows: MAX_SHELL_COORDINATE + 1 },
      { expanded: [] },
    ]) expect(parseFilesViewState(bad), JSON.stringify(bad).slice(0, 80)).toBeUndefined();
    expect(parseFilesViewState({ ...state, scrollRows: MAX_SHELL_COORDINATE })).toEqual({ ...state, scrollRows: MAX_SHELL_COORDINATE });

    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'files', key: worktree, revision: 0, state: { expanded: [], scrollRows: 0 } });
    for (let index = 0; index < MAX_FILES_VIEW_STATES; index++) save(store, { kind: 'files', key: `p${index}`, revision: 0, state });
    expect(Object.keys(store.views().files)).toEqual(Array.from({ length: MAX_FILES_VIEW_STATES }, (_, index) => `p${index}`));
    const deep = Array.from({ length: MAX_EXPANDED_FOLDERS + 1 }, (_, index) => `d${index}`);
    save(store, { kind: 'files', key: 'p0', revision: 0, state: { expanded: deep, scrollRows: 0 } });
    expect(store.views().files['p0']?.expanded).toEqual(deep.slice(0, MAX_EXPANDED_FOLDERS));
    expect(Object.keys(store.views().files).at(-1)).toBe('p0');

    // the file keeps each root's valid fields, drops what names no root, and trims to the newest roots and the first folders
    const read = (files: unknown) => fileViews({ ...FILE_SIDEBAR, files })?.files;
    expect(read({ p: { expanded: ['../up'], focused: '/abs', scrollRows: 2 }, q: { expanded: ['a'], focused: 'a/b', scrollRows: -1 }, '': state, r: 'x' })).toEqual({
      p: { expanded: [], scrollRows: 2 },
      q: { expanded: ['a'], focused: 'a/b', scrollRows: 0 },
    });
    expect(lines.filter((line) => line === '[layout] dropping a root\'s malformed Files state fields')).toHaveLength(2);
    expect(lines.filter((line) => line === '[layout] dropping a malformed Files state')).toHaveLength(2);
    const many = Object.fromEntries(Array.from({ length: MAX_FILES_VIEW_STATES + 1 }, (_, index) => [`p${index}`, state]));
    expect(Object.keys(read(many) ?? {})).toEqual(Object.keys(many).slice(1));
    expect(read({ p: { expanded: deep, scrollRows: 0 } })?.['p']?.expanded).toEqual(deep.slice(0, MAX_EXPANDED_FOLDERS));
    // the character budget keeps the newest roots whole and the next one's first folders
    const long = Array.from({ length: MAX_EXPANDED_FOLDERS }, (_, index) => `${index}`.padEnd(MAX_RELATIVE_PATH_LENGTH, 'x'));
    const trimmed = read({ old: state, p: { expanded: long, scrollRows: 0 } });
    expect(Object.keys(trimmed ?? {})).toEqual(['p']);
    expect(trimmed?.['p']?.expanded).toEqual(long.slice(0, Math.floor((MAX_FILES_VIEW_CHARS - 1) / MAX_RELATIVE_PATH_LENGTH)));
    expect(lines.filter((line) => line === '[layout] dropping the oldest Files states past the layout\'s bounds')).toHaveLength(3);
    // a file written before Files kept its place has none, and says nothing of it
    lines = [];
    const { files: _files, ...older } = FILE_SIDEBAR;
    expect(fileViews(older)?.files).toEqual({});
    expect(lines).toEqual([]);
  });

  it('keeps a project keyed "__proto__" as an entry of the Search states and expanded rows, never as their prototype', () => {
    const view = { pattern: 'a', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' };
    // JSON.parse defines "__proto__" as an own key, as reading the file does
    const search: unknown = JSON.parse(`{"__proto__":${JSON.stringify(view)}}`);
    const repositories: unknown = JSON.parse('{"__proto__":["a"],"p1":[]}');
    const views = fileViews({ ...FILE_SIDEBAR, search, repositories });
    expect(Object.getPrototypeOf(views?.repositories)).toBe(Object.prototype);
    expect(Object.keys(views?.repositories ?? {})).toEqual(['__proto__', 'p1']);
    expect(Object.getPrototypeOf(views?.search)).toBe(Object.prototype);
    expect(Object.keys(views?.search ?? {})).toEqual(['__proto__']);
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'repositories', key: '__proto__', revision: 0, rows: ['a'] });
    expect(Object.getPrototypeOf(store.views().repositories)).toBe(Object.prototype);
    expect(Object.keys(store.views().repositories)).toEqual(['__proto__']);
  });

  it('keeps the Chats grouping and folded groups across a relaunch and a project move, and Restore default layout resets them', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, chatGrouping: 'date' });
    save(store, { kind: 'folded', key: 'p1', revision: 0, groups: ['project', 'abcd1234'] }, { kind: 'folded', key: 'p2', revision: 0, groups: ['pending:c1'] });
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect(reread.sidebar().chatGrouping).toBe('date');
    expect(reread.views().folded).toEqual({ p1: ['project', 'abcd1234'], p2: ['pending:c1'] });
    store.relocateProject({ key: 'p1', fsPath: path.resolve(dir, 'a') }, { key: 'p3', fsPath: path.resolve(dir, 'b') }, { os: process.platform });
    expect(store.views().folded).toEqual({ p3: ['project', 'abcd1234'], p2: ['pending:c1'] });
    store.reset();
    expect(store.sidebar().chatGrouping).toBe('worktree');
    expect(store.views().folded).toEqual({});
    await store.flush();
    expect(lines).toEqual([]);
  });

  it('refuses a fold saved on the groups Restore default layout unfolded', () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'folded', key: 'p1', revision: 0, groups: ['project'] });
    store.reset();
    expect(store.revision('folded', 'p1')).toBe(1);
    // the shell's copy from before the reset, saved with another fold toggled
    expect(store.saveViewState({ kind: 'folded', key: 'p1', revision: 0, groups: ['project', 'abcd1234'] })).toBe(false);
    expect(store.views().folded).toEqual({});
    save(store, { kind: 'folded', key: 'p1', revision: 1, groups: ['abcd1234'] });
    expect(store.views().folded).toEqual({ p1: ['abcd1234'] });
  });

  it('reads a layout written before the Chats grouping with the worktree grouping and nothing folded', () => {
    const { chatView: _absent, ...older } = FILE_SIDEBAR;
    expect(parseShellLayout({ ...older, sidebarWidth: 300 }, log)).toEqual({ layout: { ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 300 }, views: EMPTY_VIEW_STATES });
    expect(lines).toEqual([]);
  });

  it('bounds the folded groups on each save, newest last, and trims a file to the newest, dropping a malformed entry alone', () => {
    const projects = (count: number, groups: readonly string[] = ['project']) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, groups]));
    for (const bad of ['project', [1], [''], ['x'.repeat(MAX_ID_LENGTH + 1)]]) expect(parseFoldedGroups(bad), JSON.stringify(bad)).toBeUndefined();
    const store = new WindowLayoutStore(dir, log);
    for (const [key, groups] of Object.entries(projects(MAX_CHAT_VIEW_PROJECTS + 1))) save(store, { kind: 'folded', key, revision: 0, groups });
    expect(Object.keys(store.views().folded)).toEqual(Object.keys(projects(MAX_CHAT_VIEW_PROJECTS + 1)).slice(1));
    const many = Array.from({ length: MAX_FOLDED_GROUPS + 1 }, (_, index) => `w${index}`);
    save(store, { kind: 'folded', key: 'p1', revision: 0, groups: ['a', 'a', ...many] });
    expect(store.views().folded['p1']).toEqual(['a', ...many].slice(-MAX_FOLDED_GROUPS));
    // no folded group is no entry
    save(store, { kind: 'folded', key: 'p1', revision: 0, groups: [] });
    expect(Object.hasOwn(store.views().folded, 'p1')).toBe(false);

    const file = (chatView: unknown) => parseShellLayout({ ...FILE_SIDEBAR, chatView }, log);
    expect(Object.keys(file({ grouping: 'date', folded: projects(MAX_CHAT_VIEW_PROJECTS + 1) })?.views.folded ?? {})).toEqual(Object.keys(projects(MAX_CHAT_VIEW_PROJECTS + 1)).slice(1));
    expect(file({ grouping: 'date', folded: { p1: ['a', 'a', ''], p2: 'x', p3: ['b'] } })?.views.folded).toEqual({ p1: ['a'], p3: ['b'] });
    expect(file({ grouping: 'tags', folded: {} })?.layout?.chatGrouping).toBe('worktree');
    // a corrupt file's malformed projects are counted in one line
    expect(file({ grouping: 'date', folded: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`p${index}`, index])) })?.views.folded).toEqual({});
    expect(lines).toEqual([
      '[layout] dropping folded chat groups past the layout\'s bounds',
      '[layout] dropping projects\' malformed folded chat groups: 1',
      '[layout] dropping folded chat groups past the layout\'s bounds',
      '[layout] dropping the malformed Chats list grouping',
      '[layout] dropping projects\' malformed folded chat groups: 50',
    ]);
  });

  it('reads the grid\'s sash sizes alone from a report and rejects one out of range', () => {
    expect(parseGridSizes({ ...DEFAULT_GRID_LAYOUT, sideWidth: 640, bottomHeight: 300 })).toEqual({ sideWidth: 640, bottomHeight: 300 });
    expect(parseGridSizes({ sideWidth: -1, bottomHeight: 300 })).toBeUndefined();
    expect(parseGridSizes({ sideWidth: 640 })).toBeUndefined();
  });
});

describe('grid layout', () => {
  it('swaps a pane into an occupied slot, shows it, and keeps a maximized pane only while it keeps its slot', () => {
    const terminalSide = moveGridPane(DEFAULT_GRID_LAYOUT, 'terminal', 'side');
    expect(terminalSide.slots).toEqual({ main: 'chat', side: 'terminal', bottom: 'editor' });
    expect(terminalSide.visible).toEqual({ editor: true, terminal: true });
    const maximized = toggleGridMaximize(terminalSide, 'terminal');
    expect(maximized.maximized).toBe('terminal');
    expect(moveGridPane(maximized, 'editor', 'main').maximized).toBe('terminal');
    expect(moveGridPane(maximized, 'chat', 'side').maximized).toBeNull();
    expect(toggleGridPane(maximized, 'terminal')).toMatchObject({ visible: { terminal: false }, maximized: null });
    expect(toggleGridMaximize(maximized, 'terminal').maximized).toBeNull();
    expect(moveGridPane(DEFAULT_GRID_LAYOUT, 'chat', 'main')).toEqual(DEFAULT_GRID_LAYOUT);
  });

  it.each([
    ['a pane in two slots', { ...DEFAULT_GRID_LAYOUT, slots: { main: 'chat', side: 'chat', bottom: 'terminal' } }],
    ['an unknown pane', { ...DEFAULT_GRID_LAYOUT, slots: { main: 'browser', side: 'editor', bottom: 'terminal' } }],
    ['a string flag', { ...DEFAULT_GRID_LAYOUT, visible: { editor: 'yes', terminal: false } }],
    ['a negative size', { ...DEFAULT_GRID_LAYOUT, sideWidth: -1 }],
    ['an unknown maximized pane', { ...DEFAULT_GRID_LAYOUT, maximized: 'sidebar' }],
  ])('rejects %s', (_name, raw) => {
    expect(parseGridLayout(raw)).toBeUndefined();
  });

  it('reads a version 1 file with the Files section and the grid at their defaults, its tools as version 2 started them', () => {
    const v1Sidebar = { sidebarVisible: false, sidebarWidth: 300, sections: { projects: { collapsed: true, size: 120 }, chats: { collapsed: false } } };
    writeFile({ version: 1, sidebar: v1Sidebar });
    const { sections: _sections, ...kept } = v1Sidebar;
    const store = new WindowLayoutStore(dir, log);
    expect(store.sidebar()).toEqual({ ...kept, dock: V2_DOCK, grid: DEFAULT_GRID_LAYOUT, scm: DEFAULT_SHELL_LAYOUT.scm, chatGrouping: 'worktree' });
    expect(store.views()).toEqual(EMPTY_VIEW_STATES);
    expect(lines).toEqual([]);
  });

  it('resets the grid with Restore default layout and keeps the open editors, while clear drops them too', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, grid: moveGridPane(DEFAULT_GRID_LAYOUT, 'terminal', 'side') });
    store.setEditor({ tabs: [{ kind: 'log', name: 'Damocles.log' }], active: 0, recent: [] });
    store.reset();
    expect(store.sidebar().grid).toEqual(DEFAULT_GRID_LAYOUT);
    expect(store.editor().tabs).toHaveLength(1);
    store.clear();
    expect(store.editor()).toEqual(EMPTY_EDITOR);
    await store.flush();
  });

  it('flush waits for a write in flight and for one queued while it waits', async () => {
    const store = new WindowLayoutStore(dir, log);
    const onDisk = await flushAcrossHeldRename(path.join(dir, WINDOW_LAYOUT_FILE), {
      first: () => store.setEditor({ tabs: [{ kind: 'log', name: 'first.log' }], active: 0, recent: [] }),
      flush: () => store.flush(),
      second: () => store.setEditor({ tabs: [{ kind: 'log', name: 'second.log' }], active: 0, recent: [] }),
      onDisk: () => new WindowLayoutStore(dir, log).editor().tabs,
    });
    expect(onDisk).toEqual([{ kind: 'log', name: 'second.log' }]);
  });

  it('writes the changes made while a write waits to start once, with the state current when it starts', async () => {
    const store = new WindowLayoutStore(dir, log);
    const rename = vi.spyOn(fs.promises, 'rename');
    try {
      for (let scrollRows = 1; scrollRows <= 50; scrollRows++) store.saveViewState({ kind: 'files', key: 'p', revision: 0, state: { expanded: [], scrollRows } });
      await store.flush();
      expect(rename.mock.calls.filter(([, to]) => path.basename(String(to)) === WINDOW_LAYOUT_FILE)).toHaveLength(1);
    } finally {
      rename.mockRestore();
    }
    expect(new WindowLayoutStore(dir, log).views().files).toEqual({ p: { expanded: [], scrollRows: 50 } });
  });
});

describe('the window layout across a quit or a window close', () => {
  it('keeps the layout from before the teardown while sealed, and writes again once unsealed', async () => {
    const store = new WindowLayoutStore(dir, log);
    const placement = { bounds: { x: 10, y: 20, width: 1000, height: 700 }, maximized: false, fullScreen: false };
    store.setWindow(placement);
    store.setEditor({ tabs: [{ kind: 'log', name: 'kept.log' }], active: 0, recent: [] });
    await store.flush();
    const file = path.join(dir, WINDOW_LAYOUT_FILE);
    const before = fs.readFileSync(file, 'utf8');

    store.seal();
    store.setWindow({ ...placement, maximized: true });
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 400 });
    store.setEditor({ tabs: [], active: null, recent: [] });
    store.setTerminals({ ...DEFAULT_PERSISTED_TERMINALS, active: 3 });
    store.clearSearchHistory();
    store.reset();
    store.clear();
    await store.flush();
    expect(store.window()).toEqual(placement);
    expect(store.editor().tabs).toEqual([{ kind: 'log', name: 'kept.log' }]);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    store.unseal();
    store.setWindow({ ...placement, maximized: true });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).window()?.maximized).toBe(true);
  });
});

describe('pane layouts', () => {
  const A = { projectKey: 'p', chatId: 'a' };
  const B = { projectKey: 'p', chatId: 'b' };
  const OTHER = { projectKey: 'q', chatId: 'c' };
  const wide = (sidebarWidth: number) => ({ ...DEFAULT_SHELL_LAYOUT, sidebarWidth, grid: { ...DEFAULT_GRID_LAYOUT, sideWidth: sidebarWidth + 100 } });

  it('a scoped change records the chat and its project\'s last', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(400), B);
    // an unscoped change, such as a report made with no chat selected, records no chat
    store.setSidebar(wide(500));
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(B)?.grid.sideWidth).toBe(500);
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 'new:1' })?.sidebarWidth).toBe(400);
    expect(store.paneLayoutFor(OTHER)).toBeUndefined();
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect(reread.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(reread.paneLayoutFor({ projectKey: 'p', chatId: 'new:1' })?.sidebarWidth).toBe(400);
    expect(reread.sidebar().sidebarWidth).toBe(500);
    expect(lines).toEqual([]);
  });

  it('a stale report\'s per-chat parts go to its own chat and leave the shown layout', () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...wide(300), grid: { ...wide(300).grid, visible: { editor: false, terminal: true } } }, A);
    store.setSidebar(wide(400), B);
    const order = [...DEFAULT_DOCK_LAYOUT.order].reverse();
    store.savePane(A, (layout) => ({ ...layout, sidebarWidth: 350, dock: { ...layout.dock, order, height: 500 } }));
    const own = store.paneLayoutFor(A)!;
    expect({ width: own.sidebarWidth, height: own.dock.height, visible: own.grid.visible }).toEqual({ width: 350, height: 500, visible: { editor: false, terminal: true } });
    // the window-wide dock order applies to the shown layout, whose per-chat parts stay B's
    expect(store.sidebar()).toEqual({ ...wide(400), dock: { ...DEFAULT_DOCK_LAYOUT, order } });
    expect(store.paneLayoutFor(B)?.sidebarWidth).toBe(400);
  });

  it('reset(scope) touches only that chat and its project', () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(310), OTHER);
    store.setSidebar(wide(400), B);
    store.reset(B);
    expect(store.sidebar().sidebarWidth).toBe(DEFAULT_SHELL_LAYOUT.sidebarWidth);
    expect(store.paneLayoutFor(B)?.sidebarWidth).toBe(DEFAULT_SHELL_LAYOUT.sidebarWidth);
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 'new:1' })?.sidebarWidth).toBe(DEFAULT_SHELL_LAYOUT.sidebarWidth);
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor(OTHER)?.sidebarWidth).toBe(310);
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 'new:2' })?.sidebarWidth).toBe(310);
  });

  it('clear drops every pane layout', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(310), OTHER);
    store.clear();
    expect(store.paneLayoutFor(A)).toBeUndefined();
    expect(store.paneLayoutFor(OTHER)).toBeUndefined();
    await store.flush();
    expect(JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8')).paneLayouts).toEqual({});
  });

  it('seal blocks pane writes', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(310), B);
    await store.flush();
    const file = path.join(dir, WINDOW_LAYOUT_FILE);
    const before = fs.readFileSync(file, 'utf8');
    store.seal();
    store.setSidebar(wide(400), A);
    store.savePane(A, (layout) => ({ ...layout, sidebarWidth: 500 }));
    store.reset(A);
    store.chatShown(A);
    store.chatShown(OTHER);
    store.renameChat('a', 's');
    store.moveChat('a', 'q');
    store.forgetChat('a');
    store.forgetHost('local');
    store.forgetProjectsExcept(() => false, () => false);
    store.relocateProject({ key: 'p', fsPath: '/p' }, { key: 'r', fsPath: '/r' }, { os: 'linux' });
    store.clear();
    await store.flush();
    expect(store.paneLayoutFor(A)?.sidebarWidth).toBe(300);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('a chat shown is its newest use, written in the file\'s own format; showing the newest again writes nothing', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), A);
    store.setSidebar(wide(400), B);
    await store.flush();
    const file = path.join(dir, WINDOW_LAYOUT_FILE);
    const savedOf = (text: string, chatId: string): number => JSON.parse(text).paneLayouts.p.chats[chatId].saved;
    const before = fs.readFileSync(file, 'utf8');
    store.chatShown(B);
    await store.flush();
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    store.chatShown(A);
    await store.flush();
    const after = fs.readFileSync(file, 'utf8');
    expect(savedOf(after, 'a')).toBeGreaterThan(savedOf(after, 'b'));
    expect(JSON.parse(after).paneLayouts.p.last.sidebarWidth).toBe(400);
    expect(after).toBe(`${JSON.stringify(JSON.parse(after), null, 2)}\n`);
  });

  it('follows a chat\'s rename, move and delete, and a project\'s relocation and removal', () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar(wide(300), { projectKey: 'p', chatId: 'new:1' });
    store.renameChat('new:1', 's1');
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 's1' })?.sidebarWidth).toBe(300);
    store.setSidebar(wide(400), OTHER);
    store.moveChat('s1', 'q');
    store.forgetChat('c');
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 's1' })?.sidebarWidth).toBe(300);
    store.relocateProject({ key: 'q', fsPath: '/q' }, { key: 'r', fsPath: '/r' }, { os: 'linux' });
    expect(store.paneLayoutFor({ projectKey: 'r', chatId: 's1' })?.sidebarWidth).toBe(300);
    expect(store.paneLayoutFor({ projectKey: 'q', chatId: 's1' })).toBeUndefined();
    store.forgetProjectsExcept((key) => key !== 'r', () => true);
    expect(store.paneLayoutFor({ projectKey: 'r', chatId: 's1' })).toBeUndefined();
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 'x' })?.sidebarWidth).toBe(300);
    store.forgetHost('local');
    expect(store.paneLayoutFor({ projectKey: 'p', chatId: 'x' })).toBeUndefined();
  });
});

describe('Search view state', () => {
  const OLD_VIEW = { pattern: 'fo+', isRegex: true, matchCase: true, wholeWord: false, useExcludeSettingsAndIgnoreFiles: false, replaceOpen: true, include: 'src/**', exclude: '*.md' };
  const HISTORY = { query: ['a', 'fo+'], replace: ['b'], include: ['src/**'], exclude: [] };
  const VIEW = { ...OLD_VIEW, onlyOpenEditors: true, preserveCase: true, detailsOpen: true, viewMode: 'tree' as const, history: HISTORY, replaceText: 'b$1' };

  it('restores each project\'s query, toggles, replace row and globs after a relaunch', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, open: 'search' } });
    save(store, { kind: 'search', key: 'p1', revision: 0, state: VIEW }, { kind: 'search', key: 'p2', revision: 0, state: { ...VIEW, pattern: 'other' } });
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect(reread.views().search).toEqual({ p1: VIEW, p2: { ...VIEW, pattern: 'other' } });
    expect(reread.sidebar().dock.open).toBe('search');
    expect(lines).toEqual([]);
  });

  it('reads a Search state written before the open-editors toggle, Preserve Case, details, view mode and history with their defaults', () => {
    expect(parseSearchViewState(OLD_VIEW)).toEqual({ ...OLD_VIEW, onlyOpenEditors: false, preserveCase: false, detailsOpen: false, viewMode: 'list', history: { query: [], replace: [], include: [], exclude: [] }, replaceText: '' });
  });

  it("keeps the replace text within the replace input's bound and refuses one that is too long or not a string", () => {
    expect(parseSearchViewState({ ...VIEW, replaceText: 'x'.repeat(2000) })?.replaceText).toBe('x'.repeat(2000));
    expect(parseSearchViewState({ ...VIEW, replaceText: 'x'.repeat(2001) })).toBeUndefined();
    expect(parseSearchViewState({ ...VIEW, replaceText: 7 })).toBeUndefined();
  });

  it('refuses a history over VS Code\'s 100 entries, an entry longer than its input allows, or a list that is not strings', () => {
    expect(parseSearchHistory(HISTORY)).toEqual(HISTORY);
    expect(parseSearchHistory({ ...HISTORY, query: Array.from({ length: 100 }, (_, i) => String(i)) })).toBeDefined();
    expect(parseSearchHistory({ ...HISTORY, query: Array.from({ length: 101 }, (_, i) => String(i)) })).toBeUndefined();
    expect(parseSearchHistory({ ...HISTORY, query: ['x'.repeat(2001)] })).toBeUndefined();
    expect(parseSearchHistory({ ...HISTORY, include: ['y'.repeat(4001)] })).toBeUndefined();
    expect(parseSearchHistory({ ...HISTORY, replace: [1] })).toBeUndefined();
    expect(parseSearchHistory({ query: [], replace: [], include: [] })).toBeUndefined();
    expect(parseSearchViewState({ ...VIEW, history: { ...HISTORY, exclude: 'x' } })).toBeUndefined();
    expect(parseSearchViewState({ ...VIEW, viewMode: 'grid' })).toBeUndefined();
  });

  it('clears every project\'s history on Clear Search History and keeps the rest of each state', async () => {
    const store = new WindowLayoutStore(dir, log);
    const empty = { query: [], replace: [], include: [], exclude: [] };
    save(store, { kind: 'search', key: 'p1', revision: 0, state: VIEW }, { kind: 'search', key: 'p2', revision: 0, state: { ...VIEW, pattern: 'other' } }, { kind: 'search', key: 'p3', revision: 0, state: { ...VIEW, history: empty } });
    store.clearSearchHistory();
    expect(store.views().search).toEqual({ p1: { ...VIEW, history: empty }, p2: { ...VIEW, pattern: 'other', history: empty }, p3: { ...VIEW, history: empty } });
    // only the keys it changed get a new revision
    expect([store.revision('search', 'p1'), store.revision('search', 'p2'), store.revision('search', 'p3')]).toEqual([1, 1, 0]);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).views().search['p1']?.history).toEqual(empty);
  });

  it('refuses a Search save based on the history Clear Search History cleared, so the history stays cleared', async () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'search', key: 'p1', revision: 0, state: VIEW });
    store.clearSearchHistory();
    // the shell's next save from its copy of before the clear, a new pattern typed
    expect(store.saveViewState({ kind: 'search', key: 'p1', revision: 0, state: { ...VIEW, pattern: 'typed' } })).toBe(false);
    expect(store.views().search['p1']?.history).toEqual(EMPTY_VIEW_HISTORY);
    // once the shell took the cleared state, its saves land again
    save(store, { kind: 'search', key: 'p1', revision: 1, state: { ...VIEW, pattern: 'typed', history: { ...EMPTY_VIEW_HISTORY, query: ['typed'] } } });
    expect(store.views().search['p1']?.history.query).toEqual(['typed']);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).views().search['p1']?.pattern).toBe('typed');
  });

  it('drops a malformed or oversized project entry and keeps the rest', () => {
    const views = fileViews({
      ...FILE_SIDEBAR,
      search: { good: VIEW, long: { ...VIEW, pattern: 'x'.repeat(2001) }, globs: { ...VIEW, include: 'y'.repeat(4001) }, flag: { ...VIEW, isRegex: 'yes' }, missing: { pattern: 'a' } },
    });
    expect(views?.search).toEqual({ good: VIEW });
    expect(fileViews({ ...FILE_SIDEBAR, search: [] })?.search).toEqual({});
    expect(lines).toEqual(['[layout] dropping the malformed Search states']);
  });

  it('keeps the saved queries through Restore default layout and drops them when layouts are not restored', async () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'search', key: 'p1', revision: 0, state: VIEW });
    store.reset();
    expect(store.views().search).toEqual({ p1: VIEW });
    expect(store.revision('search', 'p1')).toBe(0);
    store.clear();
    expect(store.views()).toEqual(EMPTY_VIEW_STATES);
    // a save from before the clear cannot bring the query back
    expect(store.saveViewState({ kind: 'search', key: 'p1', revision: 0, state: VIEW })).toBe(false);
    await store.flush();
  });
});

describe('saved editors', () => {
  const BACKUP = '0f8fad5b-d9cb-469f-a165-70867728950e';
  const OUTSIDE_README = path.resolve(os.tmpdir(), 'outside', 'readme.md');

  it('keeps every valid tab and recent file and drops each malformed one with a log line', () => {
    const editor = parsePersistedEditor({
      tabs: [
        { kind: 'code', file: { projectKey: 'p', relativePath: 'src/a.ts' }, backupId: BACKUP },
        { kind: 'code', file: { projectKey: 'p', relativePath: '../escape.ts' } },
        { kind: 'markdownPreview', path: OUTSIDE_README },
        { kind: 'code', path: 'relative.ts' },
        { kind: 'settings', scope: 'user' },
        { kind: 'settings', scope: 'machine' },
        { kind: 'log', name: 'Damocles.log' },
        { kind: 'log', name: '../../secrets.log' },
        { kind: 'untitled', backupId: BACKUP },
        { kind: 'untitled' },
        { kind: 'diff' },
        { kind: 'code', file: { projectKey: 'p', relativePath: 'b.ts' }, backupId: 'not-a-uuid' },
      ],
      active: 6,
      recent: [{ projectKey: 'p', relativePath: 'src/a.ts' }, { projectKey: 'p', relativePath: '/abs' }],
    }, log);
    expect(editor.tabs).toEqual([
      { kind: 'code', file: { projectKey: 'p', relativePath: 'src/a.ts' }, backupId: BACKUP },
      { kind: 'markdownPreview', path: OUTSIDE_README },
      { kind: 'settings', scope: 'user' },
      { kind: 'log', name: 'Damocles.log' },
      { kind: 'untitled', backupId: BACKUP },
    ]);
    expect(editor.active).toBe(3);
    expect(editor.recent).toEqual([{ projectKey: 'p', relativePath: 'src/a.ts' }]);
    expect(lines.filter((line) => line === '[layout] dropping a malformed editor tab')).toHaveLength(7);
    expect(lines).toContain('[layout] dropping a malformed recent file');
  });

  it('keeps a host file tab by its authority and its path in either OS\'s rules, ignoring an old rule key, and drops a malformed one', () => {
    const posix = { kind: 'code', authority: 'ssh+h1', path: '/home/me/.damocles/plans/fix-it-0123abcd.md' };
    const win32 = { kind: 'markdownPreview', authority: 'wsl+x', path: 'C:\\Users\\me\\.damocles\\plans\\a.md' };
    expect(parsePersistedTab(posix)).toEqual(posix);
    expect(parsePersistedTab(win32)).toEqual(win32);
    expect(parsePersistedTab({ ...posix, outside: 'rule' })).toEqual(posix);
    expect(parsePersistedTab({ ...posix, outside: 'rule', editable: true })).toEqual(posix);
    for (const malformed of [
      { ...posix, authority: '' },
      { ...posix, authority: 7 },
      { ...posix, authority: 'local' },
      { ...posix, authority: 'x'.repeat(5000) },
      { ...posix, path: 'plans/a.md' },
      { ...posix, path: '/home/me/a.md\0' },
      { ...posix, backupId: BACKUP },
      { ...posix, kind: 'settings' },
    ]) {
      expect(parsePersistedTab(malformed), JSON.stringify(malformed)).toBeUndefined();
    }
    expect(parsePersistedEditor({ tabs: [posix, { ...posix, path: 7 }], active: 0, recent: [] }, log).tabs).toEqual([posix]);
    expect(lines).toContain('[layout] dropping a malformed editor tab');
  });

  it('keeps a file of this computer outside every project by its path, with a backup or without one, ignoring an old rule key', () => {
    const outsideTab = { kind: 'code', path: OUTSIDE_README };
    expect(parsePersistedTab(outsideTab)).toEqual(outsideTab);
    expect(parsePersistedTab({ ...outsideTab, backupId: BACKUP })).toEqual({ ...outsideTab, backupId: BACKUP });
    expect(parsePersistedTab({ ...outsideTab, editable: true })).toEqual(outsideTab);
    expect(parsePersistedTab({ ...outsideTab, outside: 'rule', backupId: BACKUP })).toEqual({ ...outsideTab, backupId: BACKUP });
    for (const malformed of [
      { ...outsideTab, path: 'relative.md' },
      { ...outsideTab, path: `${OUTSIDE_README}\0` },
      { ...outsideTab, backupId: 'not-a-uuid' },
    ]) {
      expect(parsePersistedTab(malformed), JSON.stringify(malformed)).toBeUndefined();
    }
  });

  it('keeps an HTML preview tab by its project file only, with no backup and nothing outside a project', () => {
    const preview = { kind: 'htmlPreview', file: { projectKey: 'p', relativePath: 'site/index.html' } };
    expect(parsePersistedTab(preview)).toEqual(preview);
    for (const malformed of [
      { ...preview, backupId: BACKUP },
      { ...preview, file: { projectKey: 'p', relativePath: '../index.html' } },
      { kind: 'htmlPreview', path: OUTSIDE_README },
      { kind: 'htmlPreview' },
    ]) {
      expect(parsePersistedTab(malformed), JSON.stringify(malformed)).toBeUndefined();
    }
  });

  it('keeps a media or PDF tab by its project file or its path outside every project, with no backup and no position', () => {
    const media = { kind: 'media', file: { projectKey: 'p', relativePath: 'clips/demo.mp4' } };
    expect(parsePersistedTab(media)).toEqual(media);
    expect(parsePersistedTab({ ...media, kind: 'pdf' })).toEqual({ ...media, kind: 'pdf' });
    // a restored media tab plays from its start, and a restored PDF tab opens at page 1, fit width
    expect(parsePersistedTab({ ...media, positionMs: 12_000 })).toEqual(media);
    expect(parsePersistedTab({ ...media, kind: 'pdf', page: 4, zoom: 'percent', percent: 125, rotation: 90, password: 'SENTINEL-7f3a' })).toEqual({ ...media, kind: 'pdf' });
    expect(parsePersistedTab({ kind: 'media', path: OUTSIDE_README })).toEqual({ kind: 'media', path: OUTSIDE_README });
    expect(parsePersistedTab({ kind: 'pdf', authority: 'ssh:box', path: '/srv/demo.pdf' })).toEqual({ kind: 'pdf', authority: 'ssh:box', path: '/srv/demo.pdf' });
    for (const malformed of [
      { ...media, backupId: BACKUP },
      { ...media, file: { projectKey: 'p', relativePath: '../demo.mp4' } },
      { kind: 'media', path: OUTSIDE_README, backupId: BACKUP },
      { kind: 'media', path: 'clips/demo.mp4' },
      { kind: 'media', authority: 'local', path: '/srv/demo.mp4' },
      { kind: 'media', authority: 'ssh:box', path: 'srv/demo.mp4' },
      { kind: 'media' },
    ]) {
      expect(parsePersistedTab(malformed), JSON.stringify(malformed)).toBeUndefined();
    }
  });

  it('keeps a saved Search Editor by its .code-search file or by its header, and drops one out of bounds', () => {
    const config = { query: 'x', isRegex: false, matchCase: true, wholeWord: false, include: '', exclude: '', useExcludeSettingsAndIgnoreFiles: true, onlyOpenEditors: false, contextLines: 2, showIncludesExcludes: false };
    expect(parsePersistedTab({ kind: 'searchEditor', file: { projectKey: 'p', relativePath: 'q.code-search' }, backupId: BACKUP })).toEqual({ kind: 'searchEditor', file: { projectKey: 'p', relativePath: 'q.code-search' }, backupId: BACKUP });
    expect(parsePersistedTab({ kind: 'searchEditor', projectKey: 'p', config })).toEqual({ kind: 'searchEditor', projectKey: 'p', config });
    expect(parsePersistedTab({ kind: 'searchEditor', config })).toEqual({ kind: 'searchEditor', config });
    expect(parsePersistedTab({ kind: 'searchEditor', file: { projectKey: 'p', relativePath: '../q.code-search' } })).toBeUndefined();
    expect(parsePersistedTab({ kind: 'searchEditor', projectKey: 'p', config: { ...config, contextLines: Number.POSITIVE_INFINITY } })).toBeUndefined();
    expect(parsePersistedTab({ kind: 'searchEditor', projectKey: 7, config })).toBeUndefined();
    expect(parseSearchEditorConfig({ ...config, contextLines: 101 })).toBeUndefined();
    expect(parseSearchEditorConfig({ ...config, contextLines: -1 })).toBeUndefined();
    expect(parseSearchEditorConfig({ ...config, query: 'q'.repeat(2001) })).toBeUndefined();
  });

  it('round-trips the editor through the file', async () => {
    const store = new WindowLayoutStore(dir, log);
    const editor = {
      tabs: [
        { kind: 'code' as const, file: { projectKey: 'p', relativePath: 'a.ts' } },
        { kind: 'code' as const, path: OUTSIDE_README, backupId: BACKUP },
        { kind: 'code' as const, authority: 'ssh+h1', path: '/etc/hosts' },
      ],
      active: 0,
      recent: [{ projectKey: 'p', relativePath: 'a.ts' }],
    };
    store.setEditor(editor);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).editor()).toEqual(editor);
  });

  it('round-trips the tab arrangement', async () => {
    const store = new WindowLayoutStore(dir, log);
    const editor = {
      tabs: [{ kind: 'code' as const, file: { projectKey: 'p', relativePath: 'a.ts' } }],
      active: 0,
      recent: [],
      order: ['artifact:chat-1:chat-1.page', 'file:abc', 'terminal:term-1'],
    };
    store.setEditor(editor);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).editor()).toEqual(editor);
  });

  it('reads the arrangement within its bounds: a malformed or repeated key is dropped, keys past the cap unread, and a list that is no list logged and ignored', () => {
    const tab = { kind: 'code', file: { projectKey: 'p', relativePath: 'a.ts' } };
    const read = (order: unknown): PersistedEditor => parsePersistedEditor({ tabs: [tab], active: 0, recent: [], order }, log);
    expect(read(['b', '', 7, 'x'.repeat(MAX_TAB_ORDER_KEY_LENGTH + 1), 'a', 'b', null, 'x'.repeat(MAX_TAB_ORDER_KEY_LENGTH)]).order).toEqual(['b', 'a', 'x'.repeat(MAX_TAB_ORDER_KEY_LENGTH)]);
    expect(lines).toEqual(['[layout] dropping malformed editor tab order keys: 5']);
    lines = [];
    const many = Array.from({ length: MAX_TAB_ORDER_KEYS + 5 }, (_, index) => `k${index}`);
    expect(read(many).order).toEqual(many.slice(0, MAX_TAB_ORDER_KEYS));
    expect(lines).toEqual(['[layout] dropping editor tab order keys past the layout\'s bounds: 5']);
    for (const order of ['k', 3, { 0: 'k' }, null]) {
      lines = [];
      expect(read(order), JSON.stringify(order)).toEqual({ tabs: [tab], active: 0, recent: [] });
      expect(lines).toEqual(['[layout] dropping a malformed editor tab order']);
    }
    lines = [];
    expect(read(undefined)).not.toHaveProperty('order');
    expect(read([])).not.toHaveProperty('order');
    expect(lines).toEqual([]);
  });

  describe('a tab its owner reopens', () => {
    const HASH = 'a'.repeat(40);
    const SHA256 = 'b'.repeat(64);
    const repo = { projectKey: 'p', root: '' };
    const valid: OwnedTab[] = [
      { kind: 'diff', repo, diff: { op: 'change', path: 'src/a.ts', group: 'workingTree' } },
      { kind: 'diff', repo: { projectKey: 'p', root: '../parent' }, diff: { op: 'commits', left: { commit: HASH, path: 'old.ts' }, right: { commit: SHA256, path: 'new.ts' } } },
      { kind: 'diff', repo: { projectKey: 'p', root: 'nested/lib' }, diff: { op: 'workspace', path: 'a.ts' } },
      { kind: 'changes', repo, changes: { op: 'group', group: 'untracked' } },
      { kind: 'changes', repo, changes: { op: 'commit', commit: HASH } },
      { kind: 'changes', repo, changes: { op: 'refs', left: { hash: HASH, label: 'main' }, right: { hash: SHA256, label: 'origin/main' } } },
      { kind: 'changes', repo, changes: { op: 'stash', hash: HASH } },
      { kind: 'timeline', repo, repoPath: 'src/a.ts' },
      { kind: 'merge', repo, repoPath: 'src/a.ts' },
      { kind: 'jobLog', repo, host: 'gitlab.example.com:8443', jobId: 9203 },
      { kind: 'review', chat: 'panel-1', scope: 'turn' },
    ];

    it('reads each kind rebuilt field by field, so nothing but its identities is kept', () => {
      for (const tab of valid) expect(parsePersistedTab(tab), JSON.stringify(tab)).toEqual(tab);
      expect(parsePersistedTab({ ...valid[0], content: 'the diff text', diff: { op: 'change', path: 'src/a.ts', group: 'workingTree', text: 'x' } })).toEqual(valid[0]);
      expect(parsePersistedTab({ ...valid[9], token: 'glpat-secret', text: 'the log' })).toEqual(valid[9]);
    });

    it('drops a malformed one, logged, and keeps the rest', () => {
      const malformed: unknown[] = [
        { ...valid[0], backupId: BACKUP },
        { ...valid[0], repo: { projectKey: 'p', root: '/srv/abs' } },
        { ...valid[0], repo: { projectKey: 'p', root: 'C:/abs' } },
        { ...valid[0], repo: { projectKey: 'p', root: 'a//b' } },
        { ...valid[0], repo: { projectKey: 'p', root: './a' } },
        { ...valid[0], repo: { projectKey: 'p', root: 'a\0b' } },
        { ...valid[0], repo: { projectKey: 'p', root: 'x'.repeat(5000) } },
        { ...valid[0], repo: { projectKey: '', root: '' } },
        { ...valid[0], repo: { projectKey: 'k'.repeat(MAX_ID_LENGTH + 1), root: '' } },
        { ...valid[0], repo: undefined },
        { kind: 'diff', repo, diff: { op: 'change', path: '../a.ts', group: 'workingTree' } },
        { kind: 'diff', repo, diff: { op: 'change', path: 'a.ts', group: 'stashes' } },
        { kind: 'diff', repo, diff: { op: 'patch', path: 'a.ts' } },
        { kind: 'diff', repo, diff: { op: 'commits', left: { commit: 'HEAD', path: 'a.ts' }, right: { commit: HASH, path: 'a.ts' } } },
        { kind: 'diff', repo, diff: { op: 'commits', left: { commit: HASH, path: 'a.ts' } } },
        { kind: 'changes', repo, changes: { op: 'commit', commit: HASH.toUpperCase() } },
        { kind: 'changes', repo, changes: { op: 'refs', left: { hash: HASH, label: '' }, right: { hash: HASH, label: 'main' } } },
        { kind: 'changes', repo, changes: { op: 'refs', left: { hash: HASH, label: 'a\nb' }, right: { hash: HASH, label: 'main' } } },
        { kind: 'changes', repo, changes: { op: 'refs', left: { hash: HASH, label: 'l'.repeat(256) }, right: { hash: HASH, label: 'main' } } },
        { kind: 'changes', repo, changes: { op: 'stash', hash: 7 } },
        { kind: 'timeline', repo, repoPath: '' },
        { kind: 'merge', repo, repoPath: 'a\\b.ts' },
        { kind: 'jobLog', repo, host: 'gitlab.com', jobId: 0 },
        { kind: 'jobLog', repo, host: 'gitlab.com', jobId: 1.5 },
        { kind: 'jobLog', repo, host: '', jobId: 1 },
        { kind: 'jobLog', repo, host: 'git lab', jobId: 1 },
        { kind: 'jobLog', repo, host: 'h'.repeat(1025), jobId: 1 },
        { kind: 'review', chat: 'ssh+box|panel-1', scope: 'chat' },
        { kind: 'review', chat: 'panel-1', scope: 'all' },
        { kind: 'review', scope: 'chat' },
      ];
      for (const tab of malformed) expect(parsePersistedTab(tab), JSON.stringify(tab)).toBeUndefined();
      const editor = parsePersistedEditor({ tabs: [valid[7], ...malformed.slice(0, 2), valid[10]], active: 3, recent: [] }, log);
      expect(editor).toEqual({ tabs: [valid[7], valid[10]], active: 1, recent: [] });
      expect(lines).toEqual(['[layout] dropping a malformed editor tab', '[layout] dropping a malformed editor tab']);
    });

    it('round-trips through the file beside the tabs a file written before it holds', async () => {
      const store = new WindowLayoutStore(dir, log);
      const tabs: PersistedTab[] = [{ kind: 'code', file: { projectKey: 'p', relativePath: 'a.ts' } }, ...valid];
      const editor = { tabs, active: 3, recent: [], order: tabs.map(savedTabKey).reverse() };
      store.setEditor(editor);
      await store.flush();
      expect(new WindowLayoutStore(dir, log).editor()).toEqual(editor);
      expect(lines).toEqual([]);
    });
  });
});

// The older form: a flat terminal list cut into groups by pane counts.
const single = { panes: 1, activePane: 0, sizes: [1] };
const savedTerminal = (profileId: string): Record<string, unknown> => ({ profileId, projectKey: 'p', name: null, customIcon: null, color: null });
const local = (profileId: string, projectKey: string | null = 'p'): Extract<PersistedPane, { kind: 'local' }> => ({ kind: 'local', profileId, projectKey, name: null, customIcon: null, color: null });
const alone = (pane: PersistedPane): PersistedTerminalGroup => ({ panes: [pane], activePane: 0, sizes: [1] });
const layoutOf = (groups: PersistedTerminalGroup[], active: number | null, listWidthRem = 12, editor: PersistedPane[] = []): PersistedTerminals => ({ version: 2, listWidthRem, groups, active, editor });

describe('saved terminals written in the older form', () => {
  it('reads the split groups as groups of local panes, the active terminal as its group\'s active pane', () => {
    const terminals = [savedTerminal('pwsh'), savedTerminal('cmd'), savedTerminal('bash')];
    const groups = [{ panes: 2, activePane: 0, sizes: [0.6, 0.4] }, single];
    expect(parsePersistedTerminals({ terminals, active: 1, listWidthRem: 12, groups }, log)).toEqual(layoutOf([{ panes: [local('pwsh'), local('cmd')], activePane: 1, sizes: [0.6, 0.4] }, alone(local('bash'))], 0));
    expect(parsePersistedTerminals({ terminals, active: 2, listWidthRem: 12, groups }, log)).toEqual(layoutOf([{ panes: [local('pwsh'), local('cmd')], activePane: 0, sizes: [0.6, 0.4] }, alone(local('bash'))], 1));
    expect(parsePersistedTerminals({ terminals, active: 1, listWidthRem: 12 }, log)).toEqual(layoutOf([alone(local('pwsh')), alone(local('cmd')), alone(local('bash'))], 1));
    expect(lines).toEqual([]);
  });

  it('gives each terminal its own group, with a log line, when the saved groups do not fit the list', () => {
    const terminals = [savedTerminal('pwsh'), savedTerminal('cmd'), savedTerminal('bash')];
    const broken: unknown[] = [
      'x',
      [{ panes: 2, activePane: 0, sizes: [0.5, 0.5] }],
      [{ panes: 2, activePane: 0, sizes: [0.5, 0.5] }, { panes: 2, activePane: 0, sizes: [0.5, 0.5] }],
      [{ panes: 2, activePane: 2, sizes: [0.5, 0.5] }, single],
      [{ panes: 2, activePane: 0, sizes: [0.9, 0.2] }, single],
      [{ panes: 2, activePane: 0, sizes: [0.99, 0.01] }, single],
      [{ panes: 2, activePane: 0, sizes: [0.5] }, single],
      [{ panes: 0, activePane: 0, sizes: [] }, { panes: 3, activePane: 0, sizes: [0.4, 0.3, 0.3] }],
      [{ panes: 2.5, activePane: 0, sizes: [0.5, 0.5] }, single],
      [{ panes: 2, activePane: 0, sizes: [0.5, '0.5'] }, single],
      ['x', single, single],
    ];
    for (const groups of broken) {
      expect(parsePersistedTerminals({ terminals, active: 0, listWidthRem: 12, groups }, log).groups).toEqual([alone(local('pwsh')), alone(local('cmd')), alone(local('bash'))]);
    }
    expect(lines.filter((line) => line === '[layout] the saved terminal groups do not fit the terminal list; giving each terminal its own group')).toHaveLength(broken.length);
    const many = Array.from({ length: 9 }, () => savedTerminal('pwsh'));
    expect(parsePersistedTerminals({ terminals: many, active: 0, listWidthRem: 12, groups: [{ panes: 9, activePane: 0, sizes: Array.from({ length: 9 }, () => 1 / 9) }] }, log).groups).toHaveLength(9);
  });

  it('gives each terminal its own group when a malformed terminal was dropped from a split list', () => {
    const parsed = parsePersistedTerminals({ terminals: [savedTerminal('pwsh'), 'x', savedTerminal('bash')], active: 0, listWidthRem: 12, groups: [{ panes: 3, activePane: 0, sizes: [0.4, 0.3, 0.3] }] }, log);
    expect(parsed.groups).toEqual([alone(local('pwsh')), alone(local('bash'))]);
  });

  it('drops each malformed terminal, keeps the active one on its terminal, and clamps the list width', () => {
    const parsed = parsePersistedTerminals({
      terminals: [{ profileId: 'pwsh' }, { profileId: '', projectKey: 'p' }, { profileId: 'cmd', projectKey: 'p', cwd: 'C:\\' }, 'x', { profileId: 'bash', projectKey: 'q' }],
      active: 4,
      listWidthRem: 100,
    }, log);
    // a path stored beside a terminal is never read back
    expect(parsed).toEqual(layoutOf([alone(local('cmd')), alone(local('bash', 'q'))], 1, TERMINAL_LIST_MAX_REM));
    expect(lines.filter((line) => line === '[layout] dropping a malformed terminal')).toHaveLength(3);
    expect(parsePersistedTerminals({ terminals: [], active: 0, listWidthRem: 0 }, log)).toEqual(layoutOf([], null, TERMINAL_LIST_MIN_REM));
    expect(parsePersistedTerminals('x', log)).toEqual(DEFAULT_PERSISTED_TERMINALS);
  });

  it('keeps a home folder terminal, whose project key is null', () => {
    const parsed = parsePersistedTerminals({ terminals: [{ profileId: 'pwsh', projectKey: null }, { profileId: 'cmd', projectKey: 7 }], active: 0, listWidthRem: 12 }, log);
    expect(parsed.groups).toEqual([alone(local('pwsh', null))]);
  });

  it('drops a stored name, icon or color main would refuse now, and keeps the terminal', () => {
    const parsed = parsePersistedTerminals({
      terminals: [
        { profileId: 'pwsh', projectKey: 'p', name: 'evil\u202Etxt', customIcon: '../../x', color: '#f00' },
        { profileId: 'cmd', projectKey: 'q', name: 'x'.repeat(65), customIcon: 'powershell', color: 7 },
        { profileId: 'bash', projectKey: 'r', name: '  ok  ', customIcon: 'bug', color: 'red' },
        { profileId: 'zsh', projectKey: 's' },
      ],
      active: 0,
      listWidthRem: 12,
    }, log);
    expect(parsed.groups.flatMap((group) => group.panes)).toEqual([
      local('pwsh', 'p'),
      local('cmd', 'q'),
      { ...local('bash', 'r'), name: 'ok', customIcon: 'bug', color: 'red' },
      local('zsh', 's'),
    ]);
    expect(lines.filter((line) => line === '[layout] dropping the malformed name of a terminal')).toHaveLength(2);
    expect(lines.filter((line) => line === '[layout] dropping the unknown icon of a terminal')).toHaveLength(2);
    expect(lines.filter((line) => line === '[layout] dropping the unknown color of a terminal')).toHaveLength(2);
  });

  it('migrates a file\'s older section on read and writes the current form on the next change', async () => {
    writeFile({ version: 2, sidebar: V2_SIDEBAR, terminals: { terminals: [savedTerminal('pwsh'), savedTerminal('cmd')], active: 1, listWidthRem: 14, groups: [{ panes: 2, activePane: 1, sizes: [0.5, 0.5] }] } });
    const store = new WindowLayoutStore(dir, log);
    const migrated = layoutOf([{ panes: [local('pwsh'), local('cmd')], activePane: 1, sizes: [0.5, 0.5] }], 0, 14);
    expect(store.terminals()).toEqual(migrated);
    store.setTerminals({ ...migrated, listWidthRem: 15 });
    await store.flush();
    const written = JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8')) as { terminals: unknown };
    expect(written.terminals).toEqual({ ...migrated, listWidthRem: 15 });
  });
});

describe('saved terminals', () => {
  const remote = (id: string): PersistedPane => ({ kind: 'remote', id });

  it('round-trips local and remote panes, the groups, the active group and the list width through the file', async () => {
    const store = new WindowLayoutStore(dir, log);
    expect(store.terminals()).toEqual({ version: 2, listWidthRem: TERMINAL_LIST_DEFAULT_REM, groups: [], active: null, editor: [] });
    const terminals = layoutOf([
      { panes: [{ ...local('pwsh', 'c:\\work\\alpha'), name: 'server', customIcon: 'rocket', color: 'green' }, remote('term-123456789012345')], activePane: 1, sizes: [0.7, 0.3] },
      alone(local('wsl:Ubuntu-24.04', null)),
    ], 0, 15, [remote('term-223456789012345'), { ...local('bash', null), color: 'red' }]);
    store.setTerminals(terminals);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).terminals()).toEqual(terminals);
    expect(lines).toEqual([]);
  });

  it('reads the editor\'s terminals, none when the list is missing, and ignores keys it does not know', () => {
    const parsed = parsePersistedTerminals({ ...layoutOf([alone(remote('term-1'))], 0), editor: [remote('term-2'), local('cmd')], future: true }, log);
    expect(parsed).toEqual(layoutOf([alone(remote('term-1'))], 0, 12, [remote('term-2'), local('cmd')]));
    expect(parsePersistedTerminals({ version: 2, listWidthRem: 12, groups: [alone(remote('term-1'))], active: 0 }, log).editor).toEqual([]);
    expect(lines).toEqual([]);
  });

  it('reads a local editor terminal\'s tab key, and drops a malformed or repeated one with a log line, keeping the terminal', () => {
    const key = '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a';
    const parsed = parsePersistedTerminals({ ...layoutOf([], null), editor: [{ ...local('a'), key }, { ...local('b'), key: 'not-a-uuid' }, { ...local('c'), key }] }, log);
    expect(parsed.editor).toEqual([{ ...local('a'), key }, local('b'), local('c')]);
    expect(lines).toEqual(['[layout] dropping the malformed tab key of a terminal', '[layout] dropping the malformed tab key of a terminal']);
  });

  it('reads a tab key only for an editor terminal, never for a panel group\'s', () => {
    const key = '0b5f8f9e-2a6c-4c1e-9a43-5d2f0e7c1b2a';
    const parsed = parsePersistedTerminals({ ...layoutOf([alone({ ...local('a'), key })], 0), editor: [{ ...local('b'), key }] }, log);
    expect(parsed.groups[0]!.panes).toEqual([local('a')]);
    expect(parsed.editor).toEqual([{ ...local('b'), key }]);
    expect(lines).toEqual([]);
  });

  it('drops a malformed editor list or entry, a remote terminal a group names already and one past the layout\'s bound', () => {
    expect(parsePersistedTerminals({ ...layoutOf([], null), editor: 'x' }, log).editor).toEqual([]);
    const parsed = parsePersistedTerminals({ ...layoutOf([alone(remote('term-1'))], 0), editor: [remote('term-1'), { kind: 'remote', id: '../etc' }, 7, remote('term-2'), remote('term-2'), local('cmd')] }, log);
    expect(parsed.editor).toEqual([remote('term-2'), local('cmd')]);
    const full = parsePersistedTerminals(layoutOf(Array.from({ length: 49 }, (_, index) => alone(local(`p${index}`))), 0, 12, [local('a'), local('b')]), log);
    expect(full.editor).toEqual([local('a')]);
    expect(lines).toEqual([
      '[layout] dropping malformed editor terminals',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a malformed terminal',
      '[layout] dropping editor terminals past the layout\'s bounds: 1',
    ]);
  });

  it('drops malformed panes and groups with a log line each, and keeps the rest with their active pane and group', () => {
    const parsed = parsePersistedTerminals({
      version: 2,
      listWidthRem: 12,
      groups: [
        'x',
        { panes: 'x', activePane: 0, sizes: [1] },
        { panes: [{ kind: 'remote', id: '../etc' }, { kind: 'other', id: 'term-2' }, 7], activePane: 0, sizes: [0.4, 0.3, 0.3] },
        { panes: [{ kind: 'remote', id: 'term-1', nonce: 'kept elsewhere' }, { profileId: 'pwsh', projectKey: 'p' }, local('cmd'), remote('term-3')], activePane: 2, sizes: [0.25, 0.25, 0.25, 0.25] },
        { panes: [remote('term-3'), local('bash')], activePane: 1, sizes: [0.5, 0.5] },
      ],
      active: 4,
    }, log);
    expect(parsed).toEqual(layoutOf([
      { panes: [remote('term-1'), local('cmd'), remote('term-3')], activePane: 1, sizes: [1 / 3, 1 / 3, 1 / 3] },
      { panes: [local('bash')], activePane: 0, sizes: [1] },
    ], 1));
    expect(lines).toEqual([
      '[layout] dropping a malformed terminal group',
      '[layout] dropping a malformed terminal group',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a malformed terminal',
      '[layout] dropping a terminal group with no terminal left',
      '[layout] dropping a malformed terminal',
      '[layout] sharing a terminal group\'s sizes equally: the saved ones do not fit its terminals',
      // the remote terminal a group before named already
      '[layout] dropping a malformed terminal',
      '[layout] sharing a terminal group\'s sizes equally: the saved ones do not fit its terminals',
    ]);
  });

  it('shares sizes that do not fit equally, falls back to the first pane and drops an active group that is gone', () => {
    const parsed = parsePersistedTerminals(layoutOf([{ panes: [local('a'), local('b')], activePane: 5, sizes: [0.9, 0.2] }], 3), log);
    expect(parsed).toEqual(layoutOf([{ panes: [local('a'), local('b')], activePane: 0, sizes: [0.5, 0.5] }], null));
    expect(parsePersistedTerminals({ version: 2, listWidthRem: 12, groups: 'x', active: null }, log)).toEqual(layoutOf([], null));
    expect(lines).toEqual(['[layout] sharing a terminal group\'s sizes equally: the saved ones do not fit its terminals', '[layout] dropping malformed terminal groups']);
  });

  it('keeps at most a group\'s pane cap and the layout\'s bound of terminals, with one log line for each tail it drops', () => {
    const nine = Array.from({ length: 9 }, (_, index) => local(`p${index}`));
    expect(parsePersistedTerminals(layoutOf([{ panes: nine, activePane: 0, sizes: Array.from({ length: 9 }, () => 1 / 9) }], 0), log).groups[0]!.panes).toEqual(nine.slice(0, 8));
    const many = Array.from({ length: 60 }, (_, index) => alone(local(`p${index}`)));
    const parsed = parsePersistedTerminals(layoutOf(many, 59), log);
    expect(parsed.groups).toEqual(many.slice(0, 50));
    expect(parsed.active).toBeNull();
    expect(lines).toEqual([
      '[layout] dropping a group\'s terminals past the layout\'s bounds: 1',
      '[layout] sharing a terminal group\'s sizes equally: the saved ones do not fit its terminals',
      '[layout] dropping terminal groups past the layout\'s bounds: 10',
    ]);
  });

  // a hand-edited or corrupt file: the entries past the bound are never parsed, so they cannot flood the log
  it('reads none of the entries past the bound, malformed ones included', () => {
    const tail = Array.from({ length: 5000 }, () => 'x');
    const groups = [{ panes: [local('a'), ...tail], activePane: 0, sizes: [1] }, ...Array.from({ length: 49 }, () => alone(local('b'))), ...tail];
    const parsed = parsePersistedTerminals({ version: 2, listWidthRem: 12, groups, active: 0, editor: tail }, log);
    expect(parsed.groups).toHaveLength(50);
    expect(parsed.editor).toEqual([]);
    expect(lines.filter((line) => line === '[layout] dropping a malformed terminal')).toHaveLength(MAX_TERMINAL_GROUP_PANES - 1);
    expect(lines.filter((line) => line.includes('past the layout\'s bounds'))).toEqual([
      `[layout] dropping a group's terminals past the layout's bounds: ${5001 - MAX_TERMINAL_GROUP_PANES}`,
      '[layout] dropping terminal groups past the layout\'s bounds: 5000',
      '[layout] dropping editor terminals past the layout\'s bounds: 5000',
    ]);
  });

  it('hands a dropped active pane over to the pane at its index, else the last, as a removal does', () => {
    const groupOf = (panes: unknown[], activePane: number): PersistedTerminalGroup => parsePersistedTerminals({ version: 2, listWidthRem: 12, groups: [{ panes, activePane, sizes: [] }], active: 0 }, log).groups[0]!;
    expect(groupOf([local('a'), 'x', local('b'), local('c')], 1).activePane).toBe(1);
    expect(groupOf([local('a'), local('b'), 'x'], 2).activePane).toBe(1);
    const past = Array.from({ length: MAX_TERMINAL_GROUP_PANES + 1 }, (_, index) => local(`p${index}`));
    expect(groupOf(past, MAX_TERMINAL_GROUP_PANES).activePane).toBe(MAX_TERMINAL_GROUP_PANES - 1);
  });

  it('drops a local pane that names a remote root, whose terminals the layout names by id alone', () => {
    const parsed = parsePersistedTerminals(layoutOf([alone(local('pwsh', 'ssh+prod|/srv/app')), alone(local('bash', 'c:\\work\\alpha'))], 1, 12, [local('zsh', 'loopback|/srv/app')]), log);
    expect(parsed).toEqual(layoutOf([alone(local('bash', 'c:\\work\\alpha'))], 0));
    expect(lines.filter((line) => line === '[layout] dropping a malformed terminal')).toHaveLength(2);
  });

  it('reads a section of an unknown version as no terminals, and logs it', () => {
    expect(parsePersistedTerminals({ ...layoutOf([alone(local('pwsh'))], 0), version: 3 }, log)).toEqual(DEFAULT_PERSISTED_TERMINALS);
    expect(lines).toEqual(['[layout] ignoring the terminal layout: unknown version']);
  });

  it('reads a layout written before terminals with none, and drops them when layouts are not restored', async () => {
    writeFile({ version: 2, sidebar: V2_SIDEBAR });
    const store = new WindowLayoutStore(dir, log);
    expect(store.terminals()).toEqual(DEFAULT_PERSISTED_TERMINALS);
    store.setTerminals(layoutOf([alone(local('cmd'))], 0, 10));
    store.reset();
    expect(store.terminals().groups).toHaveLength(1);
    store.clear();
    expect(store.terminals()).toEqual(DEFAULT_PERSISTED_TERMINALS);
    await store.flush();
  });
});

// The sidebar as a build before the tools dock reads window-layout.json (its parseWindowLayout and parseSidebarLayout): only
// versions 1 and 2, and the stacked sections, of which Projects, Files and Chats are required; fields it does not know are
// ignored. Strict here: a malformed field it would fall back from fails.
function olderBuildSidebar(text: string): { readonly sections: Record<string, unknown>; readonly sectionOrder: readonly string[] } | undefined {
  const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
  const inRange = (value: unknown, min: number, max: number): boolean => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
  const section = (raw: unknown): boolean => isRecord(raw) && typeof raw['collapsed'] === 'boolean' && inRange(raw['size'], MIN_SECTION_SIZE, MAX_SHELL_COORDINATE);
  const file: unknown = JSON.parse(text);
  if (!isRecord(file) || file['version'] !== 2 || !isRecord(file['sidebar'])) return undefined;
  const sidebar = file['sidebar'];
  const sections = sidebar['sections'];
  if (typeof sidebar['sidebarVisible'] !== 'boolean' || !inRange(sidebar['sidebarWidth'], MIN_SIDEBAR_WIDTH, MAX_SHELL_COORDINATE) || !parseGridLayout(sidebar['grid']) || !isRecord(sections)) return undefined;
  if (!section(sections['projects']) || !section(sections['files']) || !isRecord(sections['chats']) || typeof sections['chats']['collapsed'] !== 'boolean') return undefined;
  if (!['search', 'scm', 'repos', 'graph'].every((id) => sections[id] === undefined || section(sections[id]))) return undefined;
  const sectionOrder = sidebar['sectionOrder'] === undefined ? SIDEBAR_SECTIONS : parseSectionOrder(sidebar['sectionOrder']);
  return sectionOrder ? { sections, sectionOrder } : undefined;
}

describe('a version 2 file', () => {
  it('becomes the dock: Files open with Source control and the Graph split below it, written back as version 2 with the same sections', async () => {
    writeFile({ version: 2, sidebar: V2_SIDEBAR });
    const store = new WindowLayoutStore(dir, log);
    const { sectionOrder: _order, sections: _sections, ...rest } = V2_SIDEBAR;
    expect(store.sidebar()).toEqual({ sidebarVisible: true, sidebarWidth: 264, dock: V2_DOCK, grid: DEFAULT_GRID_LAYOUT, scm: V2_SIDEBAR.scm, chatGrouping: 'worktree' });
    expect(lines).toEqual([]);
    store.setWindow({ bounds: { x: 10, y: 20, width: 1300, height: 900 }, maximized: false, fullScreen: false });
    await store.flush();
    const written = JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8')) as { version: number; sidebar: unknown };
    expect(written.version).toBe(2);
    expect(written.sidebar).toEqual({ ...rest, dock: V2_DOCK, chatView: { grouping: 'worktree', folded: {} }, files: {}, sections: V2_SIDEBAR.sections, sectionOrder: V2_SIDEBAR.sectionOrder });
  });

  const DOCKS: Array<[string, ShellDockLayout, Record<string, unknown>]> = [
    ['an open tool after its split', { ...DEFAULT_DOCK_LAYOUT, order: ['scm', 'files', 'graph', 'ports', 'repos', 'search'], open: 'files', splits: [{ tool: 'scm', size: 150 }], hidden: ['graph'], height: 500 },
      { scm: { collapsed: false, size: 150 }, files: { collapsed: false, size: 350 }, graph: { collapsed: true, size: 190 }, repos: { collapsed: true, size: 220 }, search: { collapsed: true, size: 260 } }],
    ['a folded dock with a split', { ...DEFAULT_DOCK_LAYOUT, open: 'search', folded: true, splits: [{ tool: 'scm', size: 150 }], height: 400 },
      { files: { collapsed: true, size: 230 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 }, repos: { collapsed: true, size: 220 }, search: { collapsed: true, size: 250 } }],
    ['Ports open', { ...DEFAULT_DOCK_LAYOUT, open: 'ports', splits: [{ tool: 'graph', size: 100 }], height: 300 },
      { files: { collapsed: true, size: 230 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: false, size: 100 }, repos: { collapsed: true, size: 220 }, search: { collapsed: true, size: 260 } }],
  ];

  it.each(DOCKS)('is what a build before the dock reads whole, with %s as its stacked sections', async (_name, dock, tools) => {
    const store = new WindowLayoutStore(dir, log);
    store.setWindow({ bounds: { x: 10, y: 20, width: 1300, height: 900 }, maximized: false, fullScreen: false });
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, dock });
    store.setTerminals({ ...DEFAULT_PERSISTED_TERMINALS, listWidthRem: 14 });
    await store.flush();
    const text = fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8');
    const older = olderBuildSidebar(text);
    expect(older?.sections).toEqual({ projects: { collapsed: false, size: 180 }, chats: { collapsed: false }, ...tools });
    expect(older?.sectionOrder).toEqual(['projects', 'chats', ...dock.order.filter((tool) => tool !== 'ports')]);
    expect(JSON.parse(text)).toMatchObject({ window: { x: 10 }, terminals: { version: 2, listWidthRem: 14 } });
    // this build prefers the dock beside them
    expect(new WindowLayoutStore(dir, log).sidebar().dock).toEqual(dock);
  });

  it('reads the sections again once a build before the dock rewrote the file without it', async () => {
    const dock: ShellDockLayout = { ...DEFAULT_DOCK_LAYOUT, order: ['search', 'files', 'scm', 'graph', 'repos', 'ports'], open: 'search', splits: [{ tool: 'graph', size: 120 }], height: 420 };
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, dock });
    await store.flush();
    const { sidebar: { dock: _dock, chatView: _chatView, ...older }, ...file } = JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8')) as { sidebar: Record<string, unknown> };
    writeFile({ ...file, sidebar: older });
    expect(new WindowLayoutStore(dir, log).sidebar().dock).toEqual(dock);
    expect(lines).toEqual([]);
  });

  const collapsedTools = { files: { collapsed: true, size: 230 }, search: { collapsed: true, size: 260 }, repos: { collapsed: true, size: 220 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } };
  it.each<[string, Record<string, unknown>, unknown, Partial<ShellDockLayout>]>([
    ['the user\'s order, Projects and Chats anywhere, one tool expanded', { ...collapsedTools, search: { collapsed: false, size: 250 } }, ['search', 'chats', 'repos', 'projects', 'scm', 'graph', 'files'], { order: ['search', 'repos', 'scm', 'graph', 'files', 'ports'], open: 'search', splits: [], height: 250 }],
    ['no tool expanded', collapsedTools, V2_SIDEBAR.sectionOrder, { open: 'files', folded: true, splits: [], height: 230 }],
    ['sizes past a pane\'s bounds', { ...collapsedTools, files: { collapsed: false, size: 230 }, scm: { collapsed: false, size: 50_000 }, repos: { collapsed: false, size: 61 } }, V2_SIDEBAR.sectionOrder, { splits: [{ tool: 'scm', size: 384 }, { tool: 'repos', size: 64 }], height: 230 + 384 + 64 }],
    ['an order 3.9.0 saved without the Graph, and no Graph section', { files: V2_SIDEBAR.sections.files, search: V2_SIDEBAR.sections.search, repos: V2_SIDEBAR.sections.repos, scm: V2_SIDEBAR.sections.scm }, ['search', 'scm', 'chats', 'projects', 'repos', 'files'], { order: ['search', 'scm', 'graph', 'repos', 'files', 'ports'], open: 'scm', splits: [{ tool: 'graph', size: 190 }, { tool: 'files', size: 230 }], height: 720 }],
    ['a file written before the Search and Repositories sections', { files: V2_SIDEBAR.sections.files, scm: V2_SIDEBAR.sections.scm, graph: V2_SIDEBAR.sections.graph }, undefined, {}],
  ])('migrates %s', (_name, tools, sectionOrder, expected) => {
    const sections = { projects: V2_SIDEBAR.sections.projects, chats: V2_SIDEBAR.sections.chats, ...tools };
    writeFile({ version: 2, sidebar: { ...V2_SIDEBAR, sections, sectionOrder } });
    const read = new WindowLayoutStore(dir, log).sidebar();
    expect(read.dock).toEqual({ ...V2_DOCK, ...expected });
    expect(read).not.toHaveProperty('sections');
    expect(lines).toEqual([]);
  });

  it('falls back to the default order for a malformed one, and to version 2\'s Files section for a missing or malformed one, alone', () => {
    const sidebar = { ...V2_SIDEBAR, sidebarWidth: 333 };
    writeFile({ version: 2, sidebar: { ...sidebar, sectionOrder: ['files', 'files'] } });
    expect(new WindowLayoutStore(dir, log).sidebar().dock).toEqual(V2_DOCK);
    expect(lines).toEqual(['[layout] dropping the malformed section order']);
    lines = [];
    const { files: _files, ...sections } = V2_SIDEBAR.sections;
    writeFile({ version: 2, sidebar: { ...sidebar, sections } });
    expect(new WindowLayoutStore(dir, log).sidebar()).toMatchObject({ sidebarWidth: 333, dock: V2_DOCK });
    expect(lines).toEqual([]);
    writeFile({ version: 2, sidebar: { ...sidebar, sections: { ...sections, files: { collapsed: 'no', size: 230 } } } });
    expect(new WindowLayoutStore(dir, log).sidebar()).toMatchObject({ sidebarWidth: 333, dock: V2_DOCK });
    expect(lines).toEqual(['[layout] dropping the malformed Files section size']);
  });
});

describe('WindowLayoutStore', () => {
  it('round-trips the window placement and the sidebar layout', async () => {
    const store = new WindowLayoutStore(dir, log);
    expect(store.window()).toBeUndefined();
    expect(store.sidebar()).toEqual(DEFAULT_SHELL_LAYOUT);
    store.setWindow({ bounds: { x: 10, y: 20, width: 1300, height: 900 }, maximized: true, fullScreen: false });
    const sidebar = { ...DEFAULT_SHELL_LAYOUT, sidebarVisible: false, sidebarWidth: 300 };
    store.setSidebar(sidebar);
    await store.flush();

    expect(JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8'))).toEqual({
      version: 2,
      window: { x: 10, y: 20, width: 1300, height: 900, maximized: true, fullScreen: false },
      sidebar: {
        ...FILE_SIDEBAR,
        sidebarVisible: false,
        sidebarWidth: 300,
        sections: { ...V2_SIDEBAR.sections, files: { collapsed: false, size: 320 }, scm: { collapsed: true, size: 300 }, graph: { collapsed: true, size: 190 } },
        sectionOrder: V2_SIDEBAR.sectionOrder,
      },
      editor: EMPTY_EDITOR,
      terminals: DEFAULT_PERSISTED_TERMINALS,
      scmSelected: {},
      paneLayouts: {},
    });
    const next = new WindowLayoutStore(dir, log);
    expect(next.window()).toEqual({ bounds: { x: 10, y: 20, width: 1300, height: 900 }, maximized: true, fullScreen: false });
    expect(next.sidebar()).toEqual(sidebar);
  });

  it('keeps the selected repository root of each project and drops a malformed one', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected('p', path.resolve('/repo'));
    await store.flush();
    expect(new WindowLayoutStore(dir, log).scmSelected('p')).toBe(path.resolve('/repo'));
    writeFile({ version: 2, scmSelected: { p: 'relative/path', q: path.resolve('/q') } });
    const read = new WindowLayoutStore(dir, log);
    expect(read.scmSelected('p')).toBeUndefined();
    expect(read.scmSelected('q')).toBe(path.resolve('/q'));
  });

  // Search and Repositories are keyed by project only, so a worktree's root key never holds them.
  it('forgets a deleted worktree\'s selected repository, Files state and the Graph choices in its folder, and keeps the project\'s', async () => {
    const store = new WindowLayoutStore(dir, log);
    const worktree = 'p\u0000abcd1234';
    const view = parseSearchViewState({ pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' })!;
    // a project in a subfolder of its repository works in the worktree's `app` subfolder, below the worktree's own Graph root
    const wt = path.resolve(dir, 'worktrees', 'abcd1234');
    store.setScmSelected('p', path.resolve('/repo'));
    store.setScmSelected(worktree, path.resolve('/wt'));
    save(
      store,
      { kind: 'search', key: 'p', revision: 0, state: view },
      { kind: 'repositories', key: 'p', revision: 0, rows: ['a'] },
      { kind: 'files', key: 'p', revision: 0, state: { expanded: ['a'], scrollRows: 1 } },
      { kind: 'files', key: worktree, revision: 0, state: { expanded: ['b'], scrollRows: 2 } },
      { kind: 'graph', key: path.resolve(dir, 'p'), revision: 0, choice: 'all' },
      { kind: 'graph', key: wt, revision: 0, choice: 'all' },
      { kind: 'graph', key: path.join(wt, 'app'), revision: 0, choice: 'auto' },
    );
    store.forgetRoot(worktree, { fsPath: wt, os: process.platform });
    await store.flush();
    const read = new WindowLayoutStore(dir, log);
    expect(read.scmSelected(worktree)).toBeUndefined();
    expect(read.scmSelected('p')).toBe(path.resolve('/repo'));
    expect(read.views()).toEqual({
      files: { p: { expanded: ['a'], scrollRows: 1 } },
      search: { p: view },
      repositories: { p: ['a'] },
      folded: {},
      graph: { [path.resolve(dir, 'p')]: 'all' },
    });
    // a late save under what it dropped, made before the delete, cannot bring it back
    expect([store.revision('files', worktree), store.revision('graph', wt), store.revision('files', 'p')]).toEqual([1, 1, 0]);
    expect(store.saveViewState({ kind: 'files', key: worktree, revision: 0, state: { expanded: ['b'], scrollRows: 2 } })).toBe(false);
  });

  // With the predicates main gives it: the projects the sidebar keeps, and the folders that hold a staying Graph choice.
  it('a removed project takes its Search state, expanded rows, folds, Files states (its worktrees\' included) and the Graph choices of repositories in it', async () => {
    const store = new WindowLayoutStore(dir, log);
    const view = parseSearchViewState({ pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' })!;
    const state = { expanded: ['a'], scrollRows: 1 };
    const gone = path.resolve(dir, 'gone');
    const stays = path.resolve(dir, 'stays');
    const nested = path.join(gone, 'nested');
    const staysWorktree = path.resolve(dir, 'worktrees', 'stays-1');
    const keys = ['gone', 'stays', 'nested'];
    for (const key of keys) {
      save(store, { kind: 'search', key, revision: 0, state: view }, { kind: 'repositories', key, revision: 0, rows: ['r'] }, { kind: 'folded', key, revision: 0, groups: ['project'] });
      save(store, { kind: 'files', key, revision: 0, state }, { kind: 'files', key: `${key}\u0000abcd1234`, revision: 0, state });
    }
    for (const root of [gone, path.join(gone, 'lib'), `${stays}-other`, stays, path.join(stays, 'lib'), nested, staysWorktree, path.dirname(stays)]) save(store, { kind: 'graph', key: root, revision: 0, choice: 'all' });
    // what main keeps: the listed projects' folders (one inside the removed one's) and a staying project's live worktree
    const folders = [stays, nested, staysWorktree].map((fsPath) => ({ fsPath, os: process.platform }));
    store.forgetProjectsExcept((key) => key !== 'gone', (root) => graphRootStays(root, { folders, registriesKnown: true }));
    await store.flush();
    const views = new WindowLayoutStore(dir, log).views();
    expect(Object.keys(views.search)).toEqual(['stays', 'nested']);
    expect(Object.keys(views.repositories)).toEqual(['stays', 'nested']);
    expect(Object.keys(views.folded)).toEqual(['stays', 'nested']);
    expect(Object.keys(views.files)).toEqual(['stays', 'stays\u0000abcd1234', 'nested', 'nested\u0000abcd1234']);
    // a parent repository of a staying folder stays with it, the removed folder's own included when a staying project is inside
    // it; a folder whose name only starts with a staying one's is not inside it
    expect(Object.keys(views.graph)).toEqual([gone, stays, path.join(stays, 'lib'), nested, staysWorktree, path.dirname(stays)]);
    expect([store.revision('search', 'gone'), store.revision('files', 'gone\u0000abcd1234'), store.revision('graph', path.join(gone, 'lib')), store.revision('search', 'stays')]).toEqual([1, 1, 1, 0]);
    // nothing to forget writes nothing
    const before = store.views();
    store.forgetProjectsExcept(() => true, () => true);
    expect(store.views()).toBe(before);
  });

  it('keeps every Graph choice while a staying project\'s worktrees cannot be told, and takes the removed project\'s once they can', () => {
    const store = new WindowLayoutStore(dir, log);
    const worktree = path.resolve(dir, 'worktrees', 'stays-1');
    const gone = path.resolve(dir, 'gone');
    save(store, { kind: 'graph', key: worktree, revision: 0, choice: 'all' }, { kind: 'graph', key: gone, revision: 0, choice: 'auto' });
    const projectFolders = [{ fsPath: path.resolve(dir, 'stays'), os: process.platform }];
    store.forgetProjectsExcept((key) => key !== 'gone', (root) => graphRootStays(root, { folders: projectFolders, registriesKnown: false }));
    expect(Object.keys(store.views().graph)).toEqual([worktree, gone]);
    store.forgetProjectsExcept((key) => key !== 'gone', (root) => graphRootStays(root, { folders: [...projectFolders, { fsPath: worktree, os: process.platform }], registriesKnown: true }));
    expect(Object.keys(store.views().graph)).toEqual([worktree]);
  });

  it('Forget Host takes that host\'s projects\' view state and pane layouts and leaves this computer\'s', () => {
    const store = new WindowLayoutStore(dir, log);
    const remote = 'ssh+box|/srv/acme';
    const state = { expanded: ['a'], scrollRows: 1 };
    for (const key of [remote, 'c:\\work']) {
      save(store, { kind: 'repositories', key, revision: 0, rows: ['r'] }, { kind: 'folded', key, revision: 0, groups: ['project'] });
      save(store, { kind: 'files', key, revision: 0, state }, { kind: 'files', key: `${key}\u0000abcd1234`, revision: 0, state });
    }
    store.setSidebar(DEFAULT_SHELL_LAYOUT, { projectKey: remote, chatId: 'c1' });
    store.forgetHost('ssh+box');
    expect(Object.keys(store.views().repositories)).toEqual(['c:\\work']);
    expect(Object.keys(store.views().folded)).toEqual(['c:\\work']);
    expect(Object.keys(store.views().files)).toEqual(['c:\\work', 'c:\\work\u0000abcd1234']);
    expect(store.paneLayoutFor({ projectKey: remote, chatId: 'c1' })).toBeUndefined();
    expect(store.revision('folded', remote)).toBe(1);
  });

  it('refuses a save below the key\'s revision, and takes one at or above it', () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'repositories', key: 'p', revision: 0, rows: ['a'] }, { kind: 'repositories', key: 'q', revision: 0, rows: ['q'] });
    store.forgetProjectsExcept((key) => key !== 'p', () => true);
    expect(store.revision('repositories', 'p')).toBe(1);
    expect(store.saveViewState({ kind: 'repositories', key: 'p', revision: 0, rows: ['a', 'b'] })).toBe(false);
    expect(Object.hasOwn(store.views().repositories, 'p')).toBe(false);
    // a shell save never moves a revision
    save(store, { kind: 'repositories', key: 'p', revision: 1, rows: ['c'] }, { kind: 'repositories', key: 'p', revision: 2, rows: ['d'] });
    expect(store.revision('repositories', 'p')).toBe(1);
    expect(store.revision('repositories', 'q')).toBe(0);
    expect(store.views().repositories).toEqual({ q: ['q'], p: ['d'] });
  });

  it('publishes the shown keys\' state and revisions, and every Graph root of the shown folders with a choice or a revision', () => {
    const store = new WindowLayoutStore(dir, log);
    const repo = path.resolve(dir, 'p', 'repo');
    const other = path.resolve(dir, 'q');
    save(store, { kind: 'files', key: 'p\u0000abcd1234', revision: 0, state: { expanded: ['a'], scrollRows: 0 } }, { kind: 'graph', key: repo, revision: 0, choice: 'all' }, { kind: 'graph', key: other, revision: 0, choice: 'auto' });
    save(store, { kind: 'graph', key: path.resolve(dir, 'p', 'old'), revision: 0, choice: 'all' });
    store.forgetRoot('x', { fsPath: path.resolve(dir, 'p', 'old'), os: process.platform });
    const inP = (root: string): boolean => root.startsWith(path.resolve(dir, 'p'));
    expect(store.viewStateFor({ filesKey: 'p\u0000abcd1234', projectKey: 'p', graphRoot: inP })).toEqual({
      files: { key: 'p\u0000abcd1234', revision: 0, state: { expanded: ['a'], scrollRows: 0 } },
      search: { key: 'p', revision: 0, state: null },
      repositories: { key: 'p', revision: 0, rows: null },
      folded: { key: 'p', revision: 0, groups: null },
      graph: [{ key: repo, revision: 0, choice: 'all' }, { key: path.resolve(dir, 'p', 'old'), revision: 1, choice: null }],
    });
    expect(store.viewStateFor({ graphRoot: () => false })).toEqual({ files: null, search: null, repositories: null, folded: null, graph: [] });
  });

  it('reset keeps and clear drops every Files state, Search state, expanded row and Graph choice', async () => {
    const store = new WindowLayoutStore(dir, log);
    const files = { p: { expanded: ['a'], focused: 'a/b', scrollRows: 4 } };
    store.setSidebar({ ...store.sidebar(), sidebarWidth: 400 });
    save(store, { kind: 'files', key: 'p', revision: 0, state: files.p }, { kind: 'repositories', key: 'p', revision: 0, rows: ['r'] }, { kind: 'graph', key: path.resolve(dir, 'p'), revision: 0, choice: 'all' });
    store.reset();
    expect(store.sidebar().sidebarWidth).toBe(DEFAULT_SHELL_LAYOUT.sidebarWidth);
    expect(store.views().files).toEqual(files);
    expect([store.revision('files', 'p'), store.revision('repositories', 'p')]).toEqual([0, 0]);
    store.clear();
    expect([store.revision('files', 'p'), store.revision('repositories', 'p'), store.revision('graph', path.resolve(dir, 'p'))]).toEqual([1, 1, 1]);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).views()).toEqual(EMPTY_VIEW_STATES);
  });

  it('while sealed, takes no save and changes no view state', async () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'folded', key: 'p', revision: 0, groups: ['project'] });
    await store.flush();
    const file = path.join(dir, WINDOW_LAYOUT_FILE);
    const before = fs.readFileSync(file, 'utf8');
    store.seal();
    expect(store.saveViewState({ kind: 'folded', key: 'p', revision: 0, groups: [] })).toBe(false);
    store.forgetRoot('p');
    store.forgetProjectsExcept(() => false, () => false);
    store.forgetHost('local');
    store.relocateProject({ key: 'p', fsPath: path.resolve(dir, 'p') }, { key: 'q', fsPath: path.resolve(dir, 'q') }, { os: process.platform });
    store.clearSearchHistory();
    store.reset();
    store.clear();
    await store.flush();
    expect(store.views().folded).toEqual({ p: ['project'] });
    expect(store.revision('folded', 'p')).toBe(0);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('reads the view state a file written before main owned it holds, and writes it back in the fields that build reads', async () => {
    const view = parseSearchViewState({ pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' })!;
    const repo = path.resolve(dir, 'p');
    const older = {
      ...V2_SIDEBAR,
      dock: V2_DOCK,
      search: { p: view },
      repositories: { p: ['r'] },
      graph: { [repo]: ['refs/heads/main'] },
      chatView: { grouping: 'date', folded: { p: ['project'] } },
      files: { p: { expanded: ['src'], scrollRows: 2 }, 'p\u0000abcd1234': { expanded: [], scrollRows: 0 } },
    };
    writeFile({ version: 2, sidebar: older });
    const store = new WindowLayoutStore(dir, log);
    expect(store.sidebar().chatGrouping).toBe('date');
    expect(store.views()).toEqual({ files: older.files, search: older.search, repositories: older.repositories, folded: older.chatView.folded, graph: older.graph });
    expect(lines).toEqual([]);
    save(store, { kind: 'folded', key: 'q', revision: 0, groups: ['abcd1234'] });
    await store.flush();
    // a build before this one reads the sidebar's view state fields as they were, and nothing new beside them
    const { sidebar } = JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8')) as { sidebar: Record<string, unknown> };
    expect(sidebar).toEqual({ ...older, chatView: { grouping: 'date', folded: { p: ['project'], q: ['abcd1234'] } } });
    expect(sidebar).not.toHaveProperty('chatGrouping');
  });

  it('keeps the newest selections past the bound, as a new selection evicts the oldest, and forgets them when layouts are not restored', async () => {
    const roots = Array.from({ length: 101 }, (_, index) => [`k${index}`, path.resolve(`/r${index}`)] as const);
    writeFile({ version: 2, scmSelected: { bad: 'relative', ...Object.fromEntries(roots) } });
    const read = new WindowLayoutStore(dir, log);
    expect(read.scmSelected('k0')).toBeUndefined();
    expect(read.scmSelected('k1')).toBe(path.resolve('/r1'));
    expect(read.scmSelected('k100')).toBe(path.resolve('/r100'));
    expect(lines).toEqual(['[layout] dropping a malformed source control selection', '[layout] dropping the 1 oldest source control selections']);

    read.setScmSelected('k1', path.resolve('/again'));
    read.setScmSelected('new', path.resolve('/new'));
    expect(read.scmSelected('k2')).toBeUndefined();
    expect(read.scmSelected('k1')).toBe(path.resolve('/again'));
    expect(read.scmSelected('new')).toBe(path.resolve('/new'));

    read.clear();
    await read.flush();
    expect(new WindowLayoutStore(dir, log).scmSelected('new')).toBeUndefined();
  });

  it('falls back field by field for a malformed Source Control or Search part of the file, keeping the rest of the sidebar', () => {
    const search = { pattern: 'needle', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' };
    const sidebar = { ...V2_SIDEBAR, sidebarWidth: 333, search: { p: search }, scm: { viewMode: 'grid', sortKey: 'path' } };
    writeFile({ version: 2, sidebar: { ...sidebar, sections: { ...sidebar.sections, scm: { collapsed: 'no', size: 1 } } } });
    const store = new WindowLayoutStore(dir, log);
    const read = store.sidebar();
    expect(read.sidebarWidth).toBe(333);
    expect(store.views().search['p']?.pattern).toBe('needle');
    expect(read.scm).toEqual(DEFAULT_SHELL_LAYOUT.scm);
    expect(read.dock).toEqual(V2_DOCK);
    expect(lines).toEqual(['[layout] dropping the malformed Source Control section size', '[layout] dropping the malformed Source Control view options']);
    expect(parseSidebarLayout(sidebar)).toBeUndefined();
  });

  it('drops malformed window bounds and a malformed sidebar with a log line, keeping the defaults', () => {
    writeFile({ version: 1, window: { x: 0, y: 0, width: 100, height: 900, maximized: false, fullScreen: false }, sidebar: { sidebarVisible: true } });
    const store = new WindowLayoutStore(dir, log);
    expect(store.window()).toBeUndefined();
    expect(store.sidebar()).toEqual(DEFAULT_SHELL_LAYOUT);
    expect(lines).toEqual(['[layout] dropping malformed window bounds', '[layout] dropping a malformed sidebar layout']);
  });

  // Raw JSON text: JSON.stringify writes NaN and Infinity as null, and 1e999 parses to Infinity.
  it.each([
    '"x": null, "y": 0',
    '"x": 1e999, "y": 0',
    '"x": 1e9, "y": 0',
    '"x": 0, "y": "0"',
  ])('rejects a window position %s', (position) => {
    fs.writeFileSync(path.join(dir, WINDOW_LAYOUT_FILE), `{"version": 1, "window": {${position}, "width": 1200, "height": 800, "maximized": false, "fullScreen": false}}`);
    expect(new WindowLayoutStore(dir, log).window()).toBeUndefined();
    expect(lines).toEqual(['[layout] dropping malformed window bounds']);
  });

  it('ignores an unknown schema and unreadable JSON', () => {
    writeFile({ version: 4, window: {} });
    expect(new WindowLayoutStore(dir, log).window()).toBeUndefined();
    fs.writeFileSync(path.join(dir, WINDOW_LAYOUT_FILE), '{not json');
    expect(new WindowLayoutStore(dir, log).sidebar()).toEqual(DEFAULT_SHELL_LAYOUT);
    expect(lines[0]).toBe(`[layout] ignoring ${WINDOW_LAYOUT_FILE}: unknown schema`);
    expect(lines[1]).toMatch(/^\[layout\] ignoring unreadable /);
  });
});

describe('WindowLayoutStore.relocateProject', () => {
  it('re-keys the moved project\'s tabs, recent files, terminal panes and source control state, keeping a merge target\'s own', async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const store = new WindowLayoutStore(dir, log);
    store.setEditor({ tabs: [{ kind: 'code', file: { projectKey: from.key, relativePath: 'src/a.ts' } }, { kind: 'code', file: { projectKey: 'c:\\other', relativePath: 'b.ts' } }], active: 0, recent: [{ projectKey: from.key, relativePath: 'src/a.ts' }] });
    const pane: PersistedPane = { kind: 'local', profileId: 'pwsh', projectKey: from.key, name: null, customIcon: null, color: null };
    store.setTerminals({ ...DEFAULT_PERSISTED_TERMINALS, groups: [{ panes: [pane], activePane: 0, sizes: [1] }], active: 0 });
    store.setScmSelected(from.key, 'C:\\work\\acme\\lib');
    store.setScmSelected(to.key, 'D:\\acme');
    store.relocateProject(from, to, { os: 'win32' });
    store.relocateProject(from, to, { os: 'win32' });
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect(reread.editor().tabs).toEqual([{ kind: 'code', file: { projectKey: to.key, relativePath: 'src/a.ts' } }, { kind: 'code', file: { projectKey: 'c:\\other', relativePath: 'b.ts' } }]);
    expect(reread.editor().recent).toEqual([{ projectKey: to.key, relativePath: 'src/a.ts' }]);
    expect(reread.terminals().groups[0]!.panes).toEqual([{ ...pane, projectKey: to.key }]);
    expect([reread.scmSelected(from.key), reread.scmSelected(to.key)]).toEqual([undefined, 'D:\\acme']);
  });

  it('re-keys the saved arrangement with the tabs it names, so a relocation while no editor runs keeps every place', async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const file: PersistedTab = { kind: 'code', file: { projectKey: from.key, relativePath: 'src/a.ts' } };
    const diff: PersistedTab = { kind: 'diff', repo: { projectKey: from.key, root: 'lib' }, diff: { op: 'change', path: 'src/a.ts', group: 'workingTree' } };
    const gallery: PersistedTab = { kind: 'artifactGallery', projectKey: from.key };
    const other: PersistedTab = { kind: 'code', file: { projectKey: 'c:\\other', relativePath: 'b.ts' } };
    const store = new WindowLayoutStore(dir, log);
    store.setEditor({ tabs: [file, diff, gallery, other], active: 0, recent: [], order: ['terminal:t1', savedTabKey(diff), savedTabKey(other), savedTabKey(gallery), 'page:chat-1:p1', savedTabKey(file)] });
    store.relocateProject(from, to, { os: 'win32' });
    store.relocateProject(from, to, { os: 'win32' });
    await store.flush();
    const moved: PersistedTab[] = [
      { kind: 'code', file: { projectKey: to.key, relativePath: 'src/a.ts' } },
      { kind: 'diff', repo: { projectKey: to.key, root: 'lib' }, diff: { op: 'change', path: 'src/a.ts', group: 'workingTree' } },
      { kind: 'artifactGallery', projectKey: to.key },
      other,
    ];
    const reread = new WindowLayoutStore(dir, log).editor();
    expect(reread.tabs).toEqual(moved);
    expect(reread.order).toEqual(['terminal:t1', savedTabKey(moved[1]!), savedTabKey(other), savedTabKey(moved[2]!), 'page:chat-1:p1', savedTabKey(moved[0]!)]);
  });

  it('keeps the merge target\'s place for a tab it already holds', () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const before: PersistedTab = { kind: 'code', file: { projectKey: from.key, relativePath: 'a.ts' } };
    const after: PersistedTab = { kind: 'code', file: { projectKey: to.key, relativePath: 'a.ts' } };
    const store = new WindowLayoutStore(dir, log);
    store.setEditor({ tabs: [after, before], active: 0, recent: [], order: [savedTabKey(before), 'terminal:t1', savedTabKey(after)] });
    store.relocateProject(from, to, { os: 'win32' });
    expect(store.editor().order).toEqual(['terminal:t1', savedTabKey(after)]);
  });

  it("keeps a gallery tab by its project, re-keys it with the project, and drops a malformed one", async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const gallery = { kind: 'artifactGallery', projectKey: from.key } as const;
    expect(parsePersistedTab(gallery)).toEqual(gallery);
    for (const malformed of [{ kind: 'artifactGallery' }, { kind: 'artifactGallery', projectKey: '' }, { kind: 'artifactGallery', projectKey: 7 }, { ...gallery, backupId: '0f8fad5b-d9cb-469f-a165-70867728950e' }]) {
      expect(parsePersistedTab(malformed)).toBeUndefined();
    }
    const store = new WindowLayoutStore(dir, log);
    store.setEditor({ tabs: [gallery, { kind: 'artifactGallery', projectKey: 'c:\\other' }], active: 0, recent: [] });
    store.relocateProject(from, to, { os: 'win32' });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).editor().tabs).toEqual([{ kind: 'artifactGallery', projectKey: to.key }, { kind: 'artifactGallery', projectKey: 'c:\\other' }]);
  });

  it('relocateProject rekeys project and worktree root keys, keeping a merge target\'s own', async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const state = (scrollRows: number) => ({ expanded: ['src'], scrollRows });
    const store = new WindowLayoutStore(dir, log);
    const files: Record<string, ReturnType<typeof state>> = {
      [from.key]: state(1),
      [`${from.key}\u0000abcd1234`]: state(2),
      [`${from.key}\u0000wxyz9876`]: state(3),
      [`${to.key}\u0000wxyz9876`]: state(4),
      'c:\\work\\acme-other': state(5),
      'c:\\work\\acme-other\u0000abcd1234': state(6),
    };
    for (const [key, value] of Object.entries(files)) save(store, { kind: 'files', key, revision: 0, state: value });
    store.relocateProject(from, to, { os: 'win32' });
    store.relocateProject(from, to, { os: 'win32' });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).views().files).toEqual({
      [to.key]: state(1),
      [`${to.key}\u0000abcd1234`]: state(2),
      [`${to.key}\u0000wxyz9876`]: state(4),
      'c:\\work\\acme-other': state(5),
      'c:\\work\\acme-other\u0000abcd1234': state(6),
    });
    // a worktree's own move names its root keys
    store.relocateProject({ key: `${to.key}\u0000abcd1234`, fsPath: 'D:\\wt' }, { key: `e:\\acme\u0000abcd1234`, fsPath: 'E:\\wt' }, { os: 'win32' });
    expect(Object.keys(store.views().files)).toContain('e:\\acme\u0000abcd1234');
  });

  it('renames all five kinds of view state, its worktrees\' and its repositories\' included, each key keeping its revision', () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const worktree = (key: string): string => `${key}\u0000abcd1234`;
    const view = parseSearchViewState({ pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' })!;
    const store = new WindowLayoutStore(dir, log);
    save(
      store,
      { kind: 'search', key: from.key, revision: 0, state: { ...view, history: { ...view.history, query: ['x'] } } },
      { kind: 'repositories', key: from.key, revision: 0, rows: ['r'] },
      { kind: 'folded', key: from.key, revision: 0, groups: ['project'] },
      { kind: 'files', key: from.key, revision: 0, state: { expanded: ['a'], scrollRows: 0 } },
      { kind: 'files', key: worktree(from.key), revision: 0, state: { expanded: ['b'], scrollRows: 0 } },
      { kind: 'graph', key: 'C:\\work\\acme\\lib', revision: 0, choice: 'all' },
    );
    store.clearSearchHistory();
    // main changed the worktree's Files place before (here, as a delete would), and the target held a fold of its own
    store.forgetRoot(worktree(from.key));
    save(store, { kind: 'files', key: worktree(from.key), revision: 1, state: { expanded: ['c'], scrollRows: 0 } });
    store.relocateProject(from, to, { os: 'win32' });
    expect(store.views()).toEqual({
      files: { [to.key]: { expanded: ['a'], scrollRows: 0 }, [worktree(to.key)]: { expanded: ['c'], scrollRows: 0 } },
      search: { [to.key]: view },
      repositories: { [to.key]: ['r'] },
      folded: { [to.key]: ['project'] },
      graph: { 'D:\\acme\\lib': 'all' },
    });
    expect([store.revision('search', to.key), store.revision('files', worktree(to.key)), store.revision('folded', to.key)]).toEqual([1, 1, 0]);
    // a save the shell based on the old key's revision lands; one based on main's older content does not
    expect(store.saveViewState({ kind: 'files', key: worktree(to.key), revision: 0, state: { expanded: [], scrollRows: 0 } })).toBe(false);
    save(store, { kind: 'files', key: worktree(to.key), revision: 1, state: { expanded: ['d'], scrollRows: 0 } });
  });

  it('never lowers a revision the target key had already', () => {
    const store = new WindowLayoutStore(dir, log);
    save(store, { kind: 'repositories', key: 'b', revision: 0, rows: ['b'] });
    store.forgetProjectsExcept((key) => key !== 'b', () => true);
    save(store, { kind: 'repositories', key: 'a', revision: 0, rows: ['a'] });
    store.relocateProject({ key: 'a', fsPath: path.resolve(dir, 'a') }, { key: 'b', fsPath: path.resolve(dir, 'b') }, { os: process.platform });
    expect(store.revision('repositories', 'b')).toBe(1);
    expect(store.views().repositories).toEqual({ b: ['a'] });
  });

  it('maps a selected sub-repository and the Graph\'s choices of every repository under the old folder, however the root is spelled', async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected(from.key, 'c:\\WORK\\acme\\lib\\');
    const graph = { 'C:\\work\\acme': 'all', 'c:\\work\\ACME\\lib': ['refs/heads/main'], 'C:\\work\\acme-other': 'auto' } as const;
    // keys of another platform's flavor are kept as the file holds them
    for (const [key, choice] of Object.entries(graph)) expect(store.saveViewState({ kind: 'graph', key, revision: 0, choice })).toBe(true);
    store.relocateProject(from, to, { os: 'win32' });
    expect(store.scmSelected(to.key)).toBe('D:\\acme\\lib');
    expect(store.views().graph).toEqual({ 'D:\\acme': 'all', 'D:\\acme\\lib': ['refs/heads/main'], 'C:\\work\\acme-other': 'auto' });
  });

  it('maps a remote project\'s repository roots by its host\'s POSIX path rules', async () => {
    const from = { key: 'ssh+box|/srv/acme', fsPath: '/srv/acme' };
    const to = { key: 'ssh+box|/srv/moved', fsPath: '/srv/moved' };
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected(from.key, '/srv/acme/lib');
    for (const [key, choice] of Object.entries({ '/srv/acme': 'all', '/srv/acme/lib': 'auto', '/srv/ACME': 'auto' } as const)) save(store, { kind: 'graph', key, revision: 0, choice });
    store.relocateProject(from, to, { os: 'linux' });
    expect(store.scmSelected(to.key)).toBe('/srv/moved/lib');
    expect(store.views().graph).toEqual({ '/srv/moved': 'all', '/srv/moved/lib': 'auto', '/srv/ACME': 'auto' });
  });

  it('keeps remote hosts\' repository roots in either path flavor across a reread, whatever this computer\'s', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected('ssh+win|c:\\work\\acme', 'C:\\work\\acme\\lib');
    store.setScmSelected('ssh+box|/srv/acme', '/srv/acme/lib');
    const graph = { 'C:\\work\\acme': 'all', '/srv/acme': 'auto' } as const;
    for (const [key, choice] of Object.entries(graph)) save(store, { kind: 'graph', key, revision: 0, choice });
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect([reread.scmSelected('ssh+win|c:\\work\\acme'), reread.scmSelected('ssh+box|/srv/acme')]).toEqual(['C:\\work\\acme\\lib', '/srv/acme/lib']);
    expect(reread.views().graph).toEqual(graph);
    expect(lines).toEqual([]);
  });

});

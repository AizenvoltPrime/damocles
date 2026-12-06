import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  boundsToPersist,
  clampToWorkAreas,
  DEFAULT_SHELL_LAYOUT,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  defaultWindowBounds,
  EMPTY_EDITOR,
  MIN_WINDOW_HEIGHT,
  MIN_WINDOW_WIDTH,
  parseGridLayout,
  parseGridSizes,
  parsePersistedEditor,
  parsePersistedTab,
  parsePersistedTerminals,
  parseSearchEditorConfig,
  parseSearchHistory,
  parseSearchViewState,
  parseShellLayout,
  parseSidebarLayout,
  WINDOW_LAYOUT_FILE,
  WindowLayoutStore,
} from '../window-layout-store';
import { DEFAULT_GRID_LAYOUT, MAX_GRAPH_CHOICE_REFS, MAX_GRAPH_CHOICES, MAX_REPOSITORY_ROW_ID_LENGTH, MAX_REPOSITORY_VIEW_CHARS, moveGridPane, toggleGridMaximize, toggleGridPane, type GraphRefChoice } from '../../preload/shell-channels';
import { MAX_SCM_HISTORY_REFS } from '../../preload/scm-channels';
import { MAX_TERMINAL_GROUP_PANES, TERMINAL_LIST_DEFAULT_REM, TERMINAL_LIST_MAX_REM, TERMINAL_LIST_MIN_REM } from '../../preload/terminal-channels';
import { DEFAULT_PERSISTED_TERMINALS, type PersistedPane, type PersistedTerminalGroup, type PersistedTerminals } from '../terminal/terminal-service';
import { flushAcrossHeldRename } from '../../../__mocks__/held-rename';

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
  it('accepts a complete layout within the minimums', () => {
    expect(parseShellLayout(DEFAULT_SHELL_LAYOUT)).toEqual(DEFAULT_SHELL_LAYOUT);
  });

  it('drops the Chats size an earlier version wrote', () => {
    const older = { ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, chats: { collapsed: true, size: 400 } } };
    expect(parseShellLayout(older)).toEqual({ ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, chats: { collapsed: true } } });
  });

  it.each([
    ['a narrow sidebar', { ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 219 }],
    ['a small section', { ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, projects: { collapsed: false, size: 59 } } }],
    ['a Chats section without its flag', { ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, chats: {} } }],
    ['a missing section', { ...DEFAULT_SHELL_LAYOUT, sections: { projects: DEFAULT_SHELL_LAYOUT.sections.projects } }],
    ['a string flag', { ...DEFAULT_SHELL_LAYOUT, sidebarVisible: 'yes' }],
    ['an infinite width', { ...DEFAULT_SHELL_LAYOUT, sidebarWidth: Number.POSITIVE_INFINITY }],
    ['an array', []],
  ])('rejects %s', (_name, raw) => {
    expect(parseShellLayout(raw)).toBeUndefined();
  });
});

// Each shell part reports only its own fields, so neither report can carry a stale copy of the other's.
describe('shell reports', () => {
  it('reads the sidebar\'s fields alone from a report', () => {
    const { sidebarWidth, sections, sectionOrder, search, scm, repositories, graph } = DEFAULT_SHELL_LAYOUT;
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sidebarVisible: false })).toEqual({ sidebarWidth, sections, sectionOrder, search, scm, repositories, graph });
    expect(parseSidebarLayout({ sidebarWidth: 100, sections, search })).toBeUndefined();
  });

  it('keeps the section order the user chose across a relaunch, and refuses one that does not name every section once', async () => {
    const moved = ['scm', 'graph', 'projects', 'files', 'chats', 'search', 'repos'] as const;
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: moved })?.sectionOrder).toEqual(moved);
    for (const malformed of [['scm', 'scm', 'files', 'chats', 'search', 'repos', 'graph'], ['scm', 'projects', 'files', 'chats', 'search'], [...moved, 'terminal'], ['scm', 'projects', 'files', 'chats', 'search', 'other'], ['graph', 'projects', 'files', 'chats', 'search', 'repos'], 'scm']) {
      expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: malformed })).toBeUndefined();
      expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: malformed }, log)?.sectionOrder).toEqual(DEFAULT_SHELL_LAYOUT.sectionOrder);
    }
    expect(lines).toContain('[layout] dropping the malformed section order');
    // a layout written before sections could move keeps the default order
    const { sectionOrder: _order, ...older } = DEFAULT_SHELL_LAYOUT;
    expect(parseSidebarLayout(older)?.sectionOrder).toEqual(['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search']);

    lines = [];
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: moved });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).sidebar().sectionOrder).toEqual(moved);
    // Restore default layout puts the sections back
    store.reset();
    await store.flush();
    expect(new WindowLayoutStore(dir, log).sidebar().sectionOrder).toEqual(DEFAULT_SHELL_LAYOUT.sectionOrder);
    expect(lines).toEqual([]);
  });

  it('puts the Graph right after Source control in an order 3.9.0 saved, keeping the rest of the arrangement, with no log line', async () => {
    const saved = ['search', 'scm', 'chats', 'projects', 'repos', 'files'];
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: saved }, log)?.sectionOrder).toEqual(['search', 'scm', 'graph', 'chats', 'projects', 'repos', 'files']);
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sectionOrder: ['projects', 'chats', 'files', 'repos', 'search', 'scm'] }, log)?.sectionOrder).toEqual(['projects', 'chats', 'files', 'repos', 'search', 'scm', 'graph']);
    // a 3.9.0 file: six ids and no Graph size, read through the store
    const { graph: _size, ...sections } = DEFAULT_SHELL_LAYOUT.sections;
    const { graph: _choices, ...older } = DEFAULT_SHELL_LAYOUT;
    writeFile({ version: 2, sidebar: { ...older, sections, sectionOrder: saved } });
    const read = new WindowLayoutStore(dir, log).sidebar();
    expect(read.sectionOrder).toEqual(['search', 'scm', 'graph', 'chats', 'projects', 'repos', 'files']);
    expect(read.sections.graph).toEqual({ collapsed: false, size: 190 });
    expect(read.graph).toEqual({});
    expect(lines).toEqual([]);
  });

  it('starts the Graph open at 190 px right after Source control, and keeps a missing Graph size at its default', () => {
    expect(DEFAULT_SHELL_LAYOUT.sectionOrder).toEqual(['projects', 'chats', 'files', 'scm', 'graph', 'repos', 'search']);
    expect(DEFAULT_SHELL_LAYOUT.sections.graph).toEqual({ collapsed: false, size: 190 });
    const { graph: _graph, ...sections } = DEFAULT_SHELL_LAYOUT.sections;
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sections })?.sections.graph).toEqual({ collapsed: false, size: 190 });
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sections: { ...sections, graph: { collapsed: true, size: 10 } } })).toBeUndefined();
  });

  it('keeps the Graph\'s ref choice per repository root, bounded, refusing a malformed shell report whole and dropping a malformed file entry alone', async () => {
    const root = path.resolve(dir, 'repo');
    const choices: Record<string, GraphRefChoice> = { [root]: ['refs/heads/main', 'refs/remotes/origin/main'], [path.resolve(dir, 'b')]: 'all', [path.resolve(dir, 'c')]: 'auto' };
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, graph: choices })?.graph).toEqual(choices);
    for (const bad of [
      { relative: 'auto' },
      { [root]: 'some' },
      { [root]: [] },
      { [root]: ['main'] },
      { [root]: ['refs/heads/a..b'] },
      { [root]: ['refs/heads/main', 'refs/heads/main'] },
      { [root]: Array.from({ length: MAX_GRAPH_CHOICE_REFS + 1 }, (_, i) => `refs/heads/b${i}`) },
      [],
    ]) {
      expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, graph: bad })).toBeUndefined();
    }
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, graph: { ...choices, relative: 'auto' } }, log)?.graph).toEqual(choices);
    expect(lines).toContain('[layout] dropping a malformed Graph ref choice');
    // past MAX_GRAPH_CHOICES the shell's report is refused, and the file keeps the newest
    const many = Object.fromEntries(Array.from({ length: MAX_GRAPH_CHOICES + 1 }, (_, i) => [path.resolve(dir, `r${i}`), 'all']));
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, graph: many })).toBeUndefined();
    expect(Object.keys(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, graph: many }, log)?.graph ?? {})).toEqual(Object.keys(many).slice(1));
    expect(MAX_GRAPH_CHOICE_REFS).toBe(MAX_SCM_HISTORY_REFS);
    // Restore default layout keeps the choices, as it keeps the Search states
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, graph: choices });
    store.reset();
    expect(store.sidebar().graph).toEqual(choices);
    await store.flush();
  });

  it('keeps each project\'s expanded Repositories rows, bounded, and drops a malformed entry alone', () => {
    const rows = ['["group","","branches"]', '["folder","","branches","feat"]'];
    const layout = parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories: { p1: rows, p2: 'x', p3: [1], '': rows, p4: Array.from({ length: 501 }, (_, i) => String(i)), p5: ['x'.repeat(2049)], p6: [''] } }, log);
    expect(layout?.repositories).toEqual({ p1: rows });
    // a report from the shell with a malformed field is refused whole; a file falls back to no expanded rows
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories: [] })).toBeUndefined();
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories: [] }, log)?.repositories).toEqual({});
    expect(lines).toContain('[layout] dropping the malformed Repositories expanded rows');
    // a layout written before the section existed opens it collapsed
    const { repos: _repos, ...older } = DEFAULT_SHELL_LAYOUT.sections;
    expect(parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, sections: older })?.sections.repos).toEqual({ collapsed: true, size: 220 });
  });

  it('takes the shell\'s expanded rows only whole within their bounds, and trims a file to the newest projects', () => {
    const projects = (count: number, rows: readonly string[] = ['["group","","tags"]']) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`p${index}`, rows]));
    const report = (repositories: unknown) => parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories });
    expect(report(projects(100))?.repositories).toEqual(projects(100));
    // the shell bounds every report it sends, so one past a bound is refused whole, as a malformed field is
    expect(report(projects(101))).toBeUndefined();
    expect(report({ p1: ['["group","","tags"]', 'x'.repeat(MAX_REPOSITORY_ROW_ID_LENGTH + 1)] })).toBeUndefined();
    // 500 ids of 2048 characters keep a project's bounds, never the character budget
    const long = Array.from({ length: 500 }, (_, index) => `${index}`.padEnd(MAX_REPOSITORY_ROW_ID_LENGTH, 'x'));
    expect(report({ p1: long })).toBeUndefined();

    // the file keeps the newest 100 projects and the newest ids that fit, and logs what it drops
    const read = parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories: projects(101) }, log)?.repositories;
    expect(Object.keys(read ?? {})).toEqual(Object.keys(projects(101)).slice(1));
    const trimmed = parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, repositories: { old: ['["group","","tags"]'], p1: long } }, log)?.repositories;
    expect(Object.keys(trimmed ?? {})).toEqual(['p1']);
    expect(trimmed?.['p1']).toEqual(long.slice(-Math.floor((MAX_REPOSITORY_VIEW_CHARS - 2) / MAX_REPOSITORY_ROW_ID_LENGTH)));
    expect(lines.filter((line) => line === '[layout] dropping the oldest Repositories expanded rows past the layout\'s bounds')).toHaveLength(2);
  });

  it('keeps a project keyed "__proto__" as an entry of the Search states and expanded rows, never as their prototype', () => {
    const view = { pattern: 'a', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' };
    // JSON.parse defines "__proto__" as an own key, as reading the file does
    const search: unknown = JSON.parse(`{"__proto__":${JSON.stringify(view)}}`);
    const repositories: unknown = JSON.parse('{"__proto__":["a"],"p1":[]}');
    const layout = parseSidebarLayout({ ...DEFAULT_SHELL_LAYOUT, search, repositories });
    expect(Object.getPrototypeOf(layout?.repositories)).toBe(Object.prototype);
    expect(Object.keys(layout?.repositories ?? {})).toEqual(['__proto__', 'p1']);
    expect(Object.getPrototypeOf(layout?.search)).toBe(Object.prototype);
    expect(Object.keys(layout?.search ?? {})).toEqual(['__proto__']);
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

  it('reads a version 1 file with the Files section and the grid at their defaults', () => {
    const v1Sidebar = { sidebarVisible: false, sidebarWidth: 300, sections: { projects: { collapsed: true, size: 120 }, chats: { collapsed: false } } };
    writeFile({ version: 1, sidebar: v1Sidebar });
    expect(new WindowLayoutStore(dir, log).sidebar()).toEqual({
      ...v1Sidebar,
      sections: { ...v1Sidebar.sections, files: DEFAULT_SHELL_LAYOUT.sections.files, search: DEFAULT_SHELL_LAYOUT.sections.search, repos: DEFAULT_SHELL_LAYOUT.sections.repos, scm: DEFAULT_SHELL_LAYOUT.sections.scm, graph: DEFAULT_SHELL_LAYOUT.sections.graph },
      sectionOrder: DEFAULT_SHELL_LAYOUT.sectionOrder,
      grid: DEFAULT_GRID_LAYOUT,
      search: {},
      scm: DEFAULT_SHELL_LAYOUT.scm,
      repositories: {},
      graph: {},
    });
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

describe('Search view state', () => {
  const OLD_VIEW = { pattern: 'fo+', isRegex: true, matchCase: true, wholeWord: false, useExcludeSettingsAndIgnoreFiles: false, replaceOpen: true, include: 'src/**', exclude: '*.md' };
  const HISTORY = { query: ['a', 'fo+'], replace: ['b'], include: ['src/**'], exclude: [] };
  const VIEW = { ...OLD_VIEW, onlyOpenEditors: true, preserveCase: true, detailsOpen: true, viewMode: 'tree' as const, history: HISTORY, replaceText: 'b$1' };

  it('restores each project\'s query, toggles, replace row and globs after a relaunch', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, search: { collapsed: false, size: 300 } }, search: { p1: VIEW, p2: { ...VIEW, pattern: 'other' } } });
    await store.flush();
    const sidebar = new WindowLayoutStore(dir, log).sidebar();
    expect(sidebar.search).toEqual({ p1: VIEW, p2: { ...VIEW, pattern: 'other' } });
    expect(sidebar.sections.search).toEqual({ collapsed: false, size: 300 });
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
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, search: { p1: VIEW, p2: { ...VIEW, pattern: 'other' } } });
    store.clearSearchHistory();
    const empty = { query: [], replace: [], include: [], exclude: [] };
    expect(store.sidebar().search).toEqual({ p1: { ...VIEW, history: empty }, p2: { ...VIEW, pattern: 'other', history: empty } });
    await store.flush();
    expect(new WindowLayoutStore(dir, log).sidebar().search['p1']?.history).toEqual(empty);
  });

  it('reads a layout written before Search with the section collapsed and no saved queries', () => {
    const { search: _search, ...older } = DEFAULT_SHELL_LAYOUT;
    const { search: _section, ...sections } = older.sections;
    expect(parseShellLayout({ ...older, sections })).toEqual(DEFAULT_SHELL_LAYOUT);
    expect(DEFAULT_SHELL_LAYOUT.sections.search.collapsed).toBe(true);
  });

  it('drops a malformed or oversized project entry and keeps the rest', () => {
    const parsed = parseShellLayout({
      ...DEFAULT_SHELL_LAYOUT,
      search: { good: VIEW, long: { ...VIEW, pattern: 'x'.repeat(2001) }, globs: { ...VIEW, include: 'y'.repeat(4001) }, flag: { ...VIEW, isRegex: 'yes' }, missing: { pattern: 'a' } },
    });
    expect(parsed?.search).toEqual({ good: VIEW });
    expect(parseShellLayout({ ...DEFAULT_SHELL_LAYOUT, search: [] })).toBeUndefined();
    expect(parseShellLayout({ ...DEFAULT_SHELL_LAYOUT, sections: { ...DEFAULT_SHELL_LAYOUT.sections, search: { collapsed: 'no', size: 100 } } })).toBeUndefined();
  });

  it('keeps the saved queries through Restore default layout and drops them when layouts are not restored', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, search: { p1: VIEW } });
    store.reset();
    expect(store.sidebar()).toEqual({ ...DEFAULT_SHELL_LAYOUT, search: { p1: VIEW } });
    store.clear();
    expect(store.sidebar()).toEqual(DEFAULT_SHELL_LAYOUT);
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
    writeFile({ version: 2, sidebar: DEFAULT_SHELL_LAYOUT, terminals: { terminals: [savedTerminal('pwsh'), savedTerminal('cmd')], active: 1, listWidthRem: 14, groups: [{ panes: 2, activePane: 1, sizes: [0.5, 0.5] }] } });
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
    writeFile({ version: 2, sidebar: DEFAULT_SHELL_LAYOUT });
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

describe('WindowLayoutStore', () => {
  it('round-trips the window placement and the sidebar layout', async () => {
    const store = new WindowLayoutStore(dir, log);
    expect(store.window()).toBeUndefined();
    expect(store.sidebar()).toEqual(DEFAULT_SHELL_LAYOUT);
    store.setWindow({ bounds: { x: 10, y: 20, width: 1300, height: 900 }, maximized: true, fullScreen: false });
    const sidebar = { ...DEFAULT_SHELL_LAYOUT, sidebarVisible: false, sidebarWidth: 300, sections: { ...DEFAULT_SHELL_LAYOUT.sections, projects: { collapsed: true, size: 120 } } };
    store.setSidebar(sidebar);
    await store.flush();

    expect(JSON.parse(fs.readFileSync(path.join(dir, WINDOW_LAYOUT_FILE), 'utf8'))).toEqual({
      version: 2,
      window: { x: 10, y: 20, width: 1300, height: 900, maximized: true, fullScreen: false },
      sidebar,
      editor: EMPTY_EDITOR,
      terminals: DEFAULT_PERSISTED_TERMINALS,
      scmSelected: {},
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

  it('forgets a deleted worktree\'s selected repository, Search state and expanded rows, and keeps the project\'s', async () => {
    const store = new WindowLayoutStore(dir, log);
    const worktree = 'p\u0000abcd1234';
    const view = parseSearchViewState({ pattern: 'x', isRegex: false, matchCase: false, wholeWord: false, useExcludeSettingsAndIgnoreFiles: true, replaceOpen: false, include: '', exclude: '' })!;
    store.setScmSelected('p', path.resolve('/repo'));
    store.setScmSelected(worktree, path.resolve('/wt'));
    store.setSidebar({ ...store.sidebar(), search: { p: view, [worktree]: view }, repositories: { p: ['a'], [worktree]: ['b'] } });
    store.forgetRoot(worktree);
    await store.flush();
    const read = new WindowLayoutStore(dir, log);
    expect(read.scmSelected(worktree)).toBeUndefined();
    expect(read.scmSelected('p')).toBe(path.resolve('/repo'));
    expect(Object.keys(read.sidebar().search)).toEqual(['p']);
    expect(read.sidebar().repositories).toEqual({ p: ['a'] });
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
    const sidebar = { ...DEFAULT_SHELL_LAYOUT, sidebarWidth: 333, search: { p: search }, scm: { viewMode: 'grid', sortKey: 'path' } };
    writeFile({ version: 2, sidebar: { ...sidebar, sections: { ...sidebar.sections, scm: { collapsed: 'no', size: 1 } } } });
    const read = new WindowLayoutStore(dir, log).sidebar();
    expect(read.sidebarWidth).toBe(333);
    expect(read.search['p']?.pattern).toBe('needle');
    expect(read.scm).toEqual(DEFAULT_SHELL_LAYOUT.scm);
    expect(read.sections.scm).toEqual(DEFAULT_SHELL_LAYOUT.sections.scm);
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
    writeFile({ version: 3, window: {} });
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
    store.relocateProject(from, to, path.win32);
    store.relocateProject(from, to, path.win32);
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect(reread.editor().tabs).toEqual([{ kind: 'code', file: { projectKey: to.key, relativePath: 'src/a.ts' } }, { kind: 'code', file: { projectKey: 'c:\\other', relativePath: 'b.ts' } }]);
    expect(reread.editor().recent).toEqual([{ projectKey: to.key, relativePath: 'src/a.ts' }]);
    expect(reread.terminals().groups[0]!.panes).toEqual([{ ...pane, projectKey: to.key }]);
    expect([reread.scmSelected(from.key), reread.scmSelected(to.key)]).toEqual([undefined, 'D:\\acme']);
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
    store.relocateProject(from, to, path.win32);
    await store.flush();
    expect(new WindowLayoutStore(dir, log).editor().tabs).toEqual([{ kind: 'artifactGallery', projectKey: to.key }, { kind: 'artifactGallery', projectKey: 'c:\\other' }]);
  });

  it('maps a selected sub-repository and the Graph\'s choices of every repository under the old folder, however the root is spelled', async () => {
    const from = { key: 'c:\\work\\acme', fsPath: 'C:\\work\\acme' };
    const to = { key: 'd:\\acme', fsPath: 'D:\\acme' };
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected(from.key, 'c:\\WORK\\acme\\lib\\');
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, graph: { 'C:\\work\\acme': 'all', 'c:\\work\\ACME\\lib': ['refs/heads/main'], 'C:\\work\\acme-other': 'auto' } });
    store.relocateProject(from, to, path.win32);
    expect(store.scmSelected(to.key)).toBe('D:\\acme\\lib');
    expect(store.sidebar().graph).toEqual({ 'D:\\acme': 'all', 'D:\\acme\\lib': ['refs/heads/main'], 'C:\\work\\acme-other': 'auto' });
  });

  it('maps a remote project\'s repository roots by its host\'s POSIX path rules', async () => {
    const from = { key: 'ssh+box|/srv/acme', fsPath: '/srv/acme' };
    const to = { key: 'ssh+box|/srv/moved', fsPath: '/srv/moved' };
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected(from.key, '/srv/acme/lib');
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, graph: { '/srv/acme': 'all', '/srv/acme/lib': 'auto', '/srv/ACME': 'auto' } });
    store.relocateProject(from, to, path.posix);
    expect(store.scmSelected(to.key)).toBe('/srv/moved/lib');
    expect(store.sidebar().graph).toEqual({ '/srv/moved': 'all', '/srv/moved/lib': 'auto', '/srv/ACME': 'auto' });
  });

  it('keeps remote hosts\' repository roots in either path flavor across a reread, whatever this computer\'s', async () => {
    const store = new WindowLayoutStore(dir, log);
    store.setScmSelected('ssh+win|c:\\work\\acme', 'C:\\work\\acme\\lib');
    store.setScmSelected('ssh+box|/srv/acme', '/srv/acme/lib');
    const graph = { 'C:\\work\\acme': 'all', '/srv/acme': 'auto' } as const;
    store.setSidebar({ ...DEFAULT_SHELL_LAYOUT, graph });
    await store.flush();
    const reread = new WindowLayoutStore(dir, log);
    expect([reread.scmSelected('ssh+win|c:\\work\\acme'), reread.scmSelected('ssh+box|/srv/acme')]).toEqual(['C:\\work\\acme\\lib', '/srv/acme/lib']);
    expect(reread.sidebar().graph).toEqual(graph);
    expect(parseSidebarLayout(reread.sidebar())?.graph).toEqual(graph);
    expect(lines).toEqual([]);
  });
});

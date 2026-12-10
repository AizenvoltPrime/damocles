import { describe, expect, it } from 'vitest';
import { DEFAULT_CHAT_VIEW, DEFAULT_DOCK_LAYOUT, DEFAULT_GRID_LAYOUT, GRID_PANES, GRID_SLOTS, MAX_PANE_SIZE, MAX_SHELL_COORDINATE, MIN_PANE_SIZE, MIN_SECTION_SIZE, SIDEBAR_SECTIONS, TOOL_IDS, type ShellDockLayout, type ShellLayout } from '../../../desktop/preload/shell-channels';
import { arrangementOf, minimumScale, withArrangement } from '../../../desktop/main/themes/arrangement';
import { ARRANGEMENT_PANES, ARRANGEMENT_SECTIONS, ARRANGEMENT_TOOLS } from '../schema';
import { ARRANGEMENT_SLOTS, arrangementApplies, copiedLayoutOptIn, MAX_ARRANGEMENT_COORDINATE, MAX_ARRANGEMENT_PANE, MIN_ARRANGEMENT_PANE, MIN_ARRANGEMENT_SECTION, parseArrangement, parseGridLayout, parseGridSizes, parseSectionOrder } from '../arrangement';

// The shape of window-layout.json's default layout (DEFAULT_SHELL_LAYOUT in src/desktop/main/window-layout-store.ts).
const DEFAULT_SHELL_LAYOUT: ShellLayout = {
  sidebarVisible: true,
  sidebarWidth: 264,
  dock: DEFAULT_DOCK_LAYOUT,
  grid: DEFAULT_GRID_LAYOUT,
  search: {},
  scm: { viewMode: 'list', sortKey: 'path' },
  repositories: {},
  graph: {},
  chatView: DEFAULT_CHAT_VIEW,
};

describe('window arrangement', () => {
  it('names the same panes, slots, sections and bounds as the shell, in the same order', () => {
    expect(ARRANGEMENT_PANES).toEqual(GRID_PANES);
    expect(ARRANGEMENT_SLOTS).toEqual(GRID_SLOTS);
    expect(ARRANGEMENT_SECTIONS).toEqual(SIDEBAR_SECTIONS);
    expect(ARRANGEMENT_TOOLS).toEqual(TOOL_IDS);
    expect(MAX_ARRANGEMENT_COORDINATE).toBe(MAX_SHELL_COORDINATE);
    expect(MIN_ARRANGEMENT_SECTION).toBe(MIN_SECTION_SIZE);
    expect([MIN_ARRANGEMENT_PANE, MAX_ARRANGEMENT_PANE]).toEqual([MIN_PANE_SIZE, MAX_PANE_SIZE]);
  });

  it('reads a theme\'s tools dock by every rule of the layout file\'s', () => {
    const dock: ShellDockLayout = { order: ['search', 'files', 'ports', 'scm', 'graph', 'repos'], open: 'ports', folded: true, splits: [{ tool: 'files', size: 120 }], hidden: ['graph'], height: 600.5 };
    expect(parseArrangement({ dock })).toEqual({ dock });
    // a structured clone keeps an array's holes
    const sparse = (...tools: string[]): unknown[] => Object.assign(new Array<unknown>(tools.length + 1), tools);
    for (const broken of [
      { ...dock, hidden: ['ports'] },
      { ...dock, order: ['search', 'files', 'ports', 'scm', 'graph'] },
      { ...dock, order: sparse('search', 'files', 'ports', 'scm', 'graph') },
      { ...dock, hidden: sparse() },
      { ...dock, splits: [{ tool: 'ports', size: 120 }] },
      { ...dock, splits: [{ tool: 'files', size: MAX_PANE_SIZE + 1 }] },
      { ...dock, splits: [], hidden: ['files', 'scm', 'graph', 'repos', 'search'] },
      { ...dock, height: MIN_PANE_SIZE - 1 },
    ]) {
      expect(parseArrangement({ dock: broken }), JSON.stringify(broken)).toBeUndefined();
    }
  });

  it('reads a grid only when its slots are a permutation and its sizes are in range', () => {
    expect(parseGridLayout(DEFAULT_GRID_LAYOUT)).toEqual(DEFAULT_GRID_LAYOUT);
    expect(parseGridLayout({ ...DEFAULT_GRID_LAYOUT, slots: { main: 'chat', side: 'chat', bottom: 'terminal' } })).toBeUndefined();
    expect(parseGridLayout({ ...DEFAULT_GRID_LAYOUT, maximized: 'sidebar' })).toBeUndefined();
    expect(parseGridSizes({ sideWidth: 400, bottomHeight: MAX_ARRANGEMENT_COORDINATE + 1 })).toBeUndefined();
  });

  it('puts the Graph back after Source control in an order saved without it', () => {
    const without = SIDEBAR_SECTIONS.filter((id) => id !== 'graph');
    expect(parseSectionOrder(without)).toEqual(SIDEBAR_SECTIONS);
    expect(parseSectionOrder([...SIDEBAR_SECTIONS, 'files'])).toBeUndefined();
  });

  it('reads a theme arrangement field by field and refuses any malformed field', () => {
    const arrangement = arrangementOf(DEFAULT_SHELL_LAYOUT);
    expect(parseArrangement(arrangement)).toEqual(arrangement);
    expect(parseArrangement({})).toEqual({});
    expect(parseArrangement({ ...arrangement, sidebarWidth: -1 })).toBeUndefined();
    expect(parseArrangement({ ...arrangement, sections: { chats: { collapsed: 'yes' } } })).toBeUndefined();
    expect(parseArrangement({ ...arrangement, sections: { sidebar: { collapsed: true } } })).toBeUndefined();
    expect(parseArrangement('grid')).toBeUndefined();
  });

  it('applies an arrangement clamped to the window and the minimums, leaving no pane maximized', () => {
    const saved = { ...arrangementOf(DEFAULT_SHELL_LAYOUT), sidebarWidth: 2000, grid: { ...arrangementOf(DEFAULT_SHELL_LAYOUT).grid!, sideWidth: 5000, bottomHeight: 10 } };
    const current = { ...DEFAULT_SHELL_LAYOUT, grid: { ...DEFAULT_SHELL_LAYOUT.grid, maximized: 'editor' as const } };
    const applied = withArrangement(current, saved, { width: 1280, height: 820 });
    expect(applied.sidebarWidth).toBe(1280 - 600);
    expect(applied.grid.sideWidth).toBe(300);
    expect(applied.grid.bottomHeight).toBe(120);
    expect(applied.grid.maximized).toBeNull();
    expect(applied.search).toBe(current.search);
  });

  it.each([
    { textSize: 13, density: 0.85, column: 255, row: 102, sidebar: 220, pane: 64 },
    { textSize: 13, density: 1.15, column: 345, row: 138, sidebar: 253, pane: 74 },
    { textSize: 20, density: 1.15, column: 531, row: 212, sidebar: 389, pane: 113 },
  ])('clamps to the minimums at text size $textSize and density $density, never below the stored ones', ({ textSize, density, column, row, sidebar, pane }) => {
    expect(minimumScale(textSize, density)).toBeCloseTo((textSize / 13) * density, 9);
    // an arrangement an older Damocles saved, with no dock
    const { dock: _dock, ...saved } = arrangementOf(DEFAULT_SHELL_LAYOUT);
    const tiny = { ...saved, sidebarWidth: 1, grid: { ...saved.grid!, sideWidth: 1, bottomHeight: 1 }, sections: { ...saved.sections!, projects: { collapsed: false, size: 1 }, files: { collapsed: false, size: 1 }, scm: { collapsed: false, size: 1 } } };
    const applied = withArrangement(DEFAULT_SHELL_LAYOUT, tiny, { width: 1600, height: 1000 }, minimumScale(textSize, density));
    expect(applied.sidebarWidth).toBe(sidebar);
    expect(applied.grid.sideWidth).toBe(column);
    expect(applied.grid.bottomHeight).toBe(row);
    expect(applied.dock).toMatchObject({ open: 'files', splits: [{ tool: 'scm', size: pane }], height: 2 * pane });
  });

  it('keeps what an arrangement leaves out', () => {
    const applied = withArrangement(DEFAULT_SHELL_LAYOUT, { sectionOrder: [...SIDEBAR_SECTIONS].reverse() }, { width: 1280, height: 820 });
    expect(applied.dock).toEqual({ ...DEFAULT_DOCK_LAYOUT, order: ['search', 'repos', 'graph', 'scm', 'files', 'ports'] });
    expect(applied.grid.slots).toEqual(DEFAULT_SHELL_LAYOUT.grid.slots);
    const hidden = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, order: ['ports', 'files', 'scm', 'graph', 'repos', 'search'] as const, hidden: ['repos' as const] } };
    expect(withArrangement(hidden, { sidebarWidth: 300 }, { width: 1280, height: 820 }).dock).toBe(hidden.dock);
    expect(withArrangement(hidden, { sections: { files: { collapsed: false, size: 250 } } }, { width: 1280, height: 820 }).dock).toEqual({ ...hidden.dock, height: 250 });
  });

  it('maps a theme\'s tool sections onto the tools dock and saves them back as they were, Projects and Chats expanded', () => {
    const theme = {
      sectionOrder: ['projects', 'chats', 'scm', 'files', 'graph', 'repos', 'search'],
      sections: { projects: { collapsed: false, size: 200 }, chats: { collapsed: false }, scm: { collapsed: false, size: 250 }, files: { collapsed: true }, graph: { collapsed: false, size: 150 }, repos: { collapsed: true }, search: { collapsed: true } },
    } as const;
    const applied = withArrangement(DEFAULT_SHELL_LAYOUT, theme, { width: 1280, height: 820 });
    expect(applied.dock).toEqual({ order: ['scm', 'files', 'graph', 'repos', 'search', 'ports'], open: 'scm', folded: false, splits: [{ tool: 'graph', size: 150 }], hidden: [], height: 400 });
    const { grid, sidebarWidth } = arrangementOf(DEFAULT_SHELL_LAYOUT);
    expect(arrangementOf(applied)).toEqual({ grid, sidebarWidth, ...theme, sections: { ...theme.sections, projects: { collapsed: false } }, dock: applied.dock });
    // a theme that folds Projects or Chats changes nothing: the rail and the work column never fold
    expect(withArrangement(DEFAULT_SHELL_LAYOUT, { sections: { projects: { collapsed: true, size: 90 }, chats: { collapsed: true } } }, { width: 1280, height: 820 })).toEqual(DEFAULT_SHELL_LAYOUT);
    expect(arrangementOf(DEFAULT_SHELL_LAYOUT).sections).toMatchObject({ projects: { collapsed: false }, chats: { collapsed: false } });
  });

  it('shows a hidden tool the theme expands', () => {
    const layout = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, hidden: ['graph' as const, 'repos' as const] } };
    const applied = withArrangement(layout, { sections: { graph: { collapsed: false, size: 120 } } }, { width: 1280, height: 820 });
    expect(applied.dock).toMatchObject({ open: 'files', splits: [{ tool: 'graph', size: 120 }], hidden: ['repos'] });
  });

  const SAVED_DOCKS: Array<[string, Partial<ShellDockLayout>]> = [
    ['the default dock', {}],
    ['a dock with splits, a hidden tab and its own order', { order: ['graph', 'search', 'files', 'scm', 'repos', 'ports'], open: 'search', splits: [{ tool: 'files', size: 200 }, { tool: 'repos', size: 96 }], hidden: ['scm'], height: 520 }],
    ['a folded dock', { open: 'repos', folded: true, height: 180 }],
    ['a dock whose open tool comes after a split in the tab order', { open: 'scm', splits: [{ tool: 'files', size: 200 }], height: 600 }],
    ['a dock with Ports open', { open: 'ports', splits: [{ tool: 'graph', size: 150 }], height: 450 }],
    ['a folded dock with splits', { open: 'graph', folded: true, splits: [{ tool: 'files', size: 100 }, { tool: 'repos', size: 90 }], height: 400 }],
    ['a dock with Ports among the tools', { order: ['scm', 'ports', 'files', 'graph', 'repos', 'search'], open: 'graph', hidden: ['ports'], height: 280 }],
  ];

  it.each(SAVED_DOCKS)('saving %s as a theme and applying it gives the same window', (_name, dock) => {
    const layout = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, ...dock } };
    expect(withArrangement(layout, arrangementOf(layout), { width: 1280, height: 820 })).toEqual(layout);
  });

  // Undo, the agent's undo and the keep-changes revert put back the arrangement saved before the theme's
  it.each(SAVED_DOCKS)('putting back %s after another theme\'s arrangement gives the same dock', (_name, dock) => {
    const layout = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, ...dock } };
    const other = { ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, order: ['search', 'repos', 'graph', 'scm', 'files', 'ports'] as const, open: 'repos' as const, splits: [{ tool: 'scm' as const, size: 300 }], height: 700 } };
    const themed = withArrangement(layout, arrangementOf(other), { width: 1280, height: 820 });
    expect(themed.dock).toEqual(other.dock);
    expect(withArrangement(themed, arrangementOf(layout), { width: 1280, height: 820 }).dock).toEqual(layout.dock);
  });

  it('saves the whole dock, and the stacked sections an older Damocles reads', () => {
    const dock: ShellDockLayout = { ...DEFAULT_DOCK_LAYOUT, open: 'scm', splits: [{ tool: 'files', size: 200.4 }], height: 600.6 };
    const saved = arrangementOf({ ...DEFAULT_SHELL_LAYOUT, dock });
    expect(saved.dock).toEqual({ ...dock, splits: [{ tool: 'files', size: 200 }], height: 601 });
    expect(saved.sectionOrder).toEqual(SIDEBAR_SECTIONS);
    expect(saved.sections).toMatchObject({ files: { collapsed: false, size: 200 }, scm: { collapsed: false, size: 401 } });
  });

  // an older Damocles keeps `dock`, a key it does not know, when it saves a theme whose arrangement it captured again
  it('applies the sections and order an older Damocles saved beside a dock they no longer match', () => {
    const saved = arrangementOf({ ...DEFAULT_SHELL_LAYOUT, dock: { ...DEFAULT_DOCK_LAYOUT, open: 'scm', splits: [{ tool: 'files', size: 200 }], height: 600 } });
    const recaptured = { ...saved, sections: { ...saved.sections, files: { collapsed: true, size: 230 }, scm: { collapsed: false, size: 300 }, graph: { collapsed: false, size: 190 } } };
    expect(withArrangement(DEFAULT_SHELL_LAYOUT, recaptured, { width: 1280, height: 820 }).dock).toEqual({ ...DEFAULT_DOCK_LAYOUT, open: 'scm', splits: [{ tool: 'graph', size: 190 }], height: 490 });
    const reordered = { ...saved, sectionOrder: [...SIDEBAR_SECTIONS].reverse() };
    expect(withArrangement(DEFAULT_SHELL_LAYOUT, reordered, { width: 1280, height: 820 }).dock.order).toEqual(['search', 'repos', 'graph', 'scm', 'files', 'ports']);
    // a dock alone, with no sections or order beside it, applies
    expect(withArrangement(DEFAULT_SHELL_LAYOUT, { dock: saved.dock }, { width: 1280, height: 820 }).dock).toEqual(saved.dock);
  });

  it('clamps a saved dock\'s sizes to the window and the minimums', () => {
    const saved = { dock: { ...DEFAULT_DOCK_LAYOUT, splits: [{ tool: 'scm' as const, size: 64 }], height: 5000 } };
    expect(withArrangement(DEFAULT_SHELL_LAYOUT, saved, { width: 1600, height: 1000 }, minimumScale(20, 1.15)).dock).toEqual({ ...saved.dock, splits: [{ tool: 'scm', size: 113 }], height: 1000 });
  });

  describe('an arrangement without a dock, as an older Damocles saved it', () => {
    const room = { width: 1280, height: 820 };
    const reversed = [...SIDEBAR_SECTIONS].reverse();
    const arranged: ShellDockLayout = { order: ['scm', 'ports', 'files', 'graph', 'repos', 'search'], open: 'scm', folded: true, splits: [{ tool: 'files', size: 120 }], hidden: ['repos'], height: 500 };
    const at = (dock: ShellDockLayout): ShellLayout => ({ ...DEFAULT_SHELL_LAYOUT, dock });

    it('only reorders the tabs for an order alone, Ports staying before the tab it preceded', () => {
      expect(withArrangement(at(arranged), { sectionOrder: reversed }, room).dock).toEqual({ ...arranged, order: ['search', 'repos', 'graph', 'scm', 'ports', 'files'] });
      expect(withArrangement(at(DEFAULT_DOCK_LAYOUT), { sectionOrder: reversed }, room).dock.order).toEqual(['search', 'repos', 'graph', 'scm', 'files', 'ports']);
      expect(withArrangement(at(arranged), { sectionOrder: SIDEBAR_SECTIONS }, room).dock).toEqual({ ...arranged, order: ['ports', 'files', 'scm', 'graph', 'repos', 'search'] });
      const same = at(arranged);
      expect(withArrangement(same, { sectionOrder: ['projects', 'chats', 'scm', 'files', 'graph', 'repos', 'search'] }, room).dock).toBe(same.dock);
    });

    it('keeps the open tool and the splits of a tool section the theme leaves out', () => {
      const open = { ...arranged, folded: false };
      expect(withArrangement(at(open), { sections: { graph: { collapsed: false, size: 150 } } }, room).dock).toEqual({ ...open, splits: [{ tool: 'files', size: 120 }, { tool: 'graph', size: 150 }], height: 650 });
      expect(withArrangement(at(open), { sections: { files: { collapsed: true } } }, room).dock).toEqual({ ...open, splits: [], height: 380 });
      // a theme naming the open tool gives the first tool it expands the open pane, as its stacked sections did
      expect(withArrangement(at(open), { sections: { scm: { collapsed: true }, graph: { collapsed: false, size: 150 } } }, room).dock).toEqual({ ...open, open: 'files', splits: [{ tool: 'graph', size: 150 }], height: 270 });
    });

    it('keeps Ports open unless the theme expands a tool', () => {
      const ports = { ...DEFAULT_DOCK_LAYOUT, open: 'ports' as const, splits: [{ tool: 'graph' as const, size: 150 }], height: 450 };
      expect(withArrangement(at(ports), { sections: { search: { collapsed: true } } }, room).dock).toBe(ports);
      expect(withArrangement(at(ports), { sections: { graph: { collapsed: true } } }, room).dock).toEqual({ ...ports, splits: [], height: 300 });
      expect(withArrangement(at(ports), { sections: { scm: { collapsed: false, size: 200 } } }, room).dock).toEqual({ ...ports, open: 'scm', splits: [{ tool: 'graph', size: 150 }], height: 350 });
    });

    it('folds the dock when the theme collapses every tool it shows, on its open tool', () => {
      const folded = withArrangement(at({ ...arranged, folded: false }), { sections: { scm: { collapsed: true }, files: { collapsed: true } } }, room).dock;
      expect(folded).toEqual({ ...arranged, splits: [], height: 380 });
    });
  });

  it('applies an imported scheme\'s arrangement only when the user opted in, and a copy of one stays opted out', () => {
    const layout = { sectionOrder: [...ARRANGEMENT_SECTIONS] };
    for (const kind of ['vscode', 'base16', 'gtk', 'kde', 'qt'] as const) {
      expect(arrangementApplies({ layout, origin: { kind, installedAt: 1 } })).toBe(false);
      expect(arrangementApplies({ layout, origin: { kind, installedAt: 1, layoutOptIn: true } })).toBe(true);
      expect(copiedLayoutOptIn({ kind, installedAt: 1 })).toEqual({ layoutOptIn: false });
      expect(copiedLayoutOptIn({ kind, installedAt: 1, layoutOptIn: true })).toEqual({});
    }
  });
});

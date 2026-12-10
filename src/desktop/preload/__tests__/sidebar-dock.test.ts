import { describe, expect, it } from 'vitest';
import { DEFAULT_DOCK_LAYOUT, MAX_PANE_SIZE, MIN_PANE_SIZE, SIDEBAR_SECTIONS, TOOL_IDS, type ShellDockLayout, type SidebarSectionId, type ToolId } from '../shell-channels';
import {
  arrangementOfDock,
  clampPaneSize,
  dockFromSections,
  hideTool,
  moveTool,
  openTool,
  resetOrder,
  resizePane,
  revealTool,
  setDockHeight,
  setFolded,
  showTool,
  shownDock,
  splitBelow,
  unsplit,
  visibleTools,
  type LegacySections,
} from '../sidebar-dock';

const REMOTE: ReadonlySet<ToolId> = new Set(TOOL_IDS);
const LOCAL: ReadonlySet<ToolId> = new Set(TOOL_IDS.filter((tool) => tool !== 'ports'));

// Every legacy tool collapsed at 200, Projects and Chats expanded.
const collapsed: LegacySections = { projects: { collapsed: false, size: 180 }, chats: { collapsed: false }, files: { collapsed: true, size: 200 }, scm: { collapsed: true, size: 200 }, graph: { collapsed: true, size: 200 }, repos: { collapsed: true, size: 200 }, search: { collapsed: true, size: 200 } };
const expand = (sizes: Partial<Record<'files' | 'scm' | 'graph' | 'repos' | 'search', number>>): LegacySections => ({
  ...collapsed,
  ...Object.fromEntries(Object.entries(sizes).map(([id, size]) => [id, { collapsed: false, size }])),
});

const dock = (overrides: Partial<ShellDockLayout>): ShellDockLayout => ({ ...DEFAULT_DOCK_LAYOUT, ...overrides });

describe('clampPaneSize', () => {
  it('keeps a size within the pane bounds', () => {
    expect([0, MIN_PANE_SIZE - 1, 200, MAX_PANE_SIZE + 1, 100_000].map(clampPaneSize)).toEqual([MIN_PANE_SIZE, MIN_PANE_SIZE, 200, MAX_PANE_SIZE, MAX_PANE_SIZE]);
  });
});

describe('dockFromSections (the layout migration)', () => {
  const order = SIDEBAR_SECTIONS;
  const cases: Array<[string, LegacySections, readonly SidebarSectionId[], Partial<ShellDockLayout>]> = [
    ['no tool expanded folds on the first tool', collapsed, order, { open: 'files', folded: true, splits: [], height: 200 }],
    ['no tool expanded folds on the first tool that has a size', { files: { collapsed: true }, scm: { collapsed: true, size: 250 } }, order, { open: 'scm', folded: true, height: 250 }],
    ['one tool expanded opens it', expand({ scm: 250 }), order, { open: 'scm', folded: false, splits: [], height: 250 }],
    ['several expanded: the first opens and the rest split in order', expand({ files: 230, scm: 300, graph: 190 }), order, { open: 'files', splits: [{ tool: 'scm', size: 300 }, { tool: 'graph', size: 190 }], height: 720 }],
    ['the first expanded follows the saved order', expand({ files: 230, search: 100 }), ['search', 'projects', 'chats', 'repos', 'scm', 'graph', 'files'], { open: 'search', splits: [{ tool: 'files', size: 230 }], height: 330 }],
    ['split sizes out of range are clamped', expand({ files: 230, scm: 60, graph: 5000 }), order, { open: 'files', splits: [{ tool: 'scm', size: MIN_PANE_SIZE }, { tool: 'graph', size: MAX_PANE_SIZE }], height: 230 + MIN_PANE_SIZE + MAX_PANE_SIZE }],
    ['an open size below a pane\'s minimum is raised', expand({ repos: 60 }), order, { open: 'repos', height: MIN_PANE_SIZE }],
    ['the open size has no pane maximum', expand({ files: 600 }), order, { open: 'files', height: 600 }],
    ['an expanded tool without a size gets the defaults', { files: { collapsed: false }, graph: { collapsed: false } }, order, { open: 'files', splits: [{ tool: 'graph', size: 160 }], height: 480 }],
  ];
  it.each(cases)('%s', (_name, sections, sectionOrder, expected) => {
    expect(dockFromSections(sections, sectionOrder)).toMatchObject({ hidden: [], folded: false, ...expected });
  });

  it('keeps the tools\' saved order, appends Ports, and ignores where Projects and Chats sat', () => {
    const tools = ['search', 'repos', 'graph', 'scm', 'files'] as const;
    const placements: Array<readonly SidebarSectionId[]> = [
      ['projects', 'chats', ...tools],
      [...tools, 'chats', 'projects'],
      ['search', 'chats', 'repos', 'graph', 'projects', 'scm', 'files'],
    ];
    for (const placed of placements) {
      expect(dockFromSections(collapsed, placed).order, placed.join()).toEqual([...tools, 'ports']);
      expect(dockFromSections(expand({ graph: 200 }), placed), placed.join()).toEqual(dockFromSections(expand({ graph: 200 }), ['projects', 'chats', ...tools]));
    }
  });

  it('ignores the Projects and Chats sections', () => {
    const sections = { ...expand({ scm: 200 }), projects: { collapsed: true, size: 999 }, chats: { collapsed: true } };
    expect(dockFromSections(sections, SIDEBAR_SECTIONS)).toEqual(dockFromSections(expand({ scm: 200 }), SIDEBAR_SECTIONS));
  });

  it('gives the default sidebar order the default tab order', () => {
    expect(dockFromSections(expand({ files: 320 }), SIDEBAR_SECTIONS)).toEqual(DEFAULT_DOCK_LAYOUT);
  });
});

describe('arrangementOfDock', () => {
  it('expands the open tool with the height the splits leave and the splits with their sizes; Projects and Chats lead', () => {
    const shown = dock({ order: ['graph', 'ports', 'files', 'scm', 'repos', 'search'], open: 'files', splits: [{ tool: 'graph', size: 100 }], hidden: ['search'], height: 400 });
    expect(arrangementOfDock(shown)).toEqual({
      sectionOrder: ['projects', 'chats', 'graph', 'files', 'scm', 'repos', 'search'],
      sections: { graph: { collapsed: false, size: 100 }, files: { collapsed: false, size: 300 }, scm: { collapsed: true }, repos: { collapsed: true }, search: { collapsed: true } },
    });
  });

  it('collapses the open tool of a folded dock but keeps its height', () => {
    expect(arrangementOfDock(dock({ folded: true, height: 250 })).sections.files).toEqual({ collapsed: true, size: 250 });
  });

  it('round-trips through dockFromSections for the tools the sections name', () => {
    const docks = [
      DEFAULT_DOCK_LAYOUT,
      dock({ order: ['search', 'files', 'scm', 'graph', 'repos', 'ports'], open: 'search', splits: [{ tool: 'scm', size: 200 }, { tool: 'repos', size: 90 }], height: 500 }),
      dock({ folded: true, height: 210 }),
      dock({ open: 'graph', folded: true, height: 310 }),
    ];
    for (const shown of docks) {
      const { sections, sectionOrder } = arrangementOfDock(shown);
      expect(dockFromSections(sections, sectionOrder)).toEqual(shown);
    }
  });

  // stacked sections hold no split of a folded dock: every section shows collapsed, as the folded dock shows no pane
  it('saves a folded dock with splits as folded on its open tool, without the splits', () => {
    const { sections, sectionOrder } = arrangementOfDock(dock({ open: 'graph', folded: true, splits: [{ tool: 'files', size: 100 }, { tool: 'repos', size: 90 }], height: 400 }));
    expect(sections).toEqual({ files: { collapsed: true }, scm: { collapsed: true }, graph: { collapsed: true, size: 210 }, repos: { collapsed: true }, search: { collapsed: true } });
    expect(dockFromSections(sections, sectionOrder)).toEqual(dock({ open: 'graph', folded: true, height: 210 }));
  });
});

describe('dock operations', () => {
  it('openTool opens, unfolds and unhides a tool and takes it out of the splits; the same dock when it is open already', () => {
    const before = dock({ folded: true, hidden: ['graph'], splits: [{ tool: 'graph', size: 100 }, { tool: 'scm', size: 100 }] });
    expect(openTool(before, 'graph')).toEqual({ ...before, open: 'graph', folded: false, hidden: [], splits: [{ tool: 'scm', size: 100 }] });
    expect(openTool(DEFAULT_DOCK_LAYOUT, 'files')).toBe(DEFAULT_DOCK_LAYOUT);
    expect(showTool(dock({ hidden: ['repos'] }), 'repos')).toEqual(dock({ open: 'repos' }));
  });

  it('setFolded changes only the fold', () => {
    expect(setFolded(DEFAULT_DOCK_LAYOUT, true)).toEqual(dock({ folded: true }));
    expect(setFolded(DEFAULT_DOCK_LAYOUT, false)).toBe(DEFAULT_DOCK_LAYOUT);
  });

  it('revealTool does nothing for a tool already shown open or in a split, and opens any other', () => {
    const split = dock({ splits: [{ tool: 'search', size: 120 }] });
    expect(revealTool(split, 'search', LOCAL)).toBe(split);
    expect(revealTool(split, 'files', LOCAL)).toBe(split);
    expect(revealTool(split, 'scm', LOCAL)).toEqual({ ...split, open: 'scm' });
    // folded, nothing shows: the split tool opens
    expect(revealTool({ ...split, folded: true }, 'search', LOCAL)).toEqual({ ...split, open: 'search', splits: [] });
    // Files shows in place of Ports on a local project
    const ports = dock({ open: 'ports' });
    expect(revealTool(ports, 'files', LOCAL)).toBe(ports);
    expect(revealTool(ports, 'files', REMOTE)).toEqual(DEFAULT_DOCK_LAYOUT);
  });

  it('splitBelow appends a split taking half the open pane, unhiding it and unfolding the dock', () => {
    const one = splitBelow(dock({ folded: true, hidden: ['scm'] }), 'scm');
    expect(one).toEqual(dock({ splits: [{ tool: 'scm', size: 160 }] }));
    expect(splitBelow(one, 'graph', 90).splits).toEqual([{ tool: 'scm', size: 160 }, { tool: 'graph', size: 90 }]);
    expect(splitBelow(one, 'graph', 1000).splits.at(-1)).toEqual({ tool: 'graph', size: MAX_PANE_SIZE });
    expect(splitBelow(one, 'scm')).toBe(one);
    expect(splitBelow(one, 'files')).toBe(one);
  });

  it('splitBelow grows the height only as far as the open pane keeps its minimum', () => {
    const short = dock({ height: 200, splits: [{ tool: 'scm', size: 120 }] });
    expect(splitBelow(short, 'graph', 200)).toMatchObject({ height: 120 + 200 + MIN_PANE_SIZE });
    expect(splitBelow(dock({ height: 500 }), 'graph', 200)).toMatchObject({ height: 500 });
  });

  it('unsplit removes a split and nothing else', () => {
    const split = dock({ splits: [{ tool: 'scm', size: 100 }, { tool: 'graph', size: 100 }] });
    expect(unsplit(split, 'scm')).toEqual(dock({ splits: [{ tool: 'graph', size: 100 }] }));
    expect(unsplit(split, 'files')).toBe(split);
  });

  it('resizePane clamps a split\'s size and leaves the height; nothing for the open tool', () => {
    const split = dock({ splits: [{ tool: 'scm', size: 100 }] });
    expect(resizePane(split, 'scm', 10)).toEqual(dock({ splits: [{ tool: 'scm', size: MIN_PANE_SIZE }] }));
    expect(resizePane(split, 'scm', 9999)).toEqual(dock({ splits: [{ tool: 'scm', size: MAX_PANE_SIZE }] }));
    expect(resizePane(split, 'scm', 100)).toBe(split);
    expect(resizePane(split, 'files', 200)).toBe(split);
  });

  it('setDockHeight keeps the height at least a pane\'s minimum', () => {
    expect(setDockHeight(DEFAULT_DOCK_LAYOUT, 10)).toEqual(dock({ height: MIN_PANE_SIZE }));
    expect(setDockHeight(DEFAULT_DOCK_LAYOUT, 450.5)).toEqual(dock({ height: 450.5 }));
    expect(setDockHeight(DEFAULT_DOCK_LAYOUT, DEFAULT_DOCK_LAYOUT.height)).toBe(DEFAULT_DOCK_LAYOUT);
  });

  it('hideTool hides a tab and drops its split', () => {
    const split = dock({ splits: [{ tool: 'scm', size: 100 }] });
    expect(hideTool(split, 'scm', LOCAL)).toEqual(dock({ hidden: ['scm'] }));
    expect(hideTool(dock({ hidden: ['scm'] }), 'scm', LOCAL)).toEqual(dock({ hidden: ['scm'] }));
  });

  it('hideTool of the open tab opens the next visible tab, or the one before at the end, keeping the fold', () => {
    const open = dock({ folded: true, hidden: ['scm'], splits: [{ tool: 'graph', size: 100 }] });
    expect(hideTool(open, 'files', LOCAL)).toEqual({ ...open, open: 'graph', hidden: ['scm', 'files'], splits: [] });
    const last = dock({ open: 'search' });
    expect(hideTool(last, 'search', LOCAL)).toEqual({ ...last, open: 'repos', hidden: ['search'] });
    expect(hideTool(last, 'search', REMOTE)).toEqual({ ...last, open: 'ports', hidden: ['search'] });
  });

  it('hideTool refuses to leave no tab, or only Ports, unhidden', () => {
    const one = dock({ open: 'search', hidden: ['files', 'scm', 'graph', 'repos'] });
    expect(hideTool(one, 'search', REMOTE)).toBe(one);
    expect(hideTool(one, 'search', LOCAL)).toBe(one);
    expect(hideTool(one, 'ports', REMOTE)).toEqual({ ...one, hidden: [...one.hidden, 'ports'] });
  });

  it('moveTool moves a tab within the whole order and refuses an index outside it', () => {
    expect(moveTool(DEFAULT_DOCK_LAYOUT, 'search', 0).order).toEqual(['search', 'files', 'scm', 'graph', 'repos', 'ports']);
    expect(moveTool(DEFAULT_DOCK_LAYOUT, 'files', 5).order).toEqual(['scm', 'graph', 'repos', 'search', 'ports', 'files']);
    for (const index of [-1, 6, 1.5, 0]) expect(moveTool(DEFAULT_DOCK_LAYOUT, 'files', index)).toBe(DEFAULT_DOCK_LAYOUT);
  });

  it('resetOrder puts the tabs back in their default order', () => {
    expect(resetOrder(moveTool(DEFAULT_DOCK_LAYOUT, 'search', 0))).toEqual(DEFAULT_DOCK_LAYOUT);
    expect(resetOrder(DEFAULT_DOCK_LAYOUT)).toBe(DEFAULT_DOCK_LAYOUT);
  });
});

describe('what the dock shows', () => {
  it('visibleTools leaves out the hidden and the unavailable tools', () => {
    expect(visibleTools(dock({ hidden: ['graph'] }), REMOTE)).toEqual(['files', 'scm', 'repos', 'search', 'ports']);
    expect(visibleTools(dock({ hidden: ['graph'] }), LOCAL)).toEqual(['files', 'scm', 'repos', 'search']);
  });

  it('shows the first visible tab in place of Ports on a local project, and drops a Ports split', () => {
    const ports = dock({ order: ['scm', 'ports', 'files', 'graph', 'repos', 'search'], open: 'ports', hidden: ['scm'], splits: [{ tool: 'graph', size: 100 }] });
    expect(shownDock(ports, REMOTE)).toEqual({ open: 'ports', splits: [{ tool: 'graph', size: 100 }], folded: false });
    expect(shownDock(ports, LOCAL)).toEqual({ open: 'files', splits: [{ tool: 'graph', size: 100 }], folded: false });
    // the stored dock is left as it is
    expect(ports.open).toBe('ports');
    const split = dock({ splits: [{ tool: 'ports', size: 100 }], folded: true });
    expect(shownDock(split, LOCAL)).toEqual({ open: 'files', splits: [], folded: true });
  });

  it('the fallback open tab leaves the splits', () => {
    expect(shownDock(dock({ open: 'ports', splits: [{ tool: 'files', size: 100 }, { tool: 'scm', size: 90 }] }), LOCAL).splits).toEqual([{ tool: 'scm', size: 90 }]);
  });
});

import {
  DEFAULT_DOCK_LAYOUT,
  DEFAULT_GRID_LAYOUT,
  isSidebarWidth,
  MAX_ID_LENGTH,
  TOOL_IDS,
  type GridPane,
  type ShellDockSplit,
  type ShellGridLayout,
  type ShellLayout,
  type ShellLayoutScope,
} from '../preload/shell-channels';
import { parseArrangementDock, parseGridLayout } from '../../shared/themes/arrangement';

// The per-chat parts of a ShellLayout; the rest of it is window-wide (docs/invariants.md "Each chat keeps its own pane layout").
export interface PaneLayout {
  readonly sidebarVisible: boolean;
  readonly sidebarWidth: number;
  // split sizes by tool: which tools are split is window-wide
  readonly dock: { readonly height: number; readonly folded: boolean; readonly splits: readonly ShellDockSplit[] };
  readonly grid: { readonly visible: ShellGridLayout['visible']; readonly sideWidth: number; readonly bottomHeight: number; readonly maximized: GridPane | null };
}

// saved: the order of use across every project (a change, or the chat shown), newest highest, which the bound keeps the newest of
export type SavedPane = PaneLayout & { readonly saved: number };

export interface ProjectPanes {
  // the project's last-changed layout, a new chat's
  readonly last?: SavedPane;
  readonly chats: { readonly [chatId: string]: SavedPane };
}

export type PaneLayouts = { readonly [projectKey: string]: ProjectPanes };

export const MAX_PANE_PROJECTS = 100;
// across every project
export const MAX_PANE_CHATS = 500;

type Log = (line: string) => void;

/** The per-chat parts of a layout, or a copy of a pane's own and nothing else. */
export function paneLayoutOf(layout: PaneLayout): PaneLayout {
  const { dock, grid } = layout;
  return {
    sidebarVisible: layout.sidebarVisible,
    sidebarWidth: layout.sidebarWidth,
    dock: { height: dock.height, folded: dock.folded, splits: dock.splits.map(({ tool, size }) => ({ tool, size })) },
    grid: { visible: { editor: grid.visible.editor, terminal: grid.visible.terminal }, sideWidth: grid.sideWidth, bottomHeight: grid.bottomHeight, maximized: grid.maximized },
  };
}

/** `layout` with `pane`'s per-chat parts; a split tool `pane` does not name keeps its size. */
export function withPaneLayout(layout: ShellLayout, pane: PaneLayout): ShellLayout {
  const sizeOf = (split: ShellDockSplit): number => pane.dock.splits.find((own) => own.tool === split.tool)?.size ?? split.size;
  return {
    ...layout,
    sidebarVisible: pane.sidebarVisible,
    sidebarWidth: pane.sidebarWidth,
    dock: { ...layout.dock, height: pane.dock.height, folded: pane.dock.folded, splits: layout.dock.splits.map((split) => ({ tool: split.tool, size: sizeOf(split) })) },
    grid: { ...layout.grid, visible: { ...pane.grid.visible }, sideWidth: pane.grid.sideWidth, bottomHeight: pane.grid.bottomHeight, maximized: pane.grid.maximized },
  };
}

export function samePane(a: PaneLayout, b: PaneLayout): boolean {
  return JSON.stringify(paneLayoutOf(a)) === JSON.stringify(paneLayoutOf(b));
}

/** The chat's own layout, else its project's last-changed one, else undefined. */
export function paneFor(map: PaneLayouts, scope: ShellLayoutScope): PaneLayout | undefined {
  const project = Object.hasOwn(map, scope.projectKey) ? map[scope.projectKey] : undefined;
  if (!project) return undefined;
  return (Object.hasOwn(project.chats, scope.chatId) ? project.chats[scope.chatId] : undefined) ?? project.last;
}

function newestSave(map: PaneLayouts): number {
  return Math.max(0, ...Object.values(map).flatMap((project) => [project.last?.saved ?? 0, ...Object.values(project.chats).map((chat) => chat.saved)]));
}

// fromEntries defines each key, so a "__proto__" key stays an entry and never sets the prototype
const recordOf = <T>(entries: ReadonlyArray<readonly [string, T]>): Record<string, T> => Object.fromEntries(entries);

// `entry` as the chat's under projectKey, and as the project's last-changed one when `last`; a chat is one project's, so an entry
// left under another project goes.
function placeChat(map: PaneLayouts, projectKey: string, chatId: string, entry: SavedPane, last: boolean): PaneLayouts {
  const project = Object.hasOwn(map, projectKey) ? map[projectKey] : undefined;
  const kept = last ? entry : project?.last;
  const others = Object.entries(forgetChat(map, chatId)).filter(([key]) => key !== projectKey);
  const chats = Object.entries(project?.chats ?? {}).filter(([id]) => id !== chatId);
  return bounded(recordOf([...others, [projectKey, { ...(kept ? { last: kept } : {}), chats: recordOf([...chats, [chatId, entry]]) }]]));
}

/** The pane as the scope's chat's layout and its project's last-changed one; the same map when both hold it already. */
export function recordPane(map: PaneLayouts, scope: ShellLayoutScope, pane: PaneLayout): PaneLayouts {
  const { projectKey, chatId } = scope;
  const project = Object.hasOwn(map, projectKey) ? map[projectKey] : undefined;
  const own = project && Object.hasOwn(project.chats, chatId) ? project.chats[chatId] : undefined;
  if (own && project?.last && samePane(own, pane) && samePane(project.last, pane)) return map;
  return placeChat(map, projectKey, chatId, { ...paneLayoutOf(pane), saved: newestSave(map) + 1 }, true);
}

/**
 * The scope's chat shows `pane`: its entry, under whichever project holds it, becomes the newest used, unchanged; a chat with
 * none adopts `pane`. No project's last-changed layout changes; the same map when the entry is the newest already.
 */
export function chatShown(map: PaneLayouts, scope: ShellLayoutScope, pane: PaneLayout): PaneLayouts {
  const newest = newestSave(map);
  const holder = Object.entries(map).find(([, project]) => Object.hasOwn(project.chats, scope.chatId));
  if (!holder) return placeChat(map, scope.projectKey, scope.chatId, { ...paneLayoutOf(pane), saved: newest + 1 }, false);
  const [projectKey, project] = holder;
  const entry = project.chats[scope.chatId]!;
  return entry.saved === newest ? map : placeChat(map, projectKey, scope.chatId, { ...entry, saved: newest + 1 }, false);
}

/**
 * A new chat's first save gave it its stored id: its entry follows, the newer one kept when both have one. `replace`: the moved
 * entry wins whatever `to` has, as the newest used of the two.
 */
export function renameChat(map: PaneLayouts, from: string, to: string, replace = false): PaneLayouts {
  if (from === to || !Object.values(map).some((project) => Object.hasOwn(project.chats, from))) return map;
  return recordOf(Object.entries(map).map(([key, project]) => {
    if (!Object.hasOwn(project.chats, from)) return [key, project];
    const moved = project.chats[from]!;
    const target = Object.hasOwn(project.chats, to) ? project.chats[to] : undefined;
    const kept = replace ? { ...moved, saved: Math.max(moved.saved, target?.saved ?? 0) } : target && target.saved > moved.saved ? target : moved;
    const chats = Object.entries(project.chats).filter(([id]) => id !== from && id !== to);
    return [key, { ...project, chats: recordOf([...chats, [to, kept]]) }];
  }));
}

/** The chat works in projectKey now: its entry moves there from any other project. */
export function moveChat(map: PaneLayouts, chatId: string, projectKey: string): PaneLayouts {
  const from = Object.entries(map).find(([key, project]) => key !== projectKey && Object.hasOwn(project.chats, chatId));
  if (!from) return map;
  const entry = from[1].chats[chatId]!;
  const target = Object.hasOwn(map, projectKey) ? map[projectKey]! : { chats: {} };
  const kept = Object.hasOwn(target.chats, chatId) && target.chats[chatId]!.saved > entry.saved ? target.chats[chatId]! : entry;
  const moved = { ...target, chats: recordOf([...Object.entries(target.chats).filter(([id]) => id !== chatId), [chatId, kept]]) };
  const others = Object.entries(forgetChat(map, chatId)).filter(([key]) => key !== projectKey);
  return bounded(recordOf([...others, [projectKey, moved]]));
}

/** The chat was deleted, or a new one closed for good; a project left with no entry goes. */
export function forgetChat(map: PaneLayouts, chatId: string): PaneLayouts {
  if (!Object.values(map).some((project) => Object.hasOwn(project.chats, chatId))) return map;
  return recordOf(Object.entries(map).flatMap(([key, project]): Array<[string, ProjectPanes]> => {
    if (!Object.hasOwn(project.chats, chatId)) return [[key, project]];
    const chats = Object.entries(project.chats).filter(([id]) => id !== chatId);
    return chats.length === 0 && !project.last ? [] : [[key, { ...project, chats: recordOf(chats) }]];
  }));
}

/** A project `stays` does not keep goes with its chats' layouts (docs/invariants.md "Each chat keeps its own pane layout"). */
export function forgetProjectsExcept(map: PaneLayouts, stays: (projectKey: string) => boolean): PaneLayouts {
  const kept = Object.entries(map).filter(([key]) => stays(key));
  return kept.length === Object.keys(map).length ? map : recordOf(kept);
}

/** A relocated project's layouts move to `to`; where `to` has a last-changed layout or a chat's already (a merge), the target's stays. */
export function relocate(map: PaneLayouts, from: string, to: string): PaneLayouts {
  if (from === to || !Object.hasOwn(map, from)) return map;
  const moving = map[from]!;
  const target = Object.hasOwn(map, to) ? map[to] : undefined;
  const last = target?.last ?? moving.last;
  const chats = recordOf([...Object.entries(moving.chats).filter(([id]) => !target || !Object.hasOwn(target.chats, id)), ...Object.entries(target?.chats ?? {})]);
  const others = Object.entries(map).filter(([key]) => key !== from && key !== to);
  return recordOf([...others, [to, { ...(last ? { last } : {}), chats }]]);
}

// The newest MAX_PANE_PROJECTS projects, then the newest MAX_PANE_CHATS chats across them; the same map when all fit.
function bounded(map: PaneLayouts): PaneLayouts {
  const recency = (project: ProjectPanes): number => Math.max(project.last?.saved ?? 0, ...Object.values(project.chats).map((chat) => chat.saved));
  const projects = Object.entries(map).sort(([, a], [, b]) => recency(b) - recency(a)).slice(0, MAX_PANE_PROJECTS);
  const chats = projects.flatMap(([key, project]) => Object.entries(project.chats).map(([id, chat]) => ({ key, id, saved: chat.saved })));
  const keptChats = chats.sort((a, b) => b.saved - a.saved).slice(0, MAX_PANE_CHATS);
  if (projects.length === Object.keys(map).length && keptChats.length === chats.length) return map;
  const keptProjects = new Set(projects.map(([key]) => key));
  const keep = new Map<string, Set<string>>();
  for (const { key, id } of keptChats) keep.set(key, (keep.get(key) ?? new Set()).add(id));
  return recordOf(Object.entries(map).flatMap(([key, project]): Array<[string, ProjectPanes]> => {
    if (!keptProjects.has(key)) return [];
    const kept = Object.entries(project.chats).filter(([id]) => keep.get(key)?.has(id) === true);
    return kept.length === 0 && !project.last ? [] : [[key, { ...project, chats: recordOf(kept) }]];
  }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const isKey = (value: string): boolean => value.length > 0 && value.length <= MAX_ID_LENGTH;

// The dock's own rules (parseArrangementDock), on a dock that splits exactly these tools and opens one it does not split.
function parsePaneDock(raw: unknown): PaneLayout['dock'] | undefined {
  if (!isRecord(raw)) return undefined;
  const splits = field(raw, 'splits');
  const named = Array.isArray(splits) ? Array.from(splits as unknown[], (split) => (isRecord(split) ? field(split, 'tool') : undefined)) : [];
  const open = TOOL_IDS.find((tool) => !named.includes(tool));
  const dock = parseArrangementDock({ ...DEFAULT_DOCK_LAYOUT, open, height: field(raw, 'height'), folded: field(raw, 'folded'), splits });
  return dock && { height: dock.height, folded: dock.folded, splits: dock.splits };
}

// The grid's own rules (parseGridLayout), in the default slots, which are window-wide.
function parsePaneGrid(raw: unknown): PaneLayout['grid'] | undefined {
  if (!isRecord(raw)) return undefined;
  const grid = parseGridLayout({ slots: DEFAULT_GRID_LAYOUT.slots, visible: field(raw, 'visible'), sideWidth: field(raw, 'sideWidth'), bottomHeight: field(raw, 'bottomHeight'), maximized: field(raw, 'maximized') });
  return grid && { visible: grid.visible, sideWidth: grid.sideWidth, bottomHeight: grid.bottomHeight, maximized: grid.maximized };
}

function parseSavedPane(raw: unknown): SavedPane | undefined {
  if (!isRecord(raw)) return undefined;
  const sidebarVisible = field(raw, 'sidebarVisible');
  const sidebarWidth = field(raw, 'sidebarWidth');
  const saved = field(raw, 'saved');
  const dock = parsePaneDock(field(raw, 'dock'));
  const grid = parsePaneGrid(field(raw, 'grid'));
  if (typeof sidebarVisible !== 'boolean' || !isSidebarWidth(sidebarWidth) || !dock || !grid || !Number.isSafeInteger(saved) || (saved as number) < 1) return undefined;
  return { sidebarVisible, sidebarWidth, dock, grid, saved: saved as number };
}

/**
 * The pane layouts of window-layout.json: a malformed project or chat is dropped alone, and the oldest past the bounds go,
 * each with one log line however many, so a corrupt file cannot flood the log.
 */
export function parsePaneLayouts(raw: unknown, log: Log): PaneLayouts {
  if (!isRecord(raw)) {
    log('[layout] dropping malformed pane layouts');
    return {};
  }
  let projects = 0;
  let chats = 0;
  const entries: Array<[string, ProjectPanes]> = [];
  for (const [key, value] of Object.entries(raw)) {
    const rawLast = isRecord(value) ? field(value, 'last') : undefined;
    const last = rawLast === undefined ? undefined : parseSavedPane(rawLast);
    const rawChats = isRecord(value) ? field(value, 'chats') : undefined;
    if (!isKey(key) || !isRecord(rawChats) || (rawLast !== undefined && !last)) {
      projects++;
      continue;
    }
    const kept: Array<[string, SavedPane]> = [];
    for (const [chatId, rawChat] of Object.entries(rawChats)) {
      const chat = isKey(chatId) ? parseSavedPane(rawChat) : undefined;
      if (chat) kept.push([chatId, chat]);
      else chats++;
    }
    if (kept.length > 0 || last) entries.push([key, { ...(last ? { last } : {}), chats: recordOf(kept) }]);
  }
  if (projects + chats > 0) log(`[layout] dropping malformed pane layouts: ${projects} projects, ${chats} chats`);
  const map = recordOf(entries);
  const bound = bounded(map);
  if (bound !== map) log('[layout] dropping the oldest pane layouts past the layout\'s bounds');
  return bound;
}

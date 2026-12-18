import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry, withRetry, writeJsonConfig } from '../../core/config/json-config-write';
import { settlePending } from '../../shared/settle-pending';
import { isTagColor, TAG_TONES, type TagColor } from '../../shared/tag-colors';
import { isStarGroupId, MAX_ID_LENGTH, MAX_STAR_GROUP_NAME_CHARS, MAX_STARRED_CHATS, MAX_WORKTREE_ORDER, type ShellStarredGroup, type StarredEdit, type StarredEditResult } from '../preload/shell-channels';
import { MAX_CHAT_TITLE_CHARS } from './chat-title';

export { MAX_STAR_GROUP_NAME_CHARS, MAX_STARRED_CHATS };
export const CHAT_LISTS_FILE = 'chat-lists.json';
export const MAX_CHAT_LISTS_PROJECTS = 200;
// how long a read is tried again while another process (antivirus, a sync tool) holds the file
const READ_RETRY_BUDGET_MS = 1_000;

export interface ProjectChatLists {
  // worktree ids, the first on top
  readonly worktreeOrder: readonly string[];
}

/** A starred chat of any project on any host, the first leftmost. */
export interface StarredChat {
  readonly projectKey: string;
  readonly chatId: string;
  // the title main last saw, so the tab of a project no list has read since a launch has a name; absent until main saw one
  readonly title?: string;
  // a group of StarLists.groups; a group's stars are contiguous
  readonly groupId?: string;
}

export type StarGroup = ShellStarredGroup;

/** The starred chats and their groups, as chat-lists.json holds them: every group has a star, and its stars are contiguous. */
export interface StarLists {
  readonly starred: readonly StarredChat[];
  readonly groups: readonly StarGroup[];
}

const EMPTY_LISTS: ProjectChatLists = { worktreeOrder: [] };

type Log = (line: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isId = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;

// A list of distinct ids within max; undefined unless every entry is an id.
function idList(raw: unknown, max: number, name: string, log: Log): string[] | undefined {
  if (!Array.isArray(raw) || !(raw as unknown[]).every(isId)) return undefined;
  const ids = [...new Set(raw as string[])];
  if (ids.length > max) log(`[chat-lists] dropping the ${name} past ${max}`);
  return ids.slice(0, max);
}

// Hand-written text past the bound loses the half of a surrogate pair the cut would leave.
function cutText(text: string, max: number): string {
  const cut = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

const starTitle = (title: string): string => cutText(title, MAX_CHAT_TITLE_CHARS);

function star(projectKey: string, chatId: string, title: string | undefined): StarredChat {
  return title === undefined ? { projectKey, chatId } : { projectKey, chatId, title: starTitle(title) };
}

function ungrouped(each: StarredChat): StarredChat {
  const { groupId: _groupId, ...rest } = each;
  return rest;
}

// A star of a project key, as ProjectList takes one of any length, and a chat id; undefined for anything else. A group id that is
// no group id is dropped and the star kept.
function parseStar(raw: unknown): StarredChat | undefined {
  if (!isRecord(raw)) return undefined;
  const { projectKey, chatId, title, groupId } = raw;
  if (typeof projectKey !== 'string' || projectKey === '' || !isId(chatId) || (title !== undefined && typeof title !== 'string')) return undefined;
  const parsed = star(projectKey, chatId, title);
  return isStarGroupId(groupId) ? { ...parsed, groupId } : parsed;
}

/** The group named `name`, trimmed and cut to MAX_STAR_GROUP_NAME_CHARS, unnamed when that leaves it empty, in `color`. */
export function withGroupLook(group: StarGroup, name: string, color: TagColor): StarGroup {
  const shown = cutText(name.trim(), MAX_STAR_GROUP_NAME_CHARS);
  return shown === '' ? { id: group.id, color, collapsed: group.collapsed } : { id: group.id, name: shown, color, collapsed: group.collapsed };
}

// A group of an id, a tag color, a collapsed flag and an optional name, as withGroupLook leaves it.
function parseGroup(raw: unknown): StarGroup | undefined {
  if (!isRecord(raw)) return undefined;
  const { id, name, color, collapsed } = raw;
  if (!isStarGroupId(id) || !isTagColor(color) || typeof collapsed !== 'boolean' || (name !== undefined && typeof name !== 'string')) return undefined;
  return withGroupLook({ id, color, collapsed }, name ?? '', color);
}

// The file's groups: a repeat of an id is dropped silently, a malformed group dropped and logged once. normalizeStarLists keeps
// only the groups a star names, which bounds them.
function parseGroups(raw: unknown, log: Log): StarGroup[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log('[chat-lists] dropping the starred groups, which are not a list');
    return [];
  }
  const groups = new Map<string, StarGroup>();
  let malformed = false;
  for (const entry of raw as unknown[]) {
    const parsed = parseGroup(entry);
    if (parsed === undefined) malformed = true;
    else if (!groups.has(parsed.id)) groups.set(parsed.id, parsed);
  }
  if (malformed) log('[chat-lists] dropping a malformed starred group');
  return [...groups.values()];
}

/**
 * The lists with each star of a group they lack ungrouped, each group without a star deleted, and each group's stars moved up to
 * its first, in their order.
 */
export function normalizeStarLists(lists: StarLists): StarLists {
  const known = new Set(lists.groups.map((group) => group.id));
  const stars = lists.starred.map((each) => (each.groupId !== undefined && !known.has(each.groupId) ? ungrouped(each) : each));
  const members = new Map<string, StarredChat[]>();
  for (const each of stars) if (each.groupId !== undefined) members.set(each.groupId, [...(members.get(each.groupId) ?? []), each]);
  const starred: StarredChat[] = [];
  for (const each of stars) {
    if (each.groupId === undefined) starred.push(each);
    else if (members.get(each.groupId)?.[0] === each) starred.push(...members.get(each.groupId)!);
  }
  return { starred, groups: lists.groups.filter((group) => members.has(group.id)) };
}

// The stars with `moving` put before the star `before`, or last when null; a `before` in a group other than `groupId` stands for
// that whole group. Undefined when `before` is not among the stars.
function insertBefore(stars: readonly StarredChat[], moving: readonly StarredChat[], before: string | null, groupId: string | undefined): StarredChat[] | undefined {
  if (before === null) return [...stars, ...moving];
  const anchor = stars.find((each) => each.chatId === before);
  if (!anchor) return undefined;
  const at = anchor.groupId !== undefined && anchor.groupId !== groupId ? stars.findIndex((each) => each.groupId === anchor.groupId) : stars.indexOf(anchor);
  return [...stars.slice(0, at), ...moving, ...stars.slice(at)];
}

function lastIndex(stars: readonly StarredChat[], match: (each: StarredChat) => boolean): number {
  for (let at = stars.length - 1; at >= 0; at--) if (match(stars[at]!)) return at;
  return -1;
}

// The stars with `moving` ungrouped just after its group's last other star, or in its place when it was the group's only one.
function outOfGroup(stars: readonly StarredChat[], moving: StarredChat): StarredChat[] {
  const rest = stars.filter((each) => each !== moving);
  const lastOther = lastIndex(rest, (each) => each.groupId === moving.groupId);
  const index = lastOther < 0 ? stars.indexOf(moving) : lastOther + 1;
  return [...rest.slice(0, index), ungrouped(moving), ...rest.slice(index)];
}

/** The tone a new group takes: the first of TAG_TONES no group uses, hidden ones included, else accent. */
export function nextGroupTone(groups: readonly StarGroup[]): TagColor {
  const used = new Set<TagColor>(groups.map((group) => group.color));
  return TAG_TONES.find((tone) => !used.has(tone)) ?? 'accent';
}

/**
 * The lists a StarredEdit leaves, normalized, and a new group's id, which `newId` makes; undefined for an edit StarredEdit says main
 * refuses.
 */
export function applyStarredEdit(lists: StarLists, edit: StarredEdit, newId: () => string): { readonly next: StarLists; readonly groupId?: string } | undefined {
  const { starred, groups } = lists;
  const starOf = (chatId: string): StarredChat | undefined => starred.find((each) => each.chatId === chatId);
  const hasGroup = (groupId: string): boolean => groups.some((group) => group.id === groupId);
  const done = (next: StarLists, groupId?: string): { next: StarLists; groupId?: string } => ({ next: normalizeStarLists(next), ...(groupId !== undefined ? { groupId } : {}) });
  switch (edit.kind) {
    case 'move': {
      const moving = starOf(edit.chatId);
      if (!moving || edit.before === edit.chatId || (edit.groupId !== null && !hasGroup(edit.groupId))) return undefined;
      const placed = edit.groupId === null ? ungrouped(moving) : { ...moving, groupId: edit.groupId };
      const next = insertBefore(starred.filter((each) => each !== moving), [placed], edit.before, edit.groupId ?? undefined);
      return next ? done({ starred: next, groups }) : undefined;
    }
    case 'moveGroup': {
      if (!hasGroup(edit.groupId)) return undefined;
      const members = starred.filter((each) => each.groupId === edit.groupId);
      if (members.some((each) => each.chatId === edit.before)) return done(lists);
      const next = insertBefore(starred.filter((each) => each.groupId !== edit.groupId), members, edit.before, edit.groupId);
      return next ? done({ starred: next, groups }) : undefined;
    }
    case 'newGroup': {
      const moving = starOf(edit.chatId);
      const joining = edit.with === undefined ? undefined : starOf(edit.with);
      if (!moving || (edit.with !== undefined && (!joining || joining === moving))) return undefined;
      const left = moving.groupId === undefined ? lists : normalizeStarLists({ starred: outOfGroup(starred, moving), groups });
      const color = nextGroupTone(left.groups);
      const id = newId();
      let next = left.starred.map((each) => (each.chatId === edit.chatId ? { ...each, groupId: id } : each));
      if (joining) {
        next = next.filter((each) => each.chatId !== joining.chatId);
        const at = next.findIndex((each) => each.chatId === edit.chatId) + 1;
        next = [...next.slice(0, at), { ...joining, groupId: id }, ...next.slice(at)];
      }
      return done({ starred: next, groups: [...left.groups, { id, color, collapsed: false }] }, id);
    }
    case 'addToGroup': {
      const moving = starOf(edit.chatId);
      if (!moving || !hasGroup(edit.groupId)) return undefined;
      const rest = starred.filter((each) => each !== moving);
      const at = lastIndex(rest, (each) => each.groupId === edit.groupId) + 1;
      return done({
        starred: [...rest.slice(0, at), { ...moving, groupId: edit.groupId }, ...rest.slice(at)],
        groups: groups.map((group) => (group.id === edit.groupId ? { ...group, collapsed: false } : group)),
      });
    }
    case 'removeFromGroup': {
      const moving = starOf(edit.chatId);
      if (moving?.groupId === undefined) return undefined;
      return done({ starred: outOfGroup(starred, moving), groups });
    }
    case 'setCollapsed':
      if (!hasGroup(edit.groupId)) return undefined;
      return done({ starred, groups: groups.map((group) => (group.id === edit.groupId ? { ...group, collapsed: edit.collapsed } : group)) });
    case 'ungroup':
      if (!hasGroup(edit.groupId)) return undefined;
      return done({ starred: starred.map((each) => (each.groupId === edit.groupId ? ungrouped(each) : each)), groups });
    case 'unstarGroup': {
      const named = new Set(edit.chatIds);
      const unstarred = (each: StarredChat): boolean => each.groupId === edit.groupId && named.has(each.chatId);
      if (!starred.some(unstarred)) return undefined;
      return done({ starred: starred.flatMap((each) => (unstarred(each) ? [] : each.groupId === edit.groupId ? [ungrouped(each)] : [each])), groups });
    }
    case 'editGroup':
      if (!hasGroup(edit.groupId)) return undefined;
      return done({ starred, groups: groups.map((group) => (group.id === edit.groupId ? withGroupLook(group, edit.name, edit.color) : group)) });
  }
}

// The file's stars in order: a repeat of a chat is dropped silently; a malformed star and those past MAX_STARRED_CHATS are
// dropped and logged, each kind once.
function parseStars(raw: unknown, log: Log): StarredChat[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    log('[chat-lists] dropping the starred chats, which are not a list');
    return [];
  }
  const stars = new Map<string, StarredChat>();
  let malformed = false;
  for (const entry of raw as unknown[]) {
    const parsed = parseStar(entry);
    if (parsed === undefined) malformed = true;
    else if (!stars.has(parsed.chatId)) stars.set(parsed.chatId, parsed);
  }
  if (malformed) log('[chat-lists] dropping a malformed starred chat');
  if (stars.size > MAX_STARRED_CHATS) log(`[chat-lists] dropping the starred chats past ${MAX_STARRED_CHATS}`);
  return [...stars.values()].slice(0, MAX_STARRED_CHATS);
}

/**
 * The file's projects, newest last, the newest MAX_CHAT_LISTS_PROJECTS kept, and its stars; a malformed project or star is
 * dropped and logged.
 */
export function parseChatLists(text: string, log: Log): Lists {
  const parsed = JSON.parse(text) as unknown;
  const projects = isRecord(parsed) ? parsed['projects'] : undefined;
  if (!isRecord(projects)) throw new Error('no projects record');
  const kept = new Map<string, ProjectChatLists>();
  for (const [key, raw] of Object.entries(projects)) {
    const worktreeOrder = isRecord(raw) ? idList(raw['worktreeOrder'], MAX_WORKTREE_ORDER, 'worktree order', log) : undefined;
    // a project key is a folder key, of any length ProjectList takes
    if (key !== '' && worktreeOrder) kept.set(key, { worktreeOrder });
    else log('[chat-lists] dropping a malformed project');
  }
  const file = parsed as Record<string, unknown>;
  const stars = normalizeStarLists({ starred: parseStars(file['starred'], log), groups: parseGroups(file['groups'], log) });
  const dropped = kept.size - MAX_CHAT_LISTS_PROJECTS;
  if (dropped <= 0) return { projects: kept, ...stars };
  log(`[chat-lists] dropping the ${dropped} oldest projects`);
  return { projects: new Map([...kept].slice(dropped)), ...stars };
}

// The projects with projectKey's lists changed and that project the newest; the oldest past MAX_CHAT_LISTS_PROJECTS goes.
function withNewest(projects: ReadonlyMap<string, ProjectChatLists>, projectKey: string, change: (lists: ProjectChatLists) => ProjectChatLists): Map<string, ProjectChatLists> {
  const next = new Map(projects);
  const current = next.get(projectKey) ?? EMPTY_LISTS;
  next.delete(projectKey);
  next.set(projectKey, change(current));
  return new Map([...next].slice(-MAX_CHAT_LISTS_PROJECTS));
}

export interface Lists extends StarLists {
  readonly projects: ReadonlyMap<string, ProjectChatLists>;
}

// A change's decision on the lists every earlier change left: the lists to write, if any, and its answer.
interface Decision<T> {
  readonly next?: Lists;
  readonly result: T;
}

export interface ChatListsStoreEvents {
  /** Once per file set aside: the path a file that does not parse was moved to. */
  readonly setAside: (backupPath: string) => void;
  /** A read landed after one failed, so the lists every reader was shown empty now hold the file's. */
  readonly recovered: () => void;
}

/**
 * `chat-lists.json` under userData: each project's worktree group order, and the starred chats of every project and host with
 * their groups.
 * Layout resets never touch it. Memory changes only once a write landed (docs/invariants.md, "Desktop host").
 */
export class ChatListsStore {
  private readonly filePath: string;
  private readonly log: Log;
  private readonly events: ChatListsStoreEvents;
  private state: Lists = { projects: new Map<string, ProjectChatLists>(), starred: [], groups: [] };
  // set while the file exists but has not been read, so every change is refused
  private readError: Error | undefined;
  private readonly loggedReadErrors = new Set<string>();
  private readonly loaded: Promise<void>;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(userDataDir: string, log: Log, events: ChatListsStoreEvents) {
    this.filePath = path.join(userDataDir, CHAT_LISTS_FILE);
    this.log = log;
    this.events = events;
    this.loaded = this.load();
  }

  /** Settles once the first read ended; until a read lands every project's lists read empty. */
  ready(): Promise<void> {
    return this.loaded;
  }

  lists(projectKey: string): ProjectChatLists {
    return this.state.projects.get(projectKey) ?? EMPTY_LISTS;
  }

  starred(): readonly StarredChat[] {
    return this.state.starred;
  }

  groups(): readonly StarGroup[] {
    return this.state.groups;
  }

  /** The project's worktree group order; the project becomes the newest, and the oldest past MAX_CHAT_LISTS_PROJECTS goes. */
  setWorktreeOrder(projectKey: string, order: readonly string[]): Promise<void> {
    if (order.length > MAX_WORKTREE_ORDER || !order.every(isId) || new Set(order).size !== order.length) return Promise.reject(new Error('Malformed worktree order'));
    return this.change((state) => ({ next: { ...state, projects: withNewest(state.projects, projectKey, (current) => ({ ...current, worktreeOrder: [...order] })) }, result: undefined }));
  }

  /** Stars the project's chat last; true for a chat already starred; false: a star past MAX_STARRED_CHATS, which changes nothing. */
  star(projectKey: string, chatId: string, title: string | undefined): Promise<boolean> {
    if (!isId(chatId) || projectKey === '') return Promise.reject(new Error('Malformed starred chat'));
    return this.change((state) => {
      if (state.starred.some((each) => each.chatId === chatId)) return { result: true };
      if (state.starred.length >= MAX_STARRED_CHATS) return { result: false };
      return { next: { ...state, starred: [...state.starred, star(projectKey, chatId, title)] }, result: true };
    });
  }

  /** Unstars the chat, a deleted one included; false when it was not starred. */
  unstar(chatId: string): Promise<boolean> {
    return this.change((state) => {
      if (!state.starred.some((each) => each.chatId === chatId)) return { result: false };
      return { next: { ...state, starred: state.starred.filter((each) => each.chatId !== chatId) }, result: true };
    });
  }

  /**
   * The star of `from` goes to the chat `to` names when the move runs, after every change queued before it: in its place, every
   * other field kept but the title, which was the conversation's; a `to` already starred keeps its own, and `from`'s goes. False,
   * changing nothing, when `from` is not starred or is `to`.
   */
  moveStar(from: string, to: () => string): Promise<boolean> {
    return this.change((state) => {
      const target = to();
      if (!isId(target)) throw new Error('Malformed starred chat');
      if (from === target || !state.starred.some((each) => each.chatId === from)) return { result: false };
      if (state.starred.some((each) => each.chatId === target)) return { next: { ...state, starred: state.starred.filter((each) => each.chatId !== from) }, result: true };
      const starred = state.starred.map((each): StarredChat => {
        if (each.chatId !== from) return each;
        const { title: _title, ...kept } = each;
        return { ...kept, chatId: target };
      });
      return { next: { ...state, starred }, result: true };
    });
  }

  /** Applies an edit of the starred chats' order or groups (applyStarredEdit); unsaved, changing nothing, where it refuses it. */
  editStarred(edit: StarredEdit): Promise<StarredEditResult> {
    return this.change((state): Decision<StarredEditResult> => {
      const applied = applyStarredEdit(state, edit, randomUUID);
      if (!applied) return { result: { saved: false } };
      const result = applied.groupId === undefined ? { saved: true } : { saved: true, groupId: applied.groupId };
      const same = JSON.stringify([state.starred, state.groups]) === JSON.stringify([applied.next.starred, applied.next.groups]);
      return same ? { result } : { next: { ...state, ...applied.next }, result };
    });
  }

  /** Saves the titles main saw for starred chats, by chat id; false when none changed, which writes nothing. */
  setStarTitles(titles: ReadonlyMap<string, string>): Promise<boolean> {
    return this.change((state) => {
      const changed = (each: StarredChat): boolean => {
        const title = titles.get(each.chatId);
        return title !== undefined && starTitle(title) !== each.title;
      };
      if (!state.starred.some(changed)) return { result: false };
      return { next: { ...state, starred: state.starred.map((each) => (changed(each) ? { ...each, title: starTitle(titles.get(each.chatId)!) } : each)) }, result: true };
    });
  }

  /** Unstars the project's chats that `kept` refuses, as a complete list of its chats lacks them; false when every star stays. */
  pruneStarred(projectKey: string, kept: (chatId: string) => boolean): Promise<boolean> {
    const pruned = (each: StarredChat): boolean => each.projectKey === projectKey && !kept(each.chatId);
    return this.change((state) => {
      if (!state.starred.some(pruned)) return { result: false };
      return { next: { ...state, starred: state.starred.filter((each) => !pruned(each)) }, result: true };
    });
  }

  /**
   * A relocated project's lists and stars move to its new key. On a key that has lists, which a project listed there earlier
   * left, its worktree order is the moving project's first, then the other's ids it lacks, within the bound. A second call
   * changes nothing.
   */
  relocateProject(fromKey: string, toKey: string): Promise<void> {
    return this.change((state) => {
      const moving = state.projects.get(fromKey);
      const starsMove = state.starred.some((each) => each.projectKey === fromKey);
      if (fromKey === toKey || (moving === undefined && !starsMove)) return { result: undefined };
      const landed = state.projects.get(toKey) ?? EMPTY_LISTS;
      const projects = moving === undefined ? state.projects : new Map([...state.projects].flatMap(([key, lists]): Array<[string, ProjectChatLists]> => {
        if (key === toKey) return [];
        return [[key === fromKey ? toKey : key, key === fromKey ? { worktreeOrder: [...new Set([...moving.worktreeOrder, ...landed.worktreeOrder])].slice(0, MAX_WORKTREE_ORDER) } : lists]];
      }));
      const starred = state.starred.map((each) => (each.projectKey === fromKey ? { ...each, projectKey: toKey } : each));
      return { next: { ...state, projects, starred }, result: undefined };
    });
  }

  /**
   * Drops the lists and stars of every project `removed` names: a removed project, or the projects of a forgotten host; false
   * when none had any, which writes nothing.
   */
  forgetProjects(removed: (projectKey: string) => boolean): Promise<boolean> {
    return this.change((state) => {
      if (![...state.projects.keys()].some(removed) && !state.starred.some((each) => removed(each.projectKey))) return { result: false };
      return { next: { ...state, projects: new Map([...state.projects].filter(([key]) => !removed(key))), starred: state.starred.filter((each) => !removed(each.projectKey)) }, result: true };
    });
  }

  /** Settles once every change, one queued meanwhile included, has landed or failed; a quit awaits it. */
  async flush(): Promise<void> {
    await this.loaded;
    await settlePending(() => [this.queue]);
  }

  // A file that exists is never written before it was read: one that cannot be read refuses changes, one that does not parse is moved to .bad.
  private async load(): Promise<void> {
    let text: string;
    try {
      text = await withRetry(() => fs.readFile(this.filePath, 'utf8'), (err) => err.code !== 'ENOENT', { budgetMs: READ_RETRY_BUDGET_MS });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.readError = undefined;
      else this.readFailed(err as NodeJS.ErrnoException);
      return;
    }
    let parsed: Lists;
    try {
      parsed = parseChatLists(text, this.log);
    } catch (err) {
      const backupPath = `${this.filePath}.bad`;
      try {
        // replaces an older .bad, as Chromium's JsonPrefStore does, so the folder keeps one copy
        await renameWithRetry(this.filePath, backupPath);
      } catch (renameErr) {
        this.readFailed(renameErr as NodeJS.ErrnoException);
        return;
      }
      this.readError = undefined;
      this.log(`[chat-lists] ${this.filePath} does not parse (${err instanceof Error ? err.message : String(err)}); set aside as ${backupPath}`);
      this.events.setAside(backupPath);
      return;
    }
    this.state = parsed;
    this.readError = undefined;
  }

  // Logs once per error code, however many reads fail with it.
  private readFailed(err: NodeJS.ErrnoException): void {
    this.readError = err;
    const kind = err.code ?? err.message;
    if (this.loggedReadErrors.has(kind)) return;
    this.loggedReadErrors.add(kind);
    this.log(`[chat-lists] ${this.filePath} could not be read (${err.message}); refusing changes until a read lands`);
  }

  // One change at a time, after the read: each decides and writes on the lists every earlier change left, so a bound check
  // and its write are one step and a change made before the read never drops the file's lists.
  private change<T>(decide: (state: Lists) => Decision<T>): Promise<T> {
    const run = async (): Promise<T> => {
      await this.loaded;
      if (this.readError !== undefined) {
        await this.load();
        if (this.readError !== undefined) throw new Error(`${this.filePath} could not be read, so it is not changed: ${this.readError.message}`);
        this.events.recovered();
      }
      const decided = decide(this.state);
      if (decided.next === undefined) return decided.result;
      // an unstar, a prune or a forgotten project may empty a group
      const next = { ...decided.next, ...normalizeStarLists(decided.next) };
      // starred stays one flat list, which an older build keeps whole, dropping groupId and groups at its next write.
      // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
      await writeJsonConfig(this.filePath, () => `${JSON.stringify({ projects: Object.fromEntries(next.projects), starred: next.starred, ...(next.groups.length > 0 ? { groups: next.groups } : {}) }, null, 2)}\n`);
      this.state = next;
      return decided.result;
    };
    const step = this.queue.then(run, run);
    this.queue = step.catch(() => undefined);
    return step;
  }
}

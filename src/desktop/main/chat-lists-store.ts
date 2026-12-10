import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry, withRetry, writeJsonConfig } from '../../core/config/json-config-write';
import { settlePending } from '../../shared/settle-pending';
import { MAX_ID_LENGTH, MAX_STARRED_CHATS, MAX_WORKTREE_ORDER } from '../preload/shell-channels';
import { MAX_CHAT_TITLE_CHARS } from './chat-title';

export { MAX_STARRED_CHATS };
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

// A hand-written title past the bound loses the half of a surrogate pair the cut would leave.
function starTitle(title: string): string {
  const cut = title.slice(0, MAX_CHAT_TITLE_CHARS);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}

function star(projectKey: string, chatId: string, title: string | undefined): StarredChat {
  return title === undefined ? { projectKey, chatId } : { projectKey, chatId, title: starTitle(title) };
}

// A star of a project key, as ProjectList takes one of any length, and a chat id; undefined for anything else.
function parseStar(raw: unknown): StarredChat | undefined {
  if (!isRecord(raw)) return undefined;
  const { projectKey, chatId, title } = raw;
  if (typeof projectKey !== 'string' || projectKey === '' || !isId(chatId) || (title !== undefined && typeof title !== 'string')) return undefined;
  return star(projectKey, chatId, title);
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
  const starred = parseStars((parsed as Record<string, unknown>)['starred'], log);
  const dropped = kept.size - MAX_CHAT_LISTS_PROJECTS;
  if (dropped <= 0) return { projects: kept, starred };
  log(`[chat-lists] dropping the ${dropped} oldest projects`);
  return { projects: new Map([...kept].slice(dropped)), starred };
}

// The projects with projectKey's lists changed and that project the newest; the oldest past MAX_CHAT_LISTS_PROJECTS goes.
function withNewest(projects: ReadonlyMap<string, ProjectChatLists>, projectKey: string, change: (lists: ProjectChatLists) => ProjectChatLists): Map<string, ProjectChatLists> {
  const next = new Map(projects);
  const current = next.get(projectKey) ?? EMPTY_LISTS;
  next.delete(projectKey);
  next.set(projectKey, change(current));
  return new Map([...next].slice(-MAX_CHAT_LISTS_PROJECTS));
}

export interface Lists {
  readonly projects: ReadonlyMap<string, ProjectChatLists>;
  readonly starred: readonly StarredChat[];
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
 * `chat-lists.json` under userData: each project's worktree group order, and the starred chats of every project and host.
 * Layout resets never touch it. Memory changes only once a write landed (docs/invariants.md, "Desktop host").
 */
export class ChatListsStore {
  private readonly filePath: string;
  private readonly log: Log;
  private readonly events: ChatListsStoreEvents;
  private state: Lists = { projects: new Map<string, ProjectChatLists>(), starred: [] };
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

  /** Moves a starred chat to toIndex among the starred chats; false, changing nothing, for one not starred or an index past them. */
  moveStarred(chatId: string, toIndex: number): Promise<boolean> {
    return this.change((state) => {
      const at = state.starred.findIndex((each) => each.chatId === chatId);
      if (at < 0 || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= state.starred.length) return { result: false };
      if (at === toIndex) return { result: true };
      const others = state.starred.filter((each) => each.chatId !== chatId);
      return { next: { ...state, starred: [...others.slice(0, toIndex), state.starred[at]!, ...others.slice(toIndex)] }, result: true };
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
      return { next: { ...state, starred: state.starred.map((each) => (changed(each) ? star(each.projectKey, each.chatId, titles.get(each.chatId)) : each)) }, result: true };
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
      return { next: { projects, starred }, result: undefined };
    });
  }

  /**
   * Drops the lists and stars of every project `removed` names: a removed project, or the projects of a forgotten host; false
   * when none had any, which writes nothing.
   */
  forgetProjects(removed: (projectKey: string) => boolean): Promise<boolean> {
    return this.change((state) => {
      if (![...state.projects.keys()].some(removed) && !state.starred.some((each) => removed(each.projectKey))) return { result: false };
      return { next: { projects: new Map([...state.projects].filter(([key]) => !removed(key))), starred: state.starred.filter((each) => !removed(each.projectKey)) }, result: true };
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
      const { next, result } = decide(this.state);
      if (next === undefined) return result;
      // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
      await writeJsonConfig(this.filePath, () => `${JSON.stringify({ projects: Object.fromEntries(next.projects), starred: next.starred }, null, 2)}\n`);
      this.state = next;
      return result;
    };
    const step = this.queue.then(run, run);
    this.queue = step.catch(() => undefined);
    return step;
  }
}

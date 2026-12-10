import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry, withRetry, writeJsonConfig } from '../../core/config/json-config-write';
import { settlePending } from '../../shared/settle-pending';
import { MAX_ID_LENGTH, MAX_STARRED_CHATS, MAX_WORKTREE_ORDER } from '../preload/shell-channels';

export { MAX_STARRED_CHATS };
export const CHAT_LISTS_FILE = 'chat-lists.json';
export const MAX_CHAT_LISTS_PROJECTS = 200;
// how long a read is tried again while another process (antivirus, a sync tool) holds the file
const READ_RETRY_BUDGET_MS = 1_000;

export interface ProjectChatLists {
  // worktree ids, the first on top
  readonly worktreeOrder: readonly string[];
  // chat ids
  readonly starred: readonly string[];
}

const EMPTY_LISTS: ProjectChatLists = { worktreeOrder: [], starred: [] };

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

/** The file's projects, newest last, the newest MAX_CHAT_LISTS_PROJECTS kept; a malformed project is dropped and logged. */
export function parseChatLists(text: string, log: Log): Map<string, ProjectChatLists> {
  const parsed = JSON.parse(text) as unknown;
  const projects = isRecord(parsed) ? parsed['projects'] : undefined;
  if (!isRecord(projects)) throw new Error('no projects record');
  const kept = new Map<string, ProjectChatLists>();
  for (const [key, raw] of Object.entries(projects)) {
    const worktreeOrder = isRecord(raw) ? idList(raw['worktreeOrder'], MAX_WORKTREE_ORDER, 'worktree order', log) : undefined;
    const starred = isRecord(raw) ? idList(raw['starred'], MAX_STARRED_CHATS, 'starred chats', log) : undefined;
    // a project key is a folder key, of any length ProjectList takes
    if (key !== '' && worktreeOrder && starred) kept.set(key, { worktreeOrder, starred });
    else log('[chat-lists] dropping a malformed project');
  }
  const dropped = kept.size - MAX_CHAT_LISTS_PROJECTS;
  if (dropped <= 0) return kept;
  log(`[chat-lists] dropping the ${dropped} oldest projects`);
  return new Map([...kept].slice(dropped));
}

// The projects with projectKey's lists changed and that project the newest; the oldest past MAX_CHAT_LISTS_PROJECTS goes.
function withNewest(projects: ReadonlyMap<string, ProjectChatLists>, projectKey: string, change: (lists: ProjectChatLists) => ProjectChatLists): Map<string, ProjectChatLists> {
  const next = new Map(projects);
  const current = next.get(projectKey) ?? EMPTY_LISTS;
  next.delete(projectKey);
  next.set(projectKey, change(current));
  return new Map([...next].slice(-MAX_CHAT_LISTS_PROJECTS));
}

type Projects = ReadonlyMap<string, ProjectChatLists>;

// A change's decision on the lists every earlier change left: the lists to write, if any, and its answer.
interface Decision<T> {
  readonly next?: Projects;
  readonly result: T;
}

export interface ChatListsStoreEvents {
  /** Once per file set aside: the path a file that does not parse was moved to. */
  readonly setAside: (backupPath: string) => void;
  /** A read landed after one failed, so the lists every reader was shown empty now hold the file's. */
  readonly recovered: () => void;
}

/**
 * Each project's Chats lists in `chat-lists.json` under userData: the worktree group order, and the starred chats. Layout
 * resets never touch it. Memory changes only once a write landed (docs/invariants.md, "Desktop host").
 */
export class ChatListsStore {
  private readonly filePath: string;
  private readonly log: Log;
  private readonly events: ChatListsStoreEvents;
  private projects: Projects = new Map<string, ProjectChatLists>();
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
    return this.projects.get(projectKey) ?? EMPTY_LISTS;
  }

  /** The project's worktree group order; the project becomes the newest, and the oldest past MAX_CHAT_LISTS_PROJECTS goes. */
  setWorktreeOrder(projectKey: string, order: readonly string[]): Promise<void> {
    if (order.length > MAX_WORKTREE_ORDER || !order.every(isId) || new Set(order).size !== order.length) return Promise.reject(new Error('Malformed worktree order'));
    return this.change((projects) => ({ next: withNewest(projects, projectKey, (current) => ({ ...current, worktreeOrder: [...order] })), result: undefined }));
  }

  /** Stars the chat in the project, last, or unstars it; false: a star past MAX_STARRED_CHATS, which changes nothing. */
  setStarred(projectKey: string, chatId: string, starred: boolean): Promise<boolean> {
    if (!isId(chatId)) return Promise.reject(new Error('Malformed chat id'));
    return this.change((projects) => {
      const current = projects.get(projectKey)?.starred ?? [];
      if (current.includes(chatId) === starred) return { result: true };
      if (starred && current.length >= MAX_STARRED_CHATS) return { result: false };
      const next = withNewest(projects, projectKey, (lists) => ({ ...lists, starred: starred ? [...lists.starred, chatId] : lists.starred.filter((id) => id !== chatId) }));
      return { next, result: true };
    });
  }

  /** Moves a starred chat to toIndex among the project's starred chats; false, changing nothing, for one it has not starred or an index past them. */
  moveStarred(projectKey: string, chatId: string, toIndex: number): Promise<boolean> {
    return this.change((projects) => {
      const current = projects.get(projectKey)?.starred ?? [];
      if (!current.includes(chatId) || !Number.isInteger(toIndex) || toIndex < 0 || toIndex >= current.length) return { result: false };
      if (current.indexOf(chatId) === toIndex) return { result: true };
      const next = withNewest(projects, projectKey, (lists) => {
        const others = lists.starred.filter((id) => id !== chatId);
        return { ...lists, starred: [...others.slice(0, toIndex), chatId, ...others.slice(toIndex)] };
      });
      return { next, result: true };
    });
  }

  /** Unstars a deleted chat in every project; false when none had starred it. */
  forgetChat(chatId: string): Promise<boolean> {
    return this.change((projects) => {
      if (![...projects.values()].some((lists) => lists.starred.includes(chatId))) return { result: false };
      return { next: new Map([...projects].map(([key, lists]) => [key, { ...lists, starred: lists.starred.filter((id) => id !== chatId) }])), result: true };
    });
  }

  /** Unstars the project's chats that `kept` refuses, as a complete list of its chats lacks them; false when every star stays. */
  pruneStarred(projectKey: string, kept: (chatId: string) => boolean): Promise<boolean> {
    return this.change((projects) => {
      if ((projects.get(projectKey)?.starred ?? []).every(kept)) return { result: false };
      return { next: new Map([...projects].map(([key, each]) => [key, key === projectKey ? { ...each, starred: each.starred.filter(kept) } : each])), result: true };
    });
  }

  /**
   * A relocated project's lists move to its new key. On a key that has lists, which a project listed there earlier left, each
   * list is the moving project's first, then the other's ids it lacks, within the bounds. A second call changes nothing.
   */
  relocateProject(fromKey: string, toKey: string): Promise<void> {
    return this.change((projects) => {
      const moving = projects.get(fromKey);
      if (fromKey === toKey || moving === undefined) return { result: undefined };
      const landed = projects.get(toKey) ?? EMPTY_LISTS;
      const merged: ProjectChatLists = {
        worktreeOrder: [...new Set([...moving.worktreeOrder, ...landed.worktreeOrder])].slice(0, MAX_WORKTREE_ORDER),
        starred: [...new Set([...moving.starred, ...landed.starred])].slice(0, MAX_STARRED_CHATS),
      };
      const next = new Map([...projects].flatMap(([key, lists]): Array<[string, ProjectChatLists]> => {
        if (key === toKey) return [];
        return [[key === fromKey ? toKey : key, key === fromKey ? merged : lists]];
      }));
      return { next, result: undefined };
    });
  }

  /** Drops the lists of every project `removed` names: a removed project, or the projects of a forgotten host. */
  forgetProjects(removed: (projectKey: string) => boolean): Promise<void> {
    return this.change((projects) => {
      if (![...projects.keys()].some(removed)) return { result: undefined };
      return { next: new Map([...projects].filter(([key]) => !removed(key))), result: undefined };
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
    let parsed: Map<string, ProjectChatLists>;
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
    this.projects = parsed;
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
  private change<T>(decide: (projects: Projects) => Decision<T>): Promise<T> {
    const run = async (): Promise<T> => {
      await this.loaded;
      if (this.readError !== undefined) {
        await this.load();
        if (this.readError !== undefined) throw new Error(`${this.filePath} could not be read, so it is not changed: ${this.readError.message}`);
        this.events.recovered();
      }
      const { next, result } = decide(this.projects);
      if (next === undefined) return result;
      // fromEntries defines each key, so a "__proto__" project key stays an entry and never sets the prototype
      await writeJsonConfig(this.filePath, () => `${JSON.stringify({ projects: Object.fromEntries(next) }, null, 2)}\n`);
      this.projects = new Map(next);
      return result;
    };
    const step = this.queue.then(run, run);
    this.queue = step.catch(() => undefined);
    return step;
  }
}

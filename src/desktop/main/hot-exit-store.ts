import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { renameWithRetry, withRetry } from '../../core/config/json-config-write';
import { settlePending } from '../../shared/settle-pending';

// VS Code backs a dirty buffer up a second after its last change (workingCopyBackupTracker).
export const HOT_EXIT_DELAY_MS = 1000;
// how long a listing reads an entry again while another process (antivirus, an indexer) holds it
const READ_RETRY_BUDGET_MS = 1_000;
const TRANSIENT_READ_CODES: ReadonlySet<string> = new Set(['EBUSY', 'EPERM', 'EACCES']);

/** An entry's content, made when its write runs; a throw fails the write. */
export type HotExitContent = () => string | Promise<string>;

/** An entry a listing read: its text, or undefined when it is not a regular file or is past the bound. */
export interface HotExitEntry {
  readonly name: string;
  readonly text: string | undefined;
}

// a write, or a removal when content is undefined
interface Change {
  readonly content: HotExitContent | undefined;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const codeOf = (err: unknown): string | undefined => (err as NodeJS.ErrnoException | undefined)?.code;

/**
 * Hot exit (VS Code's working copy backups): one file per entry in one folder, each written a while after its last change through a
 * temp file renamed into place, so a crash leaves the old file or the new one, never a torn one. An entry's writes and removals run
 * in order, and a change that fails waits for the next flush unless a later one replaced it.
 */
export class HotExitStore {
  private readonly dir: string;
  private readonly log: (line: string) => void;
  private readonly tag: string;
  private readonly delayMs: number;
  // changes no chain took yet: waiting out the delay, or failed and waiting for the next flush
  private readonly pending = new Map<string, { readonly change: Change; readonly timer: NodeJS.Timeout | undefined }>();
  // the change each entry's chain took last, until it settles
  private readonly running = new Map<string, Change>();
  private readonly chains = new Map<string, Promise<boolean>>();
  // entries whose last change did not land
  private readonly failed = new Set<string>();
  // entries the listing could not read, which may hold the user's work, so this run never writes or removes them
  private readonly unreadable = new Set<string>();
  // the listing could not read the folder, so this run writes nothing there
  private unlisted = false;

  constructor(dir: string, log: (line: string) => void, tag: string, delayMs: number = HOT_EXIT_DELAY_MS) {
    this.dir = dir;
    this.log = log;
    this.tag = tag;
    this.delayMs = delayMs;
  }

  /** Whether the listing read the folder and every entry in it. */
  get complete(): boolean {
    return !this.unlisted && this.unreadable.size === 0;
  }

  /** The entry changed: written delayMs after its last change, or at once when `now`. */
  changed(name: string, content: HotExitContent, now = false): void {
    if (now) {
      void this.write(name, content);
      return;
    }
    if (!this.take(name)) return;
    const change = { content };
    const timer = setTimeout(() => {
      this.pending.delete(name);
      void this.run(name, change);
    }, this.delayMs);
    this.pending.set(name, { change, timer });
  }

  /** Written at once; resolves whether it landed. */
  write(name: string, content: HotExitContent): Promise<boolean> {
    return this.take(name) ? this.run(name, { content }) : Promise.resolve(false);
  }

  remove(name: string): void {
    if (this.take(name)) void this.run(name, { content: undefined });
  }

  /**
   * Runs the waiting changes now, one entry's or every one, and resolves once they and any queued meanwhile settled: whether the last
   * change of that entry, or of every entry, landed.
   */
  async flush(name?: string): Promise<boolean> {
    for (const [key, { change, timer }] of [...this.pending]) {
      if (name !== undefined && key !== name) continue;
      clearTimeout(timer);
      this.pending.delete(key);
      void this.run(key, change);
    }
    await settlePending(() => (name === undefined ? this.chains.values() : [this.chains.get(name)].filter((chain) => chain !== undefined)));
    return name === undefined ? this.failed.size === 0 : !this.failed.has(name);
  }

  /**
   * The entries' names, at launch before any write, once the temp files a crash left are removed; none when the folder cannot be read,
   * and then nothing is written there this run.
   */
  async names(isEntry: (name: string) => boolean): Promise<string[]> {
    let names: string[];
    try {
      names = await fs.readdir(this.dir);
    } catch (err) {
      if (codeOf(err) === 'ENOENT') return [];
      this.unlisted = true;
      this.log(`[${this.tag}] could not list ${this.dir}, so nothing is written there this run: ${errorText(err)}`);
      return [];
    }
    const entries: string[] = [];
    for (const name of names) {
      // a write a crash cut short; the entry it would have replaced is still whole
      if (name.endsWith('.tmp')) await fs.rm(path.join(this.dir, name), { force: true }).catch((err: unknown) => this.log(`[${this.tag}] could not remove ${name}: ${errorText(err)}`));
      else if (isEntry(name)) entries.push(name);
    }
    return entries;
  }

  /** Every entry `names` lists that could be read; one that could not is logged, and this run never writes or removes it. */
  async list(isEntry: (name: string) => boolean, maxBytes: number): Promise<HotExitEntry[]> {
    const entries: HotExitEntry[] = [];
    for (const name of await this.names(isEntry)) {
      try {
        entries.push({ name, text: await this.readFile(name, maxBytes) });
      } catch (err) {
        if (codeOf(err) === 'ENOENT') continue;
        this.unreadable.add(name);
        this.log(`[${this.tag}] skipping ${name}, which could not be read, and keeping it as it is this run: ${errorText(err)}`);
      }
    }
    return entries;
  }

  /** The entry's latest content: a change not landed yet, else its file; undefined when it has none or the file cannot be read (logged). */
  async read(name: string, maxBytes: number): Promise<string | undefined> {
    const change = this.pending.get(name)?.change ?? this.running.get(name);
    if (change) return change.content?.();
    try {
      return await this.readFile(name, maxBytes);
    } catch (err) {
      if (codeOf(err) !== 'ENOENT') this.log(`[${this.tag}] could not read ${name}: ${errorText(err)}`);
      return undefined;
    }
  }

  // Clears the entry's waiting change; false, failing the change, for an entry this run does not write.
  private take(name: string): boolean {
    clearTimeout(this.pending.get(name)?.timer);
    this.pending.delete(name);
    if (!this.unlisted && !this.unreadable.has(name)) return true;
    this.failed.add(name);
    return false;
  }

  // One entry's changes run in order, so a removal never lands before a write it follows; resolves whether this one landed.
  private run(name: string, change: Change): Promise<boolean> {
    this.running.set(name, change);
    const content = change.content;
    const step = content === undefined ? () => fs.rm(path.join(this.dir, name), { force: true }) : () => this.replace(name, content);
    const next: Promise<boolean> = (this.chains.get(name) ?? Promise.resolve(true))
      .then(step)
      .then(() => true, (err: unknown) => {
        this.log(`[${this.tag}] ${name}: ${errorText(err)}`);
        return false;
      })
      .then((landed) => {
        if (landed) this.failed.delete(name);
        else this.failed.add(name);
        if (this.running.get(name) === change) {
          this.running.delete(name);
          if (!landed && !this.pending.has(name)) this.pending.set(name, { change, timer: undefined });
        }
        if (this.chains.get(name) === next) this.chains.delete(name);
        return landed;
      });
    this.chains.set(name, next);
    return next;
  }

  private async replace(name: string, content: HotExitContent): Promise<void> {
    const text = await content();
    await fs.mkdir(this.dir, { recursive: true });
    const temp = path.join(this.dir, `${name}.${randomBytes(6).toString('hex')}.tmp`);
    const handle = await fs.open(temp, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(text, 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      await renameWithRetry(temp, path.join(this.dir, name));
    } catch (err) {
      await fs.rm(temp, { force: true }).catch((rmErr: unknown) => this.log(`[${this.tag}] could not remove ${path.basename(temp)}: ${errorText(rmErr)}`));
      throw err;
    }
  }

  // lstat, so a link is never followed; tried again while another process holds the file
  private readFile(name: string, maxBytes: number): Promise<string | undefined> {
    const file = path.join(this.dir, name);
    return withRetry(async () => {
      const stat = await fs.lstat(file);
      return stat.isFile() && stat.size <= maxBytes ? fs.readFile(file, 'utf8') : undefined;
    }, (err) => err.code !== undefined && TRANSIENT_READ_CODES.has(err.code), { budgetMs: READ_RETRY_BUDGET_MS });
  }
}

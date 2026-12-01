import * as fs from 'fs';
import * as path from 'path';
import { stripBom } from '../../config/bom';
import { checkConfigPathSync, noticeRefusedConfigRead, type ConfigNotices } from '../../config/local-config-path';
import { log } from '../../logger';
import { DAMOCLES_HOME_DIR } from '../../paths';
import { hookEntrySchema, type ConfiguredHook, type HookEntry } from './types';
import type { HookScope } from '../../../shared/types/wind-down';
import type { Disposable } from '../../../platform/disposable';
import type { TrustService } from '../../../platform/trust-service';
import type { FileWatcher, FileWatcherFactory } from '../../../platform/file-watcher';

const RELOAD_DEBOUNCE_MS = 300;
const HOOKS_FILE = 'hooks.json';

/** The user hooks file, which every chat reads. */
export function userHooksPath(): string {
  return path.join(DAMOCLES_HOME_DIR, HOOKS_FILE);
}

/** A folder's hooks file, read only while the folder is trusted. */
export function projectHooksPath(workspaceRoot: string): string {
  return path.join(workspaceRoot, '.damocles', HOOKS_FILE);
}

/**
 * Strip `//` line and slash-star block comments so `hooks.json` can be authored as JSONC (FR-15). A small
 * state machine that ignores comment markers inside string literals; newlines from line comments are
 * preserved so a post-strip parse error still points at the right line.
 */
export function stripJsonComments(text: string): string {
  let out = '';
  let inString = false;
  let inLine = false;
  let inBlock = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (ch === '\n') {
        inLine = false;
        out += ch;
      }
      continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      inLine = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlock = true;
      i++;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Parse + validate one `hooks.json`. Missing → `{}`; malformed → logged once and `{}`; invalid entries
 *  are dropped individually so the rest of the file still loads (US-001). One that links off its scope root's share
 *  (baseFolder) is not read → `{}`, told through notifications. */
export function parseHooksFile(filePath: string, baseFolder: string, notifications?: ConfigNotices): Record<string, HookEntry[]> {
  let raw: string;
  try {
    // eslint-disable-next-line damocles/no-sync -- the hooks file is read synchronously already, right after this check
    if (checkConfigPathSync(baseFolder, filePath) !== 'ok') {
      log('[Hooks] %s links to a network share or WSL path (ignored)', filePath);
      noticeRefusedConfigRead(filePath, notifications);
      return {};
    }
    raw = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(stripBom(raw)));
  } catch (err) {
    log('[Hooks] failed to parse %s (ignored): %O', filePath, err);
    return {};
  }
  const hooks = (parsed as { hooks?: unknown } | null)?.hooks;
  if (!hooks || typeof hooks !== 'object') return {};

  const result: Record<string, HookEntry[]> = {};
  for (const [eventKey, rawEntries] of Object.entries(hooks as Record<string, unknown>)) {
    if (!Array.isArray(rawEntries)) {
      log('[Hooks] %s: "%s" is not an array — skipped', filePath, eventKey);
      continue;
    }
    const valid: HookEntry[] = [];
    for (const entry of rawEntries) {
      const res = hookEntrySchema.safeParse(entry);
      if (res.success) valid.push(res.data);
      else log('[Hooks] %s: dropped invalid "%s" entry: %s', filePath, eventKey, res.error.message);
    }
    if (valid.length > 0) result[eventKey] = valid;
  }
  return result;
}

function scoped(entries: Record<string, HookEntry[]>, scope: HookScope): Record<string, ConfiguredHook[]> {
  return Object.fromEntries(Object.entries(entries).map(([eventKey, list]) => [eventKey, list.map((entry) => ({ ...entry, scope }))]));
}

/**
 * Loads, validates, watches, and trust-gates the global (`~/.damocles/hooks.json`) and project
 * (`<ws>/.damocles/hooks.json`) hook configs. Global is always honored; the project file is exposed only
 * while its folder is trusted (re-evaluated live). Both files hot-reload on a 300 ms debounce.
 * Disposable: tears down both watchers and the trust listener.
 */
export class HooksConfigService {
  private globalEntries: Record<string, ConfiguredHook[]> = {};
  private projectEntries: Record<string, ConfiguredHook[]> = {};
  private readonly watchers: FileWatcher[] = [];
  private trustListener: Disposable | undefined;
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly workspaceRoot: string | undefined;
  private readonly trust: TrustService;
  private readonly fileWatchers: FileWatcherFactory;
  private readonly notifications: ConfigNotices | undefined;

  constructor(workspaceRoot: string | undefined, trust: TrustService, fileWatchers: FileWatcherFactory, notifications?: ConfigNotices) {
    this.workspaceRoot = workspaceRoot;
    this.trust = trust;
    this.fileWatchers = fileWatchers;
    this.notifications = notifications;
    this.loadAll();
    this.setupWatchers();
    this.trustListener = trust.onDidChangeTrust(() => this.loadAll());
  }

  private projectTrusted(): boolean {
    return this.workspaceRoot !== undefined && this.trust.isTrusted(this.workspaceRoot);
  }

  private globalPath(): string {
    return userHooksPath();
  }

  private loadAll(): void {
    this.globalEntries = scoped(parseHooksFile(this.globalPath(), DAMOCLES_HOME_DIR, this.notifications), 'user');
    this.projectEntries = this.workspaceRoot ? scoped(parseHooksFile(projectHooksPath(this.workspaceRoot), this.workspaceRoot, this.notifications), 'project') : {};
  }

  private setupWatchers(): void {
    const reload = () => this.scheduleReload();
    const globalWatcher = this.fileWatchers.watch(DAMOCLES_HOME_DIR, HOOKS_FILE);
    globalWatcher.onDidCreate(reload);
    globalWatcher.onDidChange(reload);
    globalWatcher.onDidDelete(reload);
    this.watchers.push(globalWatcher);

    if (this.workspaceRoot) {
      // based at the project, so the watcher factory judges a link at .damocles by the network rule (D10)
      const relative = path.relative(this.workspaceRoot, projectHooksPath(this.workspaceRoot)).split(path.sep).join('/');
      const projectWatcher = this.fileWatchers.watch(this.workspaceRoot, relative);
      projectWatcher.onDidCreate(reload);
      projectWatcher.onDidChange(reload);
      projectWatcher.onDidDelete(reload);
      this.watchers.push(projectWatcher);
    }
  }

  private scheduleReload(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      this.loadAll();
    }, RELOAD_DEBOUNCE_MS);
  }

  /** The ordered entries for an event key: global first, then project (project only when trusted). */
  getEntries(eventKey: string): ConfiguredHook[] {
    const global = this.globalEntries[eventKey] ?? [];
    const project = this.projectTrusted() ? this.projectEntries[eventKey] ?? [] : [];
    return [...global, ...project];
  }

  /** Whether any hook (after trust gating) is configured for an event key — the FR-14 zero-cost guard. */
  hasEntries(eventKey: string): boolean {
    if (this.globalEntries[eventKey]?.length) return true;
    return this.projectTrusted() && !!this.projectEntries[eventKey]?.length;
  }

  dispose(): void {
    if (this.reloadTimer) clearTimeout(this.reloadTimer);
    this.reloadTimer = undefined;
    for (const watcher of this.watchers) watcher.dispose();
    this.watchers.length = 0;
    this.trustListener?.dispose();
    this.trustListener = undefined;
  }
}

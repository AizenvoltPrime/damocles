import * as path from 'node:path';
import { isAbsoluteFolderKey } from '../../../shared/project-location';
import { isRelativeFilePath } from '../../../shared/relative-path';
import type { SettingsFileScope } from '../../../shared/types/messages';
import { MAX_ID_LENGTH, MAX_RELATIVE_PATH_LENGTH } from '../../preload/shell-channels';
import type { DiskState, TextEncoding } from '../../workspace/search/types';
import { HOT_EXIT_DELAY_MS, HotExitStore } from '../hot-exit-store';
import { savedText, type Backups, type TextDocument } from './document-service';

export const BACKUP_DIR = 'backups';
const BACKUP_VERSION = 1;
// Backup ids are main's randomUUIDs; a file named otherwise is not a backup.
const BACKUP_FILE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.json$/;
// A DiskState's: empty for a missing file and for a version no file equals (DocumentService.edit).
const SHA256 = /^(?:[0-9a-f]{64})?$/;
// A backup file holds at most a document's text as JSON, escapes included.
const MAX_BACKUP_FILE_BYTES: number = 64 * 1024 * 1024;

export interface BackupRecord {
  readonly backupId: string;
  readonly name: string;
  readonly languageId: string;
  readonly encoding: TextEncoding;
  readonly bom: boolean;
  readonly eol: '\n' | '\r\n';
  readonly text: string;
  // where the buffer belongs: a project file, a settings file, or nothing (untitled)
  readonly target:
    | { readonly kind: 'project'; readonly projectKey: string; readonly relativePath: string }
    // path: the file the buffer was opened from; a restore that finds the scope naming another file drops it
    | { readonly kind: 'settings'; readonly scope: SettingsFileScope; readonly path: string }
    // a host's own settings file, by its authority key and its path on that host
    | { readonly kind: 'hostSettings'; readonly authority: string; readonly path: string }
    // a file outside every project on authority (local included), by its realpath there
    | { readonly kind: 'outside'; readonly authority: string; readonly path: string }
    | { readonly kind: 'untitled' }
    // an untitled Search Editor, text in the .code-search form; projectKey is resolved again against the open projects on restore
    | { readonly kind: 'searchEditor'; readonly projectKey?: string };
  // the disk version the text was edited from; absent for a buffer with no file, and unknown in a record that names none (an older build's)
  readonly base?: DiskState;
}

type Log = (line: string) => void;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function field(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isBoundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

// An absolute path in either OS's rules, since a host's may be another OS than this computer's.
function isHostPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_RELATIVE_PATH_LENGTH && isAbsoluteFolderKey(value) && !value.includes('\0');
}

function parseTarget(raw: unknown): BackupRecord['target'] | undefined {
  if (!isRecord(raw)) return undefined;
  const kind = field(raw, 'kind');
  if (kind === 'untitled') return { kind };
  if (kind === 'searchEditor') {
    const projectKey = field(raw, 'projectKey');
    if (projectKey === undefined) return { kind };
    return isBoundedText(projectKey, MAX_ID_LENGTH) ? { kind, projectKey } : undefined;
  }
  if (kind === 'settings') {
    const scope = field(raw, 'scope');
    const filePath = field(raw, 'path');
    if (scope !== 'user' && scope !== 'project' && scope !== 'local') return undefined;
    return typeof filePath === 'string' && filePath.length <= MAX_RELATIVE_PATH_LENGTH && path.isAbsolute(filePath) && !filePath.includes('\0') ? { kind, scope, path: filePath } : undefined;
  }
  if (kind === 'hostSettings') {
    const authority = field(raw, 'authority');
    const filePath = field(raw, 'path');
    return isBoundedText(authority, MAX_ID_LENGTH) && isHostPath(filePath) ? { kind, authority, path: filePath } : undefined;
  }
  if (kind === 'outside') {
    const authority = field(raw, 'authority');
    const filePath = field(raw, 'path');
    return isBoundedText(authority, MAX_ID_LENGTH) && isHostPath(filePath) ? { kind, authority, path: filePath } : undefined;
  }
  if (kind !== 'project') return undefined;
  const projectKey = field(raw, 'projectKey');
  const relativePath = field(raw, 'relativePath');
  return isBoundedText(projectKey, MAX_ID_LENGTH) && isRelativeFilePath(relativePath) ? { kind, projectKey, relativePath } : undefined;
}

function parseBase(raw: unknown): DiskState | undefined {
  if (!isRecord(raw)) return undefined;
  const exists = field(raw, 'exists');
  const mtimeMs = field(raw, 'mtimeMs');
  const size = field(raw, 'size');
  const sha256 = field(raw, 'sha256');
  if (typeof exists !== 'boolean' || typeof mtimeMs !== 'number' || typeof size !== 'number' || typeof sha256 !== 'string' || !SHA256.test(sha256)) return undefined;
  return { exists, mtimeMs, size, sha256 };
}

/** A backup file's record, or undefined when a field is missing, of the wrong type or out of range; a malformed base only reads as unknown, so the text comes back. */
export function parseBackup(text: string, backupId: string): BackupRecord | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(raw) || field(raw, 'version') !== BACKUP_VERSION || field(raw, 'backupId') !== backupId) return undefined;
  const name = field(raw, 'name');
  const languageId = field(raw, 'languageId');
  const encoding = field(raw, 'encoding');
  const bom = field(raw, 'bom');
  const eol = field(raw, 'eol');
  const body = field(raw, 'text');
  const target = parseTarget(field(raw, 'target'));
  if (!isBoundedText(name, 255) || !isBoundedText(languageId, 64)) return undefined;
  if (encoding !== 'utf8' && encoding !== 'utf16le' && encoding !== 'utf16be') return undefined;
  if (typeof bom !== 'boolean' || (eol !== '\n' && eol !== '\r\n') || typeof body !== 'string' || !target) return undefined;
  const base = parseBase(field(raw, 'base'));
  return { backupId, name, languageId, encoding, bom, eol, text: body, target, ...(base ? { base } : {}) };
}

function targetOf(document: TextDocument): BackupRecord['target'] | undefined {
  if (document.untitled && document.searchEditor) {
    const projectKey = document.searchEditor.projectKey;
    return projectKey === undefined ? { kind: 'searchEditor' } : { kind: 'searchEditor', projectKey };
  }
  if (document.untitled) return { kind: 'untitled' };
  if (document.settingsScope !== undefined && document.location) return { kind: 'settings', scope: document.settingsScope, path: document.location.path };
  const location = document.location;
  if (location?.outside === 'settings' && location.host !== undefined) return { kind: 'hostSettings', authority: location.host, path: location.path };
  if (location?.outside === 'path') return { kind: 'outside', authority: location.host ?? 'local', path: location.path };
  if (location?.projectKey !== undefined && location.relativePath !== undefined) {
    return { kind: 'project', projectKey: location.projectKey, relativePath: location.relativePath };
  }
  return undefined;
}

function baseOf(document: TextDocument): DiskState | undefined {
  if (document.untitled) return undefined;
  return document.awaitingHost ? document.awaitingHost.base : document.disk;
}

// The backup file, made when its write runs, so a burst of edits is serialized once.
function backupText(document: TextDocument): string {
  const target = targetOf(document);
  if (!target) throw new Error('the buffer has no place to restore to');
  return JSON.stringify({
    version: BACKUP_VERSION,
    backupId: document.backupId,
    name: document.name,
    languageId: document.languageId,
    encoding: document.encoding,
    bom: document.bom,
    eol: document.eol,
    text: savedText(document),
    target,
    base: baseOf(document),
  });
}

const fileOf = (backupId: string): string => `${backupId}.json`;

/**
 * Hot exit: each dirty buffer is written to `<userData>/backups/<backupId>.json` a second after its last change,
 * through a temp file renamed into place, so a crash leaves the old backup or the new one, never a torn one.
 */
export class BackupStore implements Backups {
  private readonly store: HotExitStore;
  private readonly log: Log;

  constructor(userDataDir: string, log: Log, delayMs: number = HOT_EXIT_DELAY_MS) {
    this.store = new HotExitStore(path.join(userDataDir, BACKUP_DIR), log, 'backups', delayMs);
    this.log = log;
  }

  changed(document: TextDocument, now = false): void {
    if (targetOf(document)) this.store.changed(fileOf(document.backupId), () => backupText(document), now);
  }

  // Resolves whether the backup landed; a document with no place to restore to has none.
  writeNow(document: TextDocument): Promise<boolean> {
    return targetOf(document) ? this.store.write(fileOf(document.backupId), () => backupText(document)) : Promise.resolve(false);
  }

  remove(backupId: string): void {
    this.store.remove(fileOf(backupId));
  }

  /** Writes every pending backup now, a failed one again, and settles once every write and removal, one queued meanwhile included, has settled; quit awaits it. */
  async flush(): Promise<void> {
    await this.store.flush();
  }

  /** Every readable backup, at launch before any write; a malformed file is logged and left alone, as is one that could not be read. */
  async list(): Promise<BackupRecord[]> {
    const records: BackupRecord[] = [];
    for (const { name, text } of await this.store.list((name) => BACKUP_FILE.test(name), MAX_BACKUP_FILE_BYTES)) {
      const record = text === undefined ? undefined : parseBackup(text, BACKUP_FILE.exec(name)?.[1] ?? '');
      if (record) records.push(record);
      else this.log(text === undefined ? `[backups] ignoring ${name}: not a backup file` : `[backups] ignoring malformed ${name}`);
    }
    return records;
  }
}

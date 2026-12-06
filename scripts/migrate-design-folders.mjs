// @ts-check
// Moves every design from ~/.damocles/designs/<id>/ to the per-chat layout, designs/<chat id>/design/ (docs/design-mode.md
// "Moving designs to the per-chat layout"). Plain JavaScript on Node 18 built-ins: Debian 12 and Ubuntu 24.04 package Node 18,
// which cannot run TypeScript. Dry run by default; --apply backs up first; --restore <backup> undoes a run.
import { Buffer } from 'node:buffer';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import process from 'node:process';

/**
 * @typedef {{ oldId: string, newId: string, owner: string, rule: string, oldFolder: string, newFolder: string, oldState: string,
 *   newState: string, oldRepoId: string, newRepoId: string }} Design
 * @typedef {{ kind: 'rewrite', file: string, how: 'json' | 'jsonl', before: string, after: string, changes: number }} RewriteStep
 * @typedef {{ kind: 'folder-json', file: string, folder: string, before: string, after: string }} FolderJsonStep
 * @typedef {{ kind: 'mkdir', dir: string }} MkdirStep
 * @typedef {{ kind: 'move', from: string, to: string }} MoveStep
 * @typedef {{ kind: 'delete', file: string, sha256: string }} DeleteStep
 * @typedef {RewriteStep | FolderJsonStep | MkdirStep | MoveStep | DeleteStep} Step
 * @typedef {{ home: string, userData: string, damocles: string, designs: string, stateRoot: string, sessions: string,
 *   repos: string, backups: string }} Roots
 * @typedef {{ ids: Map<string, string>, repos: Map<string, string>, paths: Array<{ from: string, to: string, pattern: RegExp }> }} Rewrites
 * @typedef {{ version: 1, home: string, userData: string, platform: string, designs: Design[], skipped: string[], copies: string[],
 *   steps: Step[] }} Plan
 * @typedef {{ before: string, after: string | undefined }} Rebacked the sha256 a step found in place of its planned one, and what
 *   its rewrite of those bytes wrote (none for a delete)
 */

// Each constant mirrors the core value its comment names.
// session-store/session-lease.ts SESSION_LEASE_STALE_MS, page-folders/folder-lock.ts LOCK_STALE_MS, daemon/lock-timing.ts LOCK_STALE_MS
const LOCK_STALE_MS = 20_000;
// pi-session/checkpoints/lock.ts STALE_LOCK_MS
const CHECKPOINT_LOCK_STALE_MS = 30_000;
// src/shared/page-folder-id.ts
const PAGE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const MAX_PAGE_FOLDER_ID_CHARS = 101;
// src/shared/design-paths.ts OWN_DESIGN_NAME
const OWN_DESIGN_NAME = 'design';
// src/shared/agent-path-id.ts SAFE_ID and src/shared/relative-path.ts WIN32_RESERVED_NAME
const SAFE_ID = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const WIN32_RESERVED_NAME = /^(con|prn|aux|clock\$|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
// The old layout's ids: a design is planFileStem's `<slug>-<sha256(parent session id)[0:8]>`, a fork
// `<base>-f<sha256(fork session id)[0:8]>`. The two never overlap: a slug never ends in `-` before the hash.
const FORK_SUFFIX = /-f([0-9a-f]{8})$/;
const PLAIN_SUFFIX = /-([0-9a-f]{8})$/;
// session-store/constants.ts DAMOCLES_DESIGN_ENTRY and DAMOCLES_DESIGN_LINK_ENTRY
const ROLE_ENTRY = 'damocles.design';
const LINK_ENTRY = 'damocles.design-link';
// shared/tool-names.ts TOOL_EXIT_PLAN_MODE and shared/types/design.ts DESIGN_VERSION_DETAIL_KEY
const EXIT_PLAN_MODE = 'ExitPlanMode';
const STAMP_KEY = 'designVersion';
const BACKUP_PREFIX = 'migrate-design-folders-';
// Owner only, as core makes a design state folder (page-folders/folder-lock.ts) and since a backup holds chat transcripts.
const PRIVATE_DIR = 0o700;
const RENAME_RETRIES = 5;

const EXIT_FAILED = 1;
const EXIT_USAGE = 2;
const EXIT_RUNNING = 3;
const EXIT_SKIPPED = 4;
const USAGE = 'usage: node migrate-design-folders.mjs [--apply | --restore <backup folder>] [--home <user home> --user-data <app data folder>]';

const win32 = process.platform === 'win32';

/** @param {string} line */
const out = (line) => process.stdout.write(`${line}\n`);

class UsageError extends Error {}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);

/** @param {unknown} err */
const codeOf = (err) => (isRecord(err) && typeof err['code'] === 'string' ? err['code'] : undefined);

/** @param {Buffer | string} data */
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** core's folderKey (workspace-folders/folder-key.ts): resolved, case-folded only on win32. @param {string} p */
const folderKey = (p) => (win32 ? path.resolve(p).toLowerCase() : path.resolve(p));

/** core's folderIdFor (pi-session/checkpoints/folder-id.ts) with no relocation generation. @param {string} folder */
const repoIdOf = (folder) => sha256(folderKey(folder)).slice(0, 16);

/** core's pageFolderId (src/shared/page-folder-id.ts). @param {string} chatId @param {string} name */
function pageFolderId(chatId, name) {
  const id = `${chatId}.${name}`;
  const chatOk = SAFE_ID.test(chatId) && !chatId.includes('.') && !WIN32_RESERVED_NAME.test(chatId);
  const nameOk = PAGE_NAME.test(name) && !WIN32_RESERVED_NAME.test(name);
  return chatOk && nameOk && id.length <= MAX_PAGE_FOLDER_ID_CHARS ? id : undefined;
}

/** core's isDesignFolderId. @param {string} id */
function isPageFolderId(id) {
  const dot = id.indexOf('.');
  return dot > 0 && pageFolderId(id.slice(0, dot), id.slice(dot + 1)) === id;
}

/** @param {string} inner @param {string} outer */
function within(inner, outer) {
  const a = folderKey(inner);
  const b = folderKey(outer);
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

/** @param {string} text @returns {unknown} undefined when the text is not JSON */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
}

/** @param {string} file @returns {fs.Stats | undefined} */
function lstatOrNone(file) {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return undefined;
    throw err;
  }
}

/** @param {string} dir @returns {fs.Dirent[]} */
function readdirOrNone(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return [];
    throw err;
  }
}

/** Regular files below `dir`; symlinks are never followed. @param {string} dir @param {(file: string) => boolean} keep @returns {string[]} */
function filesUnder(dir, keep) {
  return readdirOrNone(dir).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return filesUnder(full, keep);
    return entry.isFile() && keep(full) ? [full] : [];
  });
}

/** @param {number} ms */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Antivirus and indexers hold files briefly on Windows: EPERM and EBUSY retry with backoff, then stop naming the path. @param {string} from @param {string} to */
function rename(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      const code = codeOf(err);
      if (!win32 || (code !== 'EPERM' && code !== 'EBUSY')) throw err;
      if (attempt === RENAME_RETRIES) throw new Error(`renaming ${from} to ${to} still fails with ${code} after ${RENAME_RETRIES} retries; close what holds it and run again`);
      sleep(100 * 2 ** attempt);
    }
  }
}

/** @param {number} pid */
function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to another user, or is elevated.
    if (codeOf(err) === 'EPERM') return true;
    if (codeOf(err) === 'ESRCH') return false;
    throw err;
  }
}

/** Milliseconds since `file` was modified; undefined when it does not exist. @param {string} file */
function ageOf(file) {
  const stat = lstatOrNone(file);
  return stat && Date.now() - stat.mtimeMs;
}

/** @param {string} file @param {number} staleMs @param {string} what @returns {string[]} */
function freshLock(file, staleMs, what) {
  const age = ageOf(file);
  return age !== undefined && age < staleMs ? [`${what}: ${file} touched ${Math.round(age)} ms ago`] : [];
}

/** @param {string} dir @param {string} suffix */
const childrenEndingWith = (dir, suffix) => readdirOrNone(dir).filter((entry) => entry.name.endsWith(suffix)).map((entry) => path.join(dir, entry.name));

/** Chromium's instance lock in user data. @param {string} userData @returns {string[]} */
function desktopAppRunning(userData) {
  if (win32) {
    // Chromium holds `lockfile` with read sharing only (measured): a read-only open succeeds, a read-write one fails EBUSY.
    const file = path.join(userData, 'lockfile');
    try {
      fs.closeSync(fs.openSync(file, 'r+'));
      return [];
    } catch (err) {
      const code = codeOf(err);
      if (code === 'ENOENT') return [];
      return [code === 'EBUSY' ? `desktop app: ${file} is held (EBUSY)` : `desktop app: ${file} cannot be judged (${code ?? String(err)})`];
    }
  }
  const file = path.join(userData, 'SingletonLock');
  if (!lstatOrNone(file)) return [];
  let target;
  try {
    target = fs.readlinkSync(file);
  } catch (err) {
    return [`desktop app: ${file} cannot be judged (${codeOf(err) ?? String(err)})`];
  }
  const match = /^(.+)-([1-9]\d*)$/.exec(target);
  if (!match) return [`desktop app: ${file} names ${target}, which cannot be judged`];
  // Chromium itself refuses a profile that another computer's instance names.
  if (match[1] !== os.hostname()) return [`desktop app: ${file} names ${target}, an instance on another computer`];
  return pidAlive(Number(match[2])) ? [`desktop app: ${file} names ${target}, which runs`] : [];
}

/** Damocles servers whose run folder is in this home. @param {Roots} roots @returns {string[]} */
function serversRunning(roots) {
  const serverDir = path.join(roots.damocles, 'server');
  return readdirOrNone(serverDir).filter((entry) => entry.isDirectory() && entry.name.startsWith('run-')).flatMap((entry) => {
    const runDir = path.join(serverDir, entry.name);
    const ownerFile = path.join(runDir, 'daemon.lock.owner');
    const lockAge = ageOf(path.join(runDir, 'daemon.lock'));
    const lockHeld = lockAge !== undefined && lockAge < LOCK_STALE_MS ? [`server: ${runDir} holds a lock touched ${Math.round(lockAge)} ms ago`] : [];
    const text = fs.existsSync(ownerFile) ? fs.readFileSync(ownerFile, 'utf8') : '';
    // daemon/singleton.ts writes `<hostname> <pid>\n` beside the lock.
    const owner = /^(\S+) ([1-9]\d*)\n$/.exec(text);
    if (!owner) return lockHeld;
    const pid = Number(owner[2]);
    if (owner[1] !== os.hostname()) return lockHeld.length === 0 ? [] : [`server: ${ownerFile} names pid ${pid} on ${owner[1]}, whose lock is fresh; end it there`];
    if (!pidAlive(pid)) return lockHeld;
    // A crashed server leaves its owner file, and its pid may now belong to another program.
    if (lockHeld.length === 0) return [`server: ${ownerFile} names pid ${pid}, which is alive, but the server lock is stale; check that pid ${pid} is a Damocles server before ending it, or delete ${ownerFile} if it is not`];
    // A server has no window, so taskkill without /F cannot end it (measured); /T is left out so its terminal host lives on.
    return [`server: ${ownerFile} names pid ${pid} on this host; end it with: ${win32 ? `taskkill /F /PID ${pid}` : `kill ${pid}`}`];
  });
}

/** Every sign that Damocles runs; empty when nothing does. @param {Roots} roots @param {readonly string[]} repoDirs */
function runningConditions(roots, repoDirs) {
  const leases = childrenEndingWith(path.join(roots.damocles, 'locks', 'sessions'), '.lock').flatMap((file) => freshLock(file, LOCK_STALE_MS, 'session lease'));
  const chatStateDirs = readdirOrNone(roots.designs).filter((entry) => entry.isDirectory()).map((entry) => path.join(roots.designs, entry.name, '.state'));
  // proper-lockfile with realpath false puts a state folder's lock beside it: `.state/<name>.lock`.
  const stateLocks = [roots.stateRoot, ...chatStateDirs].flatMap((dir) => childrenEndingWith(dir, '.lock')).flatMap((file) => freshLock(file, LOCK_STALE_MS, 'design state lock'));
  const repoLocks = repoDirs.flatMap((dir) => freshLock(path.join(dir, '.checkpoint-lock'), CHECKPOINT_LOCK_STALE_MS, 'checkpoint lock'));
  return [...leases, ...desktopAppRunning(roots.userData), ...serversRunning(roots), ...stateLocks, ...repoLocks];
}

/**
 * Matches old path `from` anywhere in a string, in either separator and any case on win32 (as folderKey folds), never as part
 * of a longer path: no name character before it, and a separator, quote, whitespace or the end after it.
 * @param {string} from
 */
function pathPattern(from) {
  const escape = (/** @type {string} */ part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const body = from.split(win32 ? /[\\/]/ : '/').map(escape).join(win32 ? '[\\\\/]' : '/');
  return new RegExp(`(?<![\\w.~-])${body}(?=[${win32 ? '\\\\/' : '/'}"'\`\\s]|$)`, win32 ? 'gi' : 'g');
}

/** `value` with every old folder or state path in it replaced, each in the separator style it was written in. @param {string} value @param {Rewrites['paths']} paths */
function movedPath(value, paths) {
  return paths.reduce((text, { pattern, to }) => text.replace(pattern, (match) => (win32 && match.includes('/') ? to.replace(/\\/g, '/') : to)), value);
}

/** Whether `value` starts with an old folder or state path, followed by a separator or the end. @param {string} value @param {Rewrites['paths']} paths */
function startsWithOldPath(value, paths) {
  return paths.some(({ from }) => {
    const head = value.slice(0, from.length);
    const same = win32 ? head.replace(/\//g, '\\').toLowerCase() === from.toLowerCase() : head === from;
    const next = value[from.length];
    return same && (next === undefined || next === '/' || (win32 && next === '\\'));
  });
}

/** A copy of `value` with every old design id, path and checkpoint repo id replaced, and how many were. @param {unknown} value @param {Rewrites} rw */
function rewriteValue(value, rw) {
  let changes = 0;
  /** @param {unknown} v @param {string | undefined} key @returns {unknown} */
  const visit = (v, key) => {
    if (typeof v === 'string') {
      const id = key === 'designId' || key === 'inheritedDesignId' ? rw.ids.get(v) : undefined;
      const repo = key === 'folderId' ? rw.repos.get(v) : undefined;
      const next = id ?? repo ?? movedPath(v, rw.paths);
      if (next !== v) changes++;
      return next;
    }
    if (Array.isArray(v)) return v.map((item) => visit(item, undefined));
    if (!isRecord(v)) return v;
    return Object.fromEntries(Object.entries(v).map(([k, item]) => {
      const movedKey = movedPath(k, rw.paths);
      if (movedKey !== k) changes++;
      return [movedKey, visit(item, k)];
    }));
  };
  return { value: visit(value, undefined), changes };
}

/** The `details` of an ExitPlanMode result entry that records a plan-approval stamp. @param {unknown} entry */
function stampDetails(entry) {
  const message = isRecord(entry) && entry['type'] === 'message' ? entry['message'] : undefined;
  if (!isRecord(message) || message['role'] !== 'toolResult' || message['toolName'] !== EXIT_PLAN_MODE) return undefined;
  const details = message['details'];
  return isRecord(details) && Object.prototype.hasOwnProperty.call(details, STAMP_KEY) ? details : undefined;
}

/** @param {unknown} entry @param {string} customType */
function customData(entry, customType) {
  const data = isRecord(entry) && entry['type'] === 'custom' && entry['customType'] === customType ? entry['data'] : undefined;
  return isRecord(data) && data['v'] === 1 && typeof data['designId'] === 'string' ? { designId: data['designId'], parentSessionId: data['parentSessionId'] } : undefined;
}

/**
 * The map form of an old plan-approval stamp, undefined to leave it: `{designId, version}` of a migrated design becomes
 * `{[new id]: version}`. A null stamp stays, since core reads it as version 0 of any design, as it reads `{}`.
 * @param {unknown} stamp @param {Map<string, string>} ids
 */
function convertedStamp(stamp, ids) {
  if (!isRecord(stamp) || Object.keys(stamp).length !== 2 || typeof stamp['version'] !== 'number' || typeof stamp['designId'] !== 'string') return undefined;
  const id = ids.get(stamp['designId']);
  return id === undefined ? undefined : { [id]: stamp['version'] };
}

/** A file whose rewrite would change bytes other than the references it replaces. */
class CannotRewriteError extends Error {}

/** @param {Buffer} bytes @param {string} file */
function textOf(bytes, file) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new CannotRewriteError(`${file} cannot be rewritten (not valid UTF-8)`);
  return text;
}

/**
 * A session file with every old reference and stamp replaced; a line that does not parse or needs no change stays byte for
 * byte. @param {Buffer} bytes @param {Rewrites} rw @param {string} file
 */
function rewriteJsonl(bytes, rw, file) {
  const lines = textOf(bytes, file).split('\n');
  // Every id, stamp and path a rewrite replaces holds an old id or repo id; win32 paths match in any ASCII case.
  const fold = (/** @type {string} */ text) => (win32 ? text.toLowerCase() : text);
  const needles = [...rw.ids.keys(), ...rw.repos.keys()].map(fold);
  let changes = 0;
  const next = lines.map((line, index) => {
    const folded = fold(line);
    if (!needles.some((needle) => folded.includes(needle))) return line;
    const entry = parseJson(line);
    if (!isRecord(entry)) return line;
    const details = stampDetails(entry);
    const stamp = details && convertedStamp(details[STAMP_KEY], rw.ids);
    // Serialized before the stamp is replaced in place, for the byte check below.
    const original = stamp ? JSON.stringify(entry) : undefined;
    if (details && stamp) details[STAMP_KEY] = stamp;
    const result = rewriteValue(entry, rw);
    const lineChanges = result.changes + (stamp ? 1 : 0);
    if (lineChanges === 0) return line;
    const eol = line.endsWith('\r') ? '\r' : '';
    if ((original ?? JSON.stringify(entry)) + eol !== line) throw new CannotRewriteError(`${file} cannot be rewritten (line ${index + 1} is not in the form JSON.stringify writes)`);
    changes += lineChanges;
    return JSON.stringify(result.value) + eol;
  });
  return { bytes: Buffer.from(next.join('\n'), 'utf8'), changes };
}

/** A JSON file with every old reference replaced, in its own indentation; one that does not parse stays as it is. @param {Buffer} bytes @param {Rewrites} rw @param {string} file */
function rewriteJson(bytes, rw, file) {
  const text = textOf(bytes, file);
  const value = parseJson(text);
  if (value === undefined) return { bytes, changes: 0 };
  const result = rewriteValue(value, rw);
  if (result.changes === 0) return { bytes, changes: 0 };
  const indent = /^[{[]\r?\n([ \t]+)/.exec(text)?.[1] ?? '';
  const eol = text.endsWith('\n') ? '\n' : '';
  if (JSON.stringify(value, null, indent) + eol !== text) throw new CannotRewriteError(`${file} cannot be rewritten (not in the form JSON.stringify writes)`);
  return { bytes: Buffer.from(JSON.stringify(result.value, null, indent) + eol, 'utf8'), changes: result.changes };
}

/** `folder.json` as core's RepoManager writes it. @param {string} folder */
const folderJsonBytes = (folder) => Buffer.from(`${JSON.stringify({ path: path.resolve(folder), layout: 1 }, null, 2)}\n`, 'utf8');

/** @param {readonly Design[]} designs @returns {Rewrites} */
function rewritesOf(designs) {
  return {
    ids: new Map(designs.map((d) => [d.oldId, d.newId])),
    repos: new Map(designs.map((d) => [d.oldRepoId, d.newRepoId])),
    paths: designs.flatMap((d) => [{ from: d.oldFolder, to: d.newFolder }, { from: d.oldState, to: d.newState }]).map((p) => ({ ...p, pattern: pathPattern(p.from) })),
  };
}

/**
 * Whether `bytes` name `design` by its old id or repo id, as a whole name and in any case on win32; it reads bytes, so it holds
 * for a file that is not UTF-8 too. @param {Buffer} bytes @param {Design} design
 */
function names(bytes, design) {
  const text = bytes.toString('latin1');
  return [design.oldId, design.oldRepoId].some((id) => new RegExp(`(?<![A-Za-z0-9._~-])${id.replace(/\./g, '\\.')}(?![A-Za-z0-9_-])`, win32 ? 'i' : '').test(text));
}

/** The bytes a rewrite step writes, computed from the bytes it found. @param {RewriteStep | FolderJsonStep} step @param {Buffer} bytes @param {Rewrites} rw */
function rewrittenBytes(step, bytes, rw) {
  if (step.kind === 'folder-json') return folderJsonBytes(step.folder);
  return (step.how === 'jsonl' ? rewriteJsonl : rewriteJson)(bytes, rw, step.file).bytes;
}

/** Names of the old layout: a child of designs/ holding manifest.json, or a child of designs/.state/. @param {Roots} roots */
function legacyDesignIds(roots) {
  const folders = readdirOrNone(roots.designs).filter((entry) => entry.isDirectory() && entry.name !== '.state' && fs.existsSync(path.join(roots.designs, entry.name, 'manifest.json')));
  const states = readdirOrNone(roots.stateRoot).filter((entry) => entry.isDirectory() && !entry.name.endsWith('.lock'));
  return [...new Set([...folders, ...states].map((entry) => entry.name))].filter((name) => !isPageFolderId(name)).sort();
}

/**
 * Every session file, with which of them mention an old id, repo id or stamp, and which sessions hold a role entry or their own
 * link entry for each old id. @param {Roots} roots @param {readonly string[]} oldIds @param {readonly string[]} needles
 */
function scanSessions(roots, oldIds, needles) {
  /** @type {Map<string, Set<string>>} */
  const roles = new Map(oldIds.map((id) => [id, new Set()]));
  /** @type {Map<string, Set<string>>} */
  const links = new Map(oldIds.map((id) => [id, new Set()]));
  const candidates = filesUnder(roots.sessions, (file) => file.endsWith('.jsonl')).filter((file) => {
    const bytes = fs.readFileSync(file);
    if (!needles.some((needle) => bytes.includes(needle))) return false;
    if (!bytes.includes(ROLE_ENTRY)) return true;
    const lines = bytes.toString('utf8').split('\n');
    const header = parseJson(lines[0] ?? '');
    const sessionId = isRecord(header) && header['type'] === 'session' && typeof header['id'] === 'string' ? header['id'] : undefined;
    if (sessionId === undefined) return true;
    for (const line of lines) {
      if (!line.includes(ROLE_ENTRY)) continue;
      const entry = parseJson(line);
      const role = customData(entry, ROLE_ENTRY);
      const link = customData(entry, LINK_ENTRY);
      if (role) roles.get(role.designId)?.add(sessionId);
      if (link && link.parentSessionId === sessionId) links.get(link.designId)?.add(sessionId);
    }
    return true;
  });
  return { roles, links, candidates };
}

/**
 * Who owns old design `oldId`, never a guess: the session whose id hashes to the id's suffix and holds its own link (a design)
 * or a role entry (a fork) for it; else link.json's parentSessionId, then its designSessionId.
 * @param {Roots} roots @param {string} oldId @param {ReturnType<typeof scanSessions>} scan
 * @returns {{ owner: string, rule: string } | { skip: string }}
 */
function ownerOf(roots, oldId, scan) {
  const fork = FORK_SUFFIX.exec(oldId);
  const hash = (fork ?? PLAIN_SUFFIX.exec(oldId))?.[1];
  const holders = [...((fork ? scan.roles : scan.links).get(oldId) ?? [])].filter((id) => sha256(id).slice(0, 8) === hash);
  if (holders.length === 1 && holders[0] !== undefined) return { owner: holders[0], rule: fork ? 'hash-role' : 'hash-link' };
  const linkFile = path.join(roots.stateRoot, oldId, 'link.json');
  if (!fs.existsSync(linkFile)) return { skip: 'no session owns it and it has no link.json' };
  const link = parseJson(fs.readFileSync(linkFile, 'utf8'));
  if (!isRecord(link)) return { skip: `${linkFile} does not parse` };
  const { parentSessionId, designSessionId } = link;
  if (typeof parentSessionId === 'string' && SAFE_ID.test(parentSessionId)) return { owner: parentSessionId, rule: 'link-parent' };
  if (typeof designSessionId === 'string' && SAFE_ID.test(designSessionId)) return { owner: designSessionId, rule: 'link-design-session' };
  return { skip: `no session owns it and ${linkFile} names no session` };
}

/** Folders and repos the relocation journal names. @param {Roots} roots */
function relocationBindings(roots) {
  const file = path.join(roots.damocles, 'project-relocations.json');
  if (!fs.existsSync(file)) return { folders: [], repos: new Set() };
  const journal = parseJson(fs.readFileSync(file, 'utf8'));
  if (!isRecord(journal) || !Array.isArray(journal['relocations'])) throw new Error(`${file} does not parse; it must be readable before any design moves`);
  const folders = journal['relocations'].flatMap((record) => (isRecord(record) && Array.isArray(record['folders']) ? record['folders'] : [])).filter(isRecord);
  return {
    folders: folders.flatMap((folder) => [folder['from'], folder['to']]).filter((p) => typeof p === 'string'),
    repos: new Set(folders.map((folder) => folder['checkpointRepo']).filter((id) => typeof id === 'string')),
  };
}

/** Mirrored session files holding a design role or link entry of an old-layout id. @param {Roots} roots */
function staleMirrors(roots) {
  const remote = path.join(roots.userData, 'remote');
  return readdirOrNone(remote).filter((entry) => entry.isDirectory()).flatMap((entry) => filesUnder(path.join(remote, entry.name, 'mirror'), (file) => file.endsWith('.jsonl'))).filter((file) => {
    const bytes = fs.readFileSync(file);
    if (!bytes.includes(ROLE_ENTRY)) return false;
    return bytes.toString('utf8').split('\n').some((line) => {
      if (!line.includes(ROLE_ENTRY)) return false;
      const entry = parseJson(line);
      const data = customData(entry, ROLE_ENTRY) ?? customData(entry, LINK_ENTRY);
      return data !== undefined && !isPageFolderId(data.designId);
    });
  });
}

/** @param {Roots} roots @returns {Plan} */
function makePlan(roots) {
  const oldIds = legacyDesignIds(roots);
  const oldRepoIds = oldIds.map((id) => repoIdOf(path.join(roots.designs, id)));
  const scan = scanSessions(roots, oldIds, [...oldIds, ...oldRepoIds]);
  const bindings = relocationBindings(roots);
  /** @type {Array<Design | { oldId: string, skip: string }>} */
  const found = oldIds.map((oldId) => {
    if (!SAFE_ID.test(oldId)) return { oldId, skip: 'not a design id' };
    const owner = ownerOf(roots, oldId, scan);
    if ('skip' in owner) return { oldId, skip: owner.skip };
    const newId = pageFolderId(owner.owner, OWN_DESIGN_NAME);
    if (newId === undefined) return { oldId, skip: `its owner ${owner.owner} is no chat id a design folder can be named by` };
    const oldFolder = path.join(roots.designs, oldId);
    const newFolder = path.join(roots.designs, owner.owner, OWN_DESIGN_NAME);
    const oldState = path.join(roots.stateRoot, oldId);
    const newState = path.join(roots.designs, owner.owner, '.state', OWN_DESIGN_NAME);
    return { oldId, newId, owner: owner.owner, rule: owner.rule, oldFolder, newFolder, oldState, newState, oldRepoId: repoIdOf(oldFolder), newRepoId: repoIdOf(newFolder) };
  });
  const owned = found.flatMap((item) => ('skip' in item ? [] : [item]));
  /** Why `design` cannot move, undefined when it can. @param {Design} design */
  const refusal = (design) => {
    const others = owned.filter((other) => other.owner === design.owner && other !== design);
    if (others.length > 0) return `its owner ${design.owner} also owns ${others.map((other) => other.oldId).join(', ')}`;
    const taken = [design.newFolder, design.newState, `${design.newState}.lock`, path.join(roots.repos, design.newRepoId)].find((p) => lstatOrNone(p));
    if (taken) return `${taken} already exists; the old design stays where it is for a move by hand`;
    const bound = bindings.folders.find((p) => [design.oldFolder, design.newFolder, design.oldState, design.newState].some((folder) => within(p, folder)));
    if (bound !== undefined || bindings.repos.has(design.oldRepoId)) return `the relocation journal binds ${bound ?? design.oldRepoId}`;
    const folderJson = path.join(roots.repos, design.oldRepoId, 'folder.json');
    if (!fs.existsSync(folderJson)) return undefined;
    const recorded = parseJson(fs.readFileSync(folderJson, 'utf8'));
    return isRecord(recorded) && typeof recorded['path'] === 'string' && folderKey(recorded['path']) === folderKey(design.oldFolder) ? undefined : `${folderJson} names another folder`;
  };
  const refused = new Map(owned.map((design) => [design, refusal(design)]));
  const skipped = found.flatMap((item) => {
    const reason = 'skip' in item ? item.skip : refused.get(item);
    return reason === undefined ? [] : [`skip ${item.oldId}: ${reason}`];
  });

  /** The rewrites moving `planned` needs, and each file that cannot be rewritten with the planned designs it names. @param {readonly Design[]} planned */
  const rewritesFor = (planned) => {
    const rw = rewritesOf(planned);
    /** @type {Array<RewriteStep | FolderJsonStep>} */
    const steps = [];
    /** @type {Array<{ reason: string, names: Design[] }>} */
    const unwritable = [];
    /** @param {string} file @param {'json' | 'jsonl'} how */
    const rewrite = (file, how) => {
      const bytes = fs.readFileSync(file);
      try {
        const result = (how === 'jsonl' ? rewriteJsonl : rewriteJson)(bytes, rw, file);
        if (result.changes > 0) steps.push({ kind: 'rewrite', file, how, before: sha256(bytes), after: sha256(result.bytes), changes: result.changes });
      } catch (err) {
        if (!(err instanceof CannotRewriteError)) throw err;
        unwritable.push({ reason: err.message, names: planned.filter((design) => names(bytes, design)) });
      }
    };
    scan.candidates.forEach((file) => rewrite(file, 'jsonl'));
    const panels = path.join(roots.userData, 'panels.json');
    if (fs.existsSync(panels)) rewrite(panels, 'json');
    for (const design of planned) {
      // Of the design folder only manifest.json, which the content hash leaves out: the scan reports an old path in any other file.
      const manifest = path.join(design.oldFolder, 'manifest.json');
      [...(fs.existsSync(manifest) ? [manifest] : []), ...filesUnder(design.oldState, (file) => file.endsWith('.json'))].forEach((file) => rewrite(file, 'json'));
      const folderJson = path.join(roots.repos, design.oldRepoId, 'folder.json');
      if (fs.existsSync(folderJson)) steps.push({ kind: 'folder-json', file: folderJson, folder: design.newFolder, before: sha256(fs.readFileSync(folderJson)), after: sha256(folderJsonBytes(design.newFolder)) });
    }
    return { steps, unwritable };
  };
  // A design that a file which cannot be rewritten names stays; fewer designs need fewer rewrites, so plan again until none does.
  let designs = owned.filter((design) => refused.get(design) === undefined);
  let planned = rewritesFor(designs);
  for (;;) {
    const { unwritable } = planned;
    const blocked = designs.flatMap((design) => {
      const file = unwritable.find((each) => each.names.includes(design));
      return file ? [{ design, reason: file.reason }] : [];
    });
    if (blocked.length === 0) break;
    blocked.forEach(({ design, reason }) => skipped.push(`skip ${design.oldId}: ${reason}`));
    designs = designs.filter((design) => !blocked.some((item) => item.design === design));
    planned = rewritesFor(designs);
  }
  const rewrites = planned.steps;

  /** @type {Step[]} */
  const moves = [];
  const made = new Set();
  /** @param {string} dir */
  const mkdir = (dir) => {
    if (made.has(dir) || fs.existsSync(dir)) return;
    made.add(dir);
    moves.push({ kind: 'mkdir', dir });
  };
  for (const design of designs) {
    const chatDir = path.dirname(design.newFolder);
    /** @type {Array<[string, string]>} */
    const pairs = [
      [design.oldFolder, design.newFolder],
      [design.oldState, design.newState],
      // A stale lock of the state folder sits beside it and moves with it.
      [`${design.oldState}.lock`, `${design.newState}.lock`],
      [path.join(roots.repos, design.oldRepoId), path.join(roots.repos, design.newRepoId)],
    ];
    for (const [from, to] of pairs.filter(([from]) => lstatOrNone(from))) {
      if (within(to, chatDir)) {
        mkdir(chatDir);
        mkdir(path.dirname(to));
      }
      moves.push({ kind: 'move', from, to });
    }
  }

  const sessionsRewritten = rewrites.some((step) => step.kind === 'rewrite' && within(step.file, roots.sessions));
  // The session-meta index keys rows by mtime, which the rewrites keep, so it would go on serving the old ids.
  const cacheDir = path.join(roots.damocles, 'cache', 'session-meta');
  const cache = sessionsRewritten ? readdirOrNone(cacheDir).filter((entry) => entry.isFile() && /^index\.s.*\.db/.test(entry.name)).map((entry) => path.join(cacheDir, entry.name)) : [];
  /** @type {Step[]} */
  const deletes = [...cache, ...staleMirrors(roots)].map((file) => ({ kind: 'delete', file, sha256: sha256(fs.readFileSync(file)) }));

  const steps = [...rewrites, ...moves, ...deletes];
  const copies = [
    ...(fs.existsSync(roots.designs) && designs.length > 0 ? [roots.designs] : []),
    ...steps.flatMap((step) => (step.kind === 'rewrite' && !within(step.file, roots.designs) ? [step.file] : step.kind === 'delete' ? [step.file] : [])),
    ...designs.map((design) => path.join(roots.repos, design.oldRepoId)).filter((dir) => fs.existsSync(dir)),
  ];
  return { version: 1, home: roots.home, userData: roots.userData, platform: process.platform, designs, skipped, copies, steps };
}

/** @param {Step} step */
function stepLine(step) {
  switch (step.kind) {
    case 'rewrite': return `rewrite ${step.file} (${step.changes} changes)`;
    case 'folder-json': return `write ${step.file}`;
    case 'mkdir': return `mkdir ${step.dir}`;
    case 'move': return `move ${step.from} -> ${step.to}`;
    case 'delete': return `delete ${step.file}`;
  }
}

/** @param {Plan} plan */
function printPlan(plan) {
  plan.designs.forEach((d) => out(`design ${d.oldId} -> ${d.newId} owner ${d.owner} by ${d.rule}`));
  plan.skipped.forEach(out);
  plan.steps.forEach((step) => out(stepLine(step)));
}

/** @param {Plan} plan */
function summaryOf(plan) {
  if (plan.steps.length === 0) return 'nothing to do';
  const count = (/** @type {string[]} */ ...kinds) => plan.steps.filter((step) => kinds.includes(step.kind)).length;
  return `summary: ${plan.designs.length} designs, ${count('move')} moves, ${count('rewrite', 'folder-json')} rewrites, ${count('delete')} deletes, ${plan.skipped.length} skipped`;
}

/** @param {Roots} roots @param {Plan} plan */
const repoDirsOf = (roots, plan) => plan.designs.flatMap((d) => [d.oldRepoId, d.newRepoId].map((id) => path.join(roots.repos, id)));

class RefusedError extends Error {}

/** Refuses, printing why, while anything of Damocles runs. @param {Roots} roots @param {readonly string[]} repoDirs */
function refuseWhileRunning(roots, repoDirs) {
  const reasons = runningConditions(roots, repoDirs);
  reasons.forEach((reason) => out(`refuse: ${reason}`));
  if (reasons.length > 0) throw new RefusedError();
}

/** @param {Roots} roots @param {string} backupDir @param {string} file */
function backupPathOf(roots, backupDir, file) {
  if (within(file, roots.userData)) return path.join(backupDir, 'files', 'user-data', path.relative(roots.userData, file));
  if (within(file, roots.home)) return path.join(backupDir, 'files', 'home', path.relative(roots.home, file));
  throw new Error(`${file} is outside the home and the user-data folder`);
}

/** @param {string} file @param {fs.Stats} stat */
const keepTimes = (file, stat) => fs.utimesSync(file, stat.atimeMs / 1000, stat.mtimeMs / 1000);

/** Flushes `file` to disk, so the journal never records a step whose bytes a power loss could still drop. @param {string} file */
function fsyncFile(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Creates `file` with `bytes` and flushes it. @param {string} file @param {Buffer | string} bytes @param {number} mode */
function writeDurable(file, bytes, mode) {
  const fd = fs.openSync(file, 'wx', mode);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** A flushed byte copy keeping each file's times, in owner-only folders: a backup holds chat transcripts. @param {string} from @param {string} to */
function copyTree(from, to) {
  const stat = fs.lstatSync(from);
  if (stat.isDirectory()) {
    fs.mkdirSync(to, { recursive: true, mode: PRIVATE_DIR });
    fs.readdirSync(from).forEach((name) => copyTree(path.join(from, name), path.join(to, name)));
    return;
  }
  if (!stat.isFile()) throw new Error(`${from} is neither a file nor a folder, which the backup cannot hold; move it away and run again`);
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: PRIVATE_DIR });
  fs.copyFileSync(from, to);
  // Git keeps its objects read-only, and a flush needs a writable handle on Windows.
  fs.chmodSync(to, 0o600);
  fsyncFile(to);
  fs.chmodSync(to, stat.mode & 0o777);
  keepTimes(to, stat);
}

/** Replaces `file` through a flushed temp file and a rename in its own folder, keeping its mode, mtime and atime. @param {string} file @param {Buffer} bytes @param {fs.Stats} stat */
function writeKeepingTimes(file, bytes, stat) {
  const temp = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
  writeDurable(temp, bytes, stat.mode & 0o777);
  try {
    keepTimes(temp, stat);
    rename(temp, file);
  } catch (err) {
    fs.rmSync(temp, { force: true });
    throw err;
  }
}

/** @param {string} backupDir @param {Record<string, unknown>} event */
function journal(backupDir, event) {
  const fd = fs.openSync(path.join(backupDir, 'journal.jsonl'), 'a+');
  try {
    const { size } = fs.fstatSync(fd);
    const last = Buffer.alloc(1);
    // A line a crash tore would swallow the record appended to it.
    const torn = size > 0 && fs.readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
    fs.writeSync(fd, `${torn ? '\n' : ''}${JSON.stringify(event)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The phases and step indexes a run recorded, and the latest bytes it backed up again for a step; a line torn by a crash counts
 * for nothing. @param {string} backupDir @returns {{ phases: Set<unknown>, done: Set<unknown>, rebacked: Map<number, Rebacked> }}
 */
function readJournal(backupDir) {
  const file = path.join(backupDir, 'journal.jsonl');
  const events = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').map(parseJson).filter(isRecord) : [];
  return {
    phases: new Set(events.map((event) => event['phase']).filter((phase) => typeof phase === 'string')),
    done: new Set(events.map((event) => event['done']).filter((index) => typeof index === 'number')),
    rebacked: new Map(events.flatMap((event) => {
      const { rebacked: index, before, after } = event;
      return typeof index === 'number' && typeof before === 'string' ? [[index, { before, after: typeof after === 'string' ? after : undefined }]] : [];
    })),
  };
}

/** Where a run keeps the bytes it found in place of a step's planned ones. @param {string} backupDir @param {number} index @param {string} before */
const rebackedPathOf = (backupDir, index, before) => path.join(backupDir, 'rebacked', `${index}-${before}`);

/**
 * Keeps bytes a step found that the plan did not foresee, journaled before the step acts, so restore returns the file to them.
 * @param {string} backupDir @param {number} index @param {string} file @param {Buffer} bytes @param {fs.Stats} stat @param {Rebacked} hashes
 */
function backUpAgain(backupDir, index, file, bytes, stat, hashes) {
  const copy = rebackedPathOf(backupDir, index, hashes.before);
  fs.mkdirSync(path.dirname(copy), { recursive: true, mode: PRIVATE_DIR });
  const temp = `${copy}.${randomUUID()}.tmp`;
  writeDurable(temp, bytes, stat.mode & 0o777);
  keepTimes(temp, stat);
  rename(temp, copy);
  journal(backupDir, { rebacked: index, ...hashes });
  out(`backup again ${file}: changed since the plan, kept in ${copy}`);
}

/** @param {string} backupDir @returns {Plan} */
function readPlan(backupDir) {
  const file = path.join(backupDir, 'backup.json');
  const plan = parseJson(fs.readFileSync(file, 'utf8'));
  if (!isRecord(plan) || plan['version'] !== 1 || !Array.isArray(plan['steps']) || !Array.isArray(plan['designs']) || !Array.isArray(plan['copies'])) throw new Error(`${file} is not this script's backup record`);
  return /** @type {Plan} */ (/** @type {unknown} */ (plan));
}

/** @param {Roots} roots @param {Plan} plan @param {string} backupDir */
function assertSameRoots(roots, plan, backupDir) {
  if (plan.platform !== process.platform || folderKey(plan.home) !== folderKey(roots.home) || folderKey(plan.userData) !== folderKey(roots.userData)) {
    throw new Error(`${backupDir} belongs to home ${plan.home} and user data ${plan.userData} on ${plan.platform}; pass those as --home and --user-data`);
  }
}

/**
 * Runs one step unless the files show it done. A file to rewrite or delete that changed since the plan is backed up again and
 * acted on as found; a move in any other state stops the run.
 * @param {Step} step @param {number} index @param {Rewrites} rw @param {string} backupDir @param {Rebacked | undefined} rebacked
 */
function applyStep(step, index, rw, backupDir, rebacked) {
  switch (step.kind) {
    case 'rewrite':
    case 'folder-json': {
      const stat = fs.statSync(step.file);
      const bytes = fs.readFileSync(step.file);
      const hash = sha256(bytes);
      const expected = rebacked ?? step;
      if (hash === expected.after) return;
      const next = rewrittenBytes(step, bytes, rw);
      if (hash !== expected.before) backUpAgain(backupDir, index, step.file, bytes, stat, { before: hash, after: sha256(next) });
      else if (sha256(next) !== expected.after) throw new Error(`${step.file} would not be rewritten as planned`);
      writeKeepingTimes(step.file, next, stat);
      return;
    }
    case 'mkdir':
      if (!fs.existsSync(step.dir)) fs.mkdirSync(step.dir, path.basename(step.dir) === '.state' ? { mode: PRIVATE_DIR } : {});
      return;
    case 'move': {
      const from = lstatOrNone(step.from);
      const to = lstatOrNone(step.to);
      if (!from && to) return;
      if (!from) throw new Error(`cannot move ${step.from} to ${step.to}: both are gone`);
      if (to) throw new Error(`cannot move ${step.from} to ${step.to}: the target exists, made since this run planned the move; move it out of the way, then run --apply again to finish the run, or --restore ${backupDir} to undo it`);
      rename(step.from, step.to);
      return;
    }
    case 'delete': {
      if (!lstatOrNone(step.file)) return;
      const stat = fs.statSync(step.file);
      const bytes = fs.readFileSync(step.file);
      const hash = sha256(bytes);
      if (hash !== (rebacked?.before ?? step.sha256)) backUpAgain(backupDir, index, step.file, bytes, stat, { before: hash, after: undefined });
      try {
        fs.rmSync(step.file);
      } catch (err) {
        const code = codeOf(err);
        // On Windows an open SQLite cache refuses deletion; a VS Code window holds it without any lease the check sees.
        if (code !== 'EBUSY' && code !== 'EPERM') throw err;
        throw new Error(`${step.file} is held open (${code}): a VS Code window or the desktop app with Damocles still runs; quit them, then run --apply again`);
      }
    }
  }
}

/**
 * A `left` line for each place that still holds an old id or repo id where the app reads it as one (a file name, `folder.json`,
 * `panels.json`, a whole string value or its leading path in a design's JSON file or a session entry), and a `mention` line for
 * any other file under ~/.damocles that names one, such as chat prose or a brief naming its plan file; the backups and git objects aside.
 * @param {Roots} roots @param {readonly Design[]} designs
 */
function leftovers(roots, designs) {
  const needles = designs.flatMap((d) => [d.oldId, d.oldRepoId]);
  const ids = new Set(needles);
  const { paths } = rewritesOf(designs);
  const panels = path.join(roots.userData, 'panels.json');
  /** @param {unknown} value @returns {boolean} */
  const stale = (value) => {
    if (typeof value === 'string') return ids.has(value) || startsWithOldPath(value, paths);
    if (Array.isArray(value)) return value.some(stale);
    return isRecord(value) && Object.entries(value).some(([key, item]) => stale(key) || stale(item));
  };
  /** @param {string} file @param {Buffer} bytes */
  const readAsId = (file, bytes) => {
    if (file.endsWith('.jsonl') && within(file, roots.sessions)) {
      return bytes.toString('utf8').split('\n').some((line) => needles.some((needle) => line.includes(needle)) && stale(parseJson(line)));
    }
    if (file.endsWith('.json') && within(file, roots.designs)) {
      const value = parseJson(bytes.toString('utf8'));
      return value === undefined || stale(value);
    }
    return (path.basename(file) === 'folder.json' && within(file, roots.repos)) || file === panels;
  };
  /** @param {string} file */
  const verdict = (file) => {
    const bytes = fs.readFileSync(file);
    const held = needles.find((needle) => bytes.includes(needle));
    return held === undefined ? [] : [`${readAsId(file, bytes) ? 'left' : 'mention'} ${file}: ${held}`];
  };
  const serverDir = path.join(roots.damocles, 'server');
  const worktreesDir = folderKey(path.join(roots.damocles, 'worktrees'));
  const programTrees = ['voice', 'browser-profile', 'browser-profiles', path.join('mcp', 'packages')].map((name) => folderKey(path.join(roots.damocles, name)));
  /** @param {string} dir */
  const skipped = (dir) => folderKey(dir) === folderKey(roots.backups)
    // Compressed git objects hide every string. The server packages, the voice runtime, browser profiles, MCP packages and chat
    // worktrees (worktrees/<project>/<chat>, project checkouts) hold no design reference, and reading them takes minutes.
    || (path.basename(dir) === 'objects' && path.basename(path.dirname(dir)) === '.git')
    || (folderKey(path.dirname(dir)) === folderKey(serverDir) && !path.basename(dir).startsWith('run-'))
    || programTrees.includes(folderKey(dir))
    || folderKey(path.dirname(path.dirname(dir))) === worktreesDir;
  /** @param {string} dir @returns {string[]} */
  const walk = (dir) => readdirOrNone(dir).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return skipped(full) ? [] : walk(full);
    // A checkpoint repo's git index caches its work tree's path, which git drops and rebuilds when the path changes.
    if (!entry.isFile() || (entry.name === 'index' && fs.existsSync(path.join(dir, '.git')))) return [];
    const named = needles.find((needle) => path.relative(roots.damocles, full).includes(needle));
    if (named === undefined) return verdict(full);
    // Only names below the designs and checkpoint folders are read as ids; a plan file is named like its design.
    return [`${within(full, roots.designs) || within(full, roots.repos) ? 'left' : 'mention'} ${full}: ${named}`];
  });
  if (needles.length === 0) return [];
  return [...walk(roots.damocles), ...(fs.existsSync(panels) ? verdict(panels) : [])];
}

/** @param {Roots} roots */
function dryRun(roots) {
  const plan = makePlan(roots);
  const reasons = runningConditions(roots, repoDirsOf(roots, plan));
  reasons.forEach((reason) => out(`refuse: ${reason}`));
  printPlan(plan);
  out(summaryOf(plan));
  return reasons.length > 0 ? EXIT_RUNNING : plan.skipped.length > 0 ? EXIT_SKIPPED : 0;
}

/** A finished run's backup folder, or the run a crash left unfinished, finished now. @param {Roots} roots */
function apply(roots) {
  refuseWhileRunning(roots, []);
  const unfinished = readdirOrNone(roots.backups)
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(BACKUP_PREFIX))
    .map((entry) => path.join(roots.backups, entry.name))
    .filter((dir) => fs.existsSync(path.join(dir, 'backup.json')))
    .filter((dir) => {
      const { phases } = readJournal(dir);
      return !phases.has('complete') && !phases.has('restored');
    });
  if (unfinished.length > 1) throw new Error(`more than one unfinished run: ${unfinished.join(', ')}; restore each with --restore`);
  let backupDir = unfinished[0];
  /** @type {Plan} */
  let plan;
  if (backupDir !== undefined) {
    plan = readPlan(backupDir);
    assertSameRoots(roots, plan, backupDir);
    out(`resume ${backupDir}`);
    printPlan(plan);
  } else {
    plan = makePlan(roots);
    printPlan(plan);
    if (plan.steps.length === 0) {
      out(summaryOf(plan));
      return plan.skipped.length > 0 ? EXIT_SKIPPED : 0;
    }
    // The repos' locks are known only from the plan, and a refusal must leave no backup folder behind.
    refuseWhileRunning(roots, repoDirsOf(roots, plan));
    backupDir = path.join(roots.backups, `${BACKUP_PREFIX}${new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}`);
    fs.mkdirSync(roots.backups, { recursive: true, mode: PRIVATE_DIR });
    fs.mkdirSync(backupDir, { mode: PRIVATE_DIR });
    const record = path.join(backupDir, 'backup.json');
    writeDurable(`${record}.tmp`, `${JSON.stringify(plan, null, 2)}\n`, 0o600);
    fs.renameSync(`${record}.tmp`, record);
    out(`backup ${backupDir}`);
  }
  const dir = backupDir;
  const repoDirs = repoDirsOf(roots, plan);
  const rw = rewritesOf(plan.designs);
  const { phases, done, rebacked } = readJournal(dir);
  if (!phases.has('backed-up')) {
    refuseWhileRunning(roots, repoDirs);
    fs.rmSync(path.join(dir, 'files'), { recursive: true, force: true });
    plan.copies.forEach((source) => copyTree(source, backupPathOf(roots, dir, source)));
    /** @param {string} file @param {string} expected */
    const copiedWrong = (file, expected) => sha256(fs.readFileSync(backupPathOf(roots, dir, file))) !== expected;
    const wrong = plan.steps.flatMap((step) => {
      if (step.kind === 'rewrite' || step.kind === 'folder-json') return copiedWrong(step.file, step.before) ? [step.file] : [];
      return step.kind === 'delete' && copiedWrong(step.file, step.sha256) ? [step.file] : [];
    });
    if (wrong.length > 0) throw new Error(`the backup of ${wrong.join(', ')} differs from the plan, so nothing was changed; run --restore ${dir}, then --apply again`);
    journal(dir, { phase: 'backed-up' });
  }
  for (const kinds of [['rewrite', 'folder-json'], ['mkdir', 'move'], ['delete']]) {
    refuseWhileRunning(roots, repoDirs);
    plan.steps.forEach((step, index) => {
      if (!kinds.includes(step.kind) || done.has(index)) return;
      applyStep(step, index, rw, dir, rebacked.get(index));
      journal(dir, { done: index });
    });
  }
  journal(dir, { phase: 'complete' });
  const left = leftovers(roots, plan.designs);
  left.forEach(out);
  out(summaryOf(plan));
  return plan.skipped.length > 0 || left.some((line) => line.startsWith('left ')) ? EXIT_SKIPPED : 0;
}

/** Undoes a run exactly, after checking that every file it touched is still as the run left it. @param {Roots} roots @param {string} backupDir */
function restore(roots, backupDir) {
  const plan = readPlan(backupDir);
  assertSameRoots(roots, plan, backupDir);
  refuseWhileRunning(roots, repoDirsOf(roots, plan));
  const { phases, rebacked } = readJournal(backupDir);
  // Steps run only after the backup is complete, so before that the run changed nothing.
  if (!phases.has('backed-up')) {
    journal(backupDir, { phase: 'restored' });
    out('nothing to do');
    return 0;
  }
  const movedNow = plan.steps.flatMap((step) => (step.kind === 'move' && !lstatOrNone(step.from) && lstatOrNone(step.to) ? [step] : []));
  /** Where `file` is now, inside a folder the run moved. @param {string} file */
  const now = (file) => {
    const move = movedNow.find((m) => within(file, m.from));
    return move ? path.join(move.to, path.relative(move.from, file)) : file;
  };
  /** @param {string} file */
  const hashOf = (file) => (fs.existsSync(file) ? sha256(fs.readFileSync(file)) : undefined);
  const conflicts = plan.steps.flatMap((step, index) => {
    const found = rebacked.get(index);
    switch (step.kind) {
      case 'rewrite':
      case 'folder-json': {
        const hash = hashOf(now(step.file));
        const { before, after } = found ?? step;
        return hash === before || hash === after ? [] : [`conflict ${step.file}: ${hash ? 'changed since the run' : 'is gone'}`];
      }
      case 'delete': {
        const hash = hashOf(step.file);
        return hash === undefined || hash === (found?.before ?? step.sha256) ? [] : [`conflict ${step.file}: another file is there now`];
      }
      case 'move':
        return Boolean(lstatOrNone(step.from)) !== Boolean(lstatOrNone(step.to)) ? [] : [`conflict ${step.from} -> ${step.to}: both or neither exist`];
      case 'mkdir': {
        // Anything added below a folder the run made would stop its removal half way.
        const ours = new Set(plan.steps.flatMap((s) => (s.kind === 'move' ? [s.to] : s.kind === 'mkdir' ? [s.dir] : [])).filter((p) => path.dirname(p) === step.dir).map((p) => path.basename(p)));
        const added = fs.existsSync(step.dir) ? fs.readdirSync(step.dir).filter((name) => !ours.has(name)) : [];
        return added.map((name) => `conflict ${path.join(step.dir, name)}: added since the run, in a folder the run made`);
      }
    }
  });
  if (conflicts.length > 0) {
    conflicts.forEach(out);
    throw new Error('nothing was restored: the files above are not as the run left them');
  }
  let restored = 0;
  /** The copy of a step's file holding the bytes the run found. @param {RewriteStep | FolderJsonStep | DeleteStep} step @param {number} index */
  const copyOf = (step, index) => {
    const found = rebacked.get(index);
    return found ? rebackedPathOf(backupDir, index, found.before) : backupPathOf(roots, backupDir, step.file);
  };
  plan.steps.map((step, index) => ({ step, index })).reverse().forEach(({ step, index }) => {
    switch (step.kind) {
      case 'rewrite':
      case 'folder-json': {
        const { before, after } = rebacked.get(index) ?? step;
        if (hashOf(step.file) !== after) return;
        const copy = copyOf(step, index);
        // Stat before reading: the read itself moves atime on a relatime mount.
        const stat = fs.statSync(copy);
        const bytes = fs.readFileSync(copy);
        if (sha256(bytes) !== before) throw new Error(`${copy} is not the file the run backed up`);
        writeKeepingTimes(step.file, bytes, stat);
        out(`restore ${step.file}`);
        break;
      }
      case 'delete':
        if (lstatOrNone(step.file)) return;
        copyTree(copyOf(step, index), step.file);
        out(`restore ${step.file}`);
        break;
      case 'move':
        if (lstatOrNone(step.from)) return;
        rename(step.to, step.from);
        out(`move ${step.to} -> ${step.from}`);
        break;
      case 'mkdir':
        if (!fs.existsSync(step.dir)) return;
        fs.rmdirSync(step.dir);
        out(`remove ${step.dir}`);
    }
    restored++;
  });
  journal(backupDir, { phase: 'restored' });
  out(restored === 0 ? 'nothing to do' : `summary: restored ${restored} steps`);
  return 0;
}

/** src/shared/desktop-user-data.ts electronUserData for DESKTOP_APP_NAME, by the platform rule. */
function defaultUserData() {
  if (win32) return path.join(process.env['APPDATA'] || path.join(os.homedir(), 'AppData', 'Roaming'), 'damocles');
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'damocles');
  const xdg = process.env['XDG_CONFIG_HOME'];
  return path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config'), 'damocles');
}

/** @param {string} home @param {string} userData @returns {Roots} */
function rootsOf(home, userData) {
  const damocles = path.join(home, '.damocles');
  const designs = path.join(damocles, 'designs');
  return {
    home,
    userData,
    damocles,
    designs,
    stateRoot: path.join(designs, '.state'),
    sessions: path.join(damocles, 'pi', 'agent', 'sessions'),
    repos: path.join(damocles, 'pi', 'checkpoints', 'folders'),
    backups: path.join(damocles, 'backups'),
  };
}

/** @param {readonly string[]} argv */
function parseArgs(argv) {
  /** @type {'dry run' | 'apply' | 'restore'} */
  let mode = 'dry run';
  /** @type {Record<string, string>} */
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    if (arg === '--apply' || arg === '--restore') {
      if (mode !== 'dry run') throw new UsageError('--apply and --restore exclude each other');
      mode = arg === '--apply' ? 'apply' : 'restore';
      if (arg === '--apply') continue;
    } else if (arg !== '--home' && arg !== '--user-data') {
      throw new UsageError(`unknown argument ${arg}`);
    }
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new UsageError(`${arg} needs a value`);
    values[arg] = value;
  }
  const home = values['--home'];
  const userData = values['--user-data'];
  // A fixture home must never meet this computer's real app data.
  if (home !== undefined && userData === undefined) throw new UsageError('--home needs --user-data too');
  return { mode, backup: values['--restore'], home: path.resolve(home ?? os.homedir()), userData: path.resolve(userData ?? defaultUserData()) };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const roots = rootsOf(args.home, args.userData);
  if (args.mode === 'restore' && args.backup !== undefined) {
    out(`mode: restore ${path.resolve(args.backup)}`);
    return restore(roots, path.resolve(args.backup));
  }
  out(`mode: ${args.mode}`);
  out(`user data: ${roots.userData}`);
  return args.mode === 'apply' ? apply(roots) : dryRun(roots);
}

try {
  process.exitCode = main();
} catch (err) {
  if (err instanceof UsageError) {
    process.stderr.write(`${USAGE}\n${err.message}\n`);
    process.exitCode = EXIT_USAGE;
  } else if (err instanceof RefusedError) {
    process.exitCode = EXIT_RUNNING;
  } else {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = EXIT_FAILED;
  }
}

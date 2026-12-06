import { spawn } from 'node:child_process';
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutoCheckpointProducer } from '../../src/core/pi-session/checkpoints/auto-checkpoint';
import { getCheckpointEntries } from '../../src/core/pi-session/checkpoints/checkpoint-entry';
import { folderIdFor } from '../../src/core/pi-session/checkpoints/folder-id';
import { withRepoLock } from '../../src/core/pi-session/checkpoints/lock';
import { folderRepoIdsOf, getFolderRepoDir } from '../../src/core/pi-session/checkpoints/resolver';
import type { CheckpointEntryV3 } from '../../src/core/pi-session/checkpoints/types';
import { approvedDesignVersion, approvedVersionAfterLink, designRoleOf, unansweredVersionPause } from '../../src/core/design/design-entries';
import { designFolderOf, designStateDirOf } from '../../src/core/design/design-paths';
import { readDesignLink } from '../../src/core/design/design-state';
import { withFolderLock } from '../../src/core/page-folders/folder-lock';
import {
  DAMOCLES_CHECKPOINT_ENTRY,
  DAMOCLES_DESIGN_ENTRY,
  DAMOCLES_DESIGN_LINK_ENTRY,
  DAMOCLES_DESIGN_RESULT,
} from '../../src/core/pi-session/session-store/constants';
import { acquireSessionLease, releaseSessionLease, type SessionLeaseHolder } from '../../src/core/pi-session/session-store/session-lease';
import { parsePanels } from '../../src/desktop/main/panel-state-store';
import { isDesignFolderId, OWN_DESIGN_NAME } from '../../src/shared/design-paths';
import { DESKTOP_APP_NAME, electronUserData } from '../../src/shared/desktop-user-data';
import { pageFolderId, parsePageFolderId } from '../../src/shared/page-folder-id';

// A design folder of the old layout, `designs/<id>`, is no design folder now, so a tree there is Damocles' own whole; the builds
// that used that layout checkpointed it, and the fixture takes its turns as they did.
const oldLayout = vi.hoisted(() => ({ snapshots: false }));
vi.mock('../../src/core/pi-session/checkpoints/exclusions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/core/pi-session/checkpoints/exclusions')>();
  return {
    ...actual,
    ownPathsIn: (tree: string) => (oldLayout.snapshots ? Promise.resolve({ own: [] }) : actual.ownPathsIn(tree)),
    ownFilesIn: (tree: string) => (oldLayout.snapshots ? Promise.resolve([]) : actual.ownFilesIn(tree)),
  };
});

// The script runs as a child process against a fixture at the test's own home, where core's DAMOCLES_HOME_DIR points, so
// core's real checkpoint and branch readers can read what the script wrote.

const SCRIPT = path.join(__dirname, '..', 'migrate-design-folders.mjs');
const HOME = os.homedir();
const DAMOCLES = path.join(HOME, '.damocles');
const DESIGNS = path.join(DAMOCLES, 'designs');
const SESSIONS = path.join(DAMOCLES, 'pi', 'agent', 'sessions', '--project--');
const PROJECT = path.join(HOME, 'project');
const USER_DATA = path.join(HOME, 'user-data');
const TEMPLATE = path.join(os.tmpdir(), 'migrate-design-folders-template');
const MIRROR = path.join(USER_DATA, 'remote', 'prod-1', 'mirror', '--srv-app--');
// Every fixture file carries this mtime, so a rewrite that loses it shows.
const T0 = new Date('2025-03-04T05:06:07.000Z');

const h8 = (value: string): string => crypto.createHash('sha256').update(value).digest('hex').slice(0, 8);

// pi's session ids are uuidv7.
const P1 = '019a0000-0000-7000-8000-000000000001';
const DC1 = '019a0000-0000-7000-8000-000000000002';
const F = '019a0000-0000-7000-8000-000000000003';
const P2 = '019a0000-0000-7000-8000-000000000004';
const P2B = '019a0000-0000-7000-8000-000000000005';
const DC2 = '019a0000-0000-7000-8000-000000000006';
const P3 = '019a0000-0000-7000-8000-000000000007';
const DC3 = '019a0000-0000-7000-8000-000000000008';
const REMOTE = '019a0000-0000-7000-8000-000000000009';
const NO_DESIGN = '019a0000-0000-7000-8000-00000000000a';
// Every plan approval of a build with old-layout designs stamped null where its chat had no design.
const NULL_STAMP = '019a0000-0000-7000-8000-00000000000b';

// The old shapes: a parent's plan file stem, and a fork's `<base>-f<8 hex of the fork session>`.
const PLAIN = `contacts-list-${h8(P1)}`;
const FORK = `${PLAIN}-f${h8(F)}`;
const CARRIED = `pricing-${h8(P2)}`;
const ORPHANED = `settings-${h8(P3)}`;
const OLD_IDS = [PLAIN, FORK, CARRIED, ORPHANED] as const;

const own = (chatId: string): string => pageFolderId(chatId, OWN_DESIGN_NAME)!;
const NEW_ID: Readonly<Record<string, string>> = { [PLAIN]: own(P1), [FORK]: own(F), [CARRIED]: own(P2), [ORPHANED]: own(P3) };

const oldFolder = (id: string): string => path.join(DESIGNS, id);
const oldState = (id: string): string => path.join(DESIGNS, '.state', id);
const sessionFile = (id: string): string => path.join(SESSIONS, `2025-03-04T05-06-07-000Z_${id}.jsonl`);
const SCREEN = (folder: string): string => path.join(folder, 'screens', 'S1-contacts.html');
const SCREEN_TABLE = '<html data-ds-screen="S1"><table></table></html>\n';
const SCREEN_CARDS = '<html data-ds-screen="S1"><ul></ul></html>\n';
const JOURNEY = { schemaVersion: 1, screen: 'S1', file: 'screens/S1-contacts.html', steps: [] };
// A torn line: kept byte for byte.
const TORN = '{"type":"message","id":"torn","message":{"role":"assistant","content":[{"type":"text","text":"half';

interface Run {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly lines: readonly string[];
}

function run(...args: string[]): Promise<Run> {
  return runAt(HOME, args);
}

// Preloaded into the script's process: the nth fs.renameSync fails, or succeeds and then fails as a crash before the run records
// it would; fs.rmSync of a path holding a text fails with EPERM, as Windows refuses an open file.
const FAULTS = path.join(os.tmpdir(), 'migrate-design-folders-faults.cjs');
const FAULTS_SOURCE = `const fs = require('node:fs');
const { syncBuiltinESMExports } = require('node:module');
const failAt = Number(process.env.MIGRATE_FAIL_RENAME_AT || 0);
const crashAfter = Number(process.env.MIGRATE_CRASH_AFTER_RENAME || 0);
const failRm = process.env.MIGRATE_FAIL_RM_MATCHING;
const { renameSync, rmSync } = fs;
let renames = 0;
fs.renameSync = (from, to) => {
  renames++;
  if (renames === failAt) throw Object.assign(new Error('injected failure renaming ' + from), { code: 'EIO' });
  renameSync(from, to);
  if (renames === crashAfter) throw Object.assign(new Error('injected crash after renaming ' + from), { code: 'EIO' });
};
fs.rmSync = (file, options) => {
  if (failRm && String(file).includes(failRm)) throw Object.assign(new Error('EPERM: operation not permitted, unlink ' + file), { code: 'EPERM' });
  return rmSync(file, options);
};
syncBuiltinESMExports();
`;

interface Faults {
  readonly renameAt?: number;
  readonly crashAfterRename?: number;
  readonly rmMatching?: string;
}

function runWithFaults(faults: Faults, ...args: string[]): Promise<Run> {
  const env = {
    ...process.env,
    MIGRATE_FAIL_RENAME_AT: String(faults.renameAt ?? 0),
    MIGRATE_CRASH_AFTER_RENAME: String(faults.crashAfterRename ?? 0),
    MIGRATE_FAIL_RM_MATCHING: faults.rmMatching ?? '',
  };
  return runAt(HOME, args, { env, preload: ['--require', FAULTS] });
}

function runAt(home: string, args: readonly string[], options: { readonly env?: NodeJS.ProcessEnv; readonly preload?: readonly string[] } = {}): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(options.preload ?? []), SCRIPT, '--home', home, '--user-data', USER_DATA, ...args], { env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, lines: stdout.split(/\r?\n/).filter((line) => line !== '') }));
  });
}

const line = (value: unknown): string => JSON.stringify(value);
let entrySeq = 0;
const entry = (fields: Record<string, unknown>): Record<string, unknown> => ({ id: `e${++entrySeq}`, parentId: null, timestamp: T0.toISOString(), ...fields });
const header = (id: string): Record<string, unknown> => ({ type: 'session', version: 3, id, timestamp: T0.toISOString(), cwd: PROJECT });
const user = (text: string): Record<string, unknown> => entry({ type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
const custom = (customType: string, data: unknown): Record<string, unknown> => entry({ type: 'custom', customType, data });
const role = (designId: string, parentSessionId: string | null): Record<string, unknown> =>
  custom(DAMOCLES_DESIGN_ENTRY, { v: 1, designId, folder: oldFolder(designId), parentSessionId, ruleSet: 'full', title: 'Contacts list' });
const link = (designId: string, parentSessionId: string): Record<string, unknown> =>
  custom(DAMOCLES_DESIGN_LINK_ENTRY, { v: 1, designId, folder: oldFolder(designId), parentSessionId, title: 'Contacts list' });
const result = (designId: string, version: number, extra: Record<string, unknown> = {}): Record<string, unknown> => entry({
  type: 'custom_message', customType: DAMOCLES_DESIGN_RESULT, content: `Design finished · v${version}`, display: true,
  details: { designId, version, title: 'Contacts list', folder: oldFolder(designId), screens: [], decisions: [], journeys: [], changes: [], ...extra },
});
const approval = (designVersion: unknown): Record<string, unknown> => entry({
  type: 'message',
  message: { role: 'toolResult', toolCallId: `call-${entrySeq}`, toolName: 'ExitPlanMode', content: [{ type: 'text', text: 'Approved' }], isError: false, details: { planVersion: 1, designVersion } },
});
const checkpoint = (record: CheckpointEntryV3): Record<string, unknown> => custom(DAMOCLES_CHECKPOINT_ENTRY, record);

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const writeJson = (file: string, value: unknown): void => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
/** A session file whose entries each name the one before as parent, as pi appends them; a string is written as it is. */
function writeSession(id: string, entries: ReadonlyArray<Record<string, unknown> | string>): void {
  let parentId: unknown = null;
  const lines = entries.map((each) => {
    if (typeof each === 'string') return each;
    if (each['type'] === 'session') return line(each);
    const chained = { ...each, parentId };
    parentId = each['id'];
    return line(chained);
  });
  writeFile(sessionFile(id), `${lines.join('\n')}\n`);
}

/** One turn of a design chat in its folder repo, through core's producer: the before-commit holds the folder as `during` found it. */
async function designTurn(folder: string, sessionId: string, during: () => void): Promise<CheckpointEntryV3> {
  const producer = new AutoCheckpointProducer({
    sessionId,
    sessionFile: sessionFile(sessionId),
    cwd: folder,
    capturesTracked: false,
    maxFileSizeBytes: () => 25 * 1024 * 1024,
    createTurnId: () => `turn-${sessionId}`,
    now: () => T0,
  });
  oldLayout.snapshots = true;
  try {
    const started = await producer.turnStart({ userEntryId: `u-${sessionId}`, prompt: 'p' });
    if (!started.ok) throw new Error(started.message);
    during();
    const finalized = await producer.finalizeRun();
    if (!finalized.ok || finalized.record.kind !== 'checkpoint' || finalized.record.v !== 3) throw new Error('no v3 checkpoint');
    return finalized.record;
  } finally {
    oldLayout.snapshots = false;
    producer.dispose();
  }
}

function designFolder(id: string, screen: string): void {
  const folder = oldFolder(id);
  writeFile(path.join(folder, 'design.md'), '# Contacts\r\n');
  writeFile(SCREEN(folder), screen);
  writeFile(path.join(folder, 'decisions.md'), '# Decisions\n');
  writeJson(path.join(folder, 'manifest.json'), { schemaVersion: 1, designId: id, title: 'Contacts list', version: 2, fidelity: 'static' });
  writeJson(path.join(folder, 'screens', 'S1-contacts.journey.json'), JOURNEY);
}

function stateFolder(id: string, parentSessionId: string | null, designSessionId: string): void {
  const state = oldState(id);
  writeJson(path.join(state, 'link.json'), { schemaVersion: 1, designId: id, folder: oldFolder(id), title: 'Contacts list', parentSessionId, designSessionId, superseded: [] });
  writeJson(path.join(state, 'versions', 'v1.json'), { schemaVersion: 1, version: 1, designId: id, title: 'Contacts list', sessionId: designSessionId, summary: `See ${oldFolder(id)}` });
  writeJson(path.join(state, 'checks', 'widths.json'), { designId: id, screens: {} });
  if (parentSessionId) writeJson(path.join(state, 'briefs', 'b1.json'), { schemaVersion: 1, briefId: 'b1', seq: 1, parentSessionId, designSessionId, text: 'Design it.', reopened: false, createdAt: T0.toISOString() });
}

/** Every entry below `root` (`backups/` left out when asked): a file's sha256 and mtime, a directory, or a link's target. */
interface SnapshotOptions {
  readonly withoutBackups?: boolean;
  readonly dirMtimes?: boolean;
  /** Leaves out lock folders, whose holders refresh their mtimes. */
  readonly withoutLocks?: boolean;
}

const LOCK_ENTRY = /(?:^|\/)(?:locks|[^/]*\.lock|\.checkpoint-lock)(?:\/|$)/;

function snapshot(root: string, options: SnapshotOptions = {}): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, prefix: string): void => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      if ((options.withoutBackups && rel === 'backups') || (options.withoutLocks && LOCK_ENTRY.test(rel))) continue;
      const full = path.join(dir, dirent.name);
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(full)}`;
      else if (stat.isDirectory()) {
        out[rel] = options.dirMtimes ? `dir ${Math.floor(stat.mtimeMs)}` : 'dir';
        walk(full, rel);
      } else out[rel] = `file ${crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')} ${Math.floor(stat.mtimeMs)}`;
    }
  };
  walk(root, '');
  return out;
}

const trees = (options?: SnapshotOptions): { home: Record<string, string>; userData: Record<string, string> } =>
  ({ home: snapshot(DAMOCLES, options), userData: snapshot(USER_DATA, options) });

const readEntries = (file: string): unknown[] => fs.readFileSync(file, 'utf8').split('\n').filter((text) => text !== '').flatMap((text) => {
  try {
    return [JSON.parse(text) as unknown];
  } catch {
    return [];
  }
});

/** Every file below `root` whose text holds `needle`, as a path relative to `root`. */
function filesHolding(root: string, needle: string, skip: (rel: string) => boolean): string[] {
  const found: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? dirent.name : `${prefix}/${dirent.name}`;
      if (skip(rel)) continue;
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) walk(full, rel);
      else if (dirent.isFile() && fs.readFileSync(full, 'latin1').includes(needle)) found.push(rel);
    }
  };
  walk(root, '');
  return found;
}

const oldRepoId = (id: string): string => folderIdFor(oldFolder(id));
const newFolderOf = (id: string): string => designFolderOf(NEW_ID[id]!);
const newRepoId = (id: string): string => folderIdFor(newFolderOf(id));

let plainTurn: CheckpointEntryV3;

/** The fixture home and user data; built once with real checkpoint repos, then copied in place for every test. */
async function buildFixture(): Promise<void> {
  fs.mkdirSync(PROJECT, { recursive: true });
  for (const id of OLD_IDS) designFolder(id, SCREEN_TABLE);
  stateFolder(PLAIN, P1, DC1);
  stateFolder(FORK, null, F);
  // A main-chat rewind carried the design (D70): the rewound chat is its parent now, while the id still hashes the first chat.
  stateFolder(CARRIED, P2B, DC2);
  stateFolder(ORPHANED, P3, DC3);

  // The plain design's turn moved its screen from a table to cards; the carried one's turn changed nothing.
  plainTurn = await designTurn(oldFolder(PLAIN), DC1, () => fs.writeFileSync(SCREEN(oldFolder(PLAIN)), SCREEN_CARDS));
  const carriedTurn = await designTurn(oldFolder(CARRIED), DC2, () => undefined);

  const toolPath = SCREEN(oldFolder(PLAIN));
  const spellings = process.platform === 'win32'
    ? [toolPath.split(path.sep).join('/'), path.join(DAMOCLES, 'DESIGNS', PLAIN, 'design.md')]
    : [];
  writeSession(P1, [
    header(P1),
    user('Design the contacts page'),
    link(PLAIN, P1),
    result(PLAIN, 1),
    approval({ designId: PLAIN, version: 1 }),
    result(PLAIN, 2, { versionPause: { fromVersion: 1 } }),
  ]);
  writeSession(DC1, [
    header(DC1),
    role(PLAIN, P1),
    user('Lay out the contacts as cards'),
    entry({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'w1', name: 'write', arguments: { path: toolPath, content: SCREEN_CARDS } }] } }),
    TORN,
    entry({ type: 'message', message: { role: 'toolResult', toolCallId: 'w1', toolName: 'write', content: [{ type: 'text', text: `Wrote ${toolPath}` }], isError: false } }),
    ...spellings.map((spelled, index) => entry({ type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: `r${index}`, name: 'read', arguments: { path: spelled } }] } })),
    checkpoint(plainTurn),
  ]);
  // Fork from here copied the branch, then appended the fork's own role entry, which decides.
  writeSession(F, [header(F), role(PLAIN, P1), checkpoint(plainTurn), role(FORK, null)]);
  writeSession(P2, [header(P2), user('Price it'), link(CARRIED, P2), approval(null)]);
  writeSession(P2B, [header(P2B), user('Price it'), link(CARRIED, P2), approval(null), link(CARRIED, P2B)]);
  writeSession(DC2, [header(DC2), role(CARRIED, P2), checkpoint(carriedTurn)]);
  // The orphaned design's parent session file was deleted.
  writeSession(DC3, [header(DC3), role(ORPHANED, P3)]);
  writeSession(NO_DESIGN, [header(NO_DESIGN), user('No design here')]);
  writeSession(NULL_STAMP, [header(NULL_STAMP), user('Plan it'), approval(null)]);

  // A plain design's old id is its parent's plan file stem, so the plan files keep that name.
  writeFile(path.join(DAMOCLES, 'plans', `${PLAIN}.md`), '# Plan\n');
  writeFile(path.join(DAMOCLES, 'plans', `${CARRIED}.md`), '# Plan\n');
  writeFile(path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db'), 'sqlite');
  writeFile(path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db-wal'), 'wal');

  writeJson(path.join(USER_DATA, 'panels.json'), {
    version: 2,
    chats: [
      { panelId: 'panel-1', state: { sessionId: DC1 }, pages: [], designTabs: [{ designId: PLAIN, relPath: 'screens/S1-contacts.html', width: 1280 }] },
      { panelId: 'panel-2', state: { sessionId: F }, pages: [], designTabs: [{ designId: FORK, relPath: 'screens/S1-contacts.html' }] },
    ],
    lastChats: [],
  });
  writeFile(path.join(MIRROR, `2025-03-04T05-06-07-000Z_${REMOTE}.jsonl`), `${line(header(REMOTE))}\n${line(role(`remote-${h8(REMOTE)}`, null))}\n`);
  writeFile(path.join(MIRROR, '2025-03-04T05-06-07-000Z_plain.jsonl'), `${line(header('plain'))}\n${line(user('hi'))}\n`);

  const stamp = (root: string): void => {
    for (const dirent of fs.readdirSync(root, { withFileTypes: true, recursive: true })) {
      const full = path.join(dirent.parentPath, dirent.name);
      if (dirent.isFile() && !full.includes(`${path.sep}checkpoints${path.sep}`)) fs.utimesSync(full, T0, T0);
    }
  };
  stamp(DAMOCLES);
  stamp(USER_DATA);
  fs.writeFileSync(FAULTS, FAULTS_SOURCE);
  fs.rmSync(TEMPLATE, { recursive: true, force: true });
  fs.cpSync(DAMOCLES, path.join(TEMPLATE, 'home'), { recursive: true, preserveTimestamps: true });
  fs.cpSync(USER_DATA, path.join(TEMPLATE, 'user-data'), { recursive: true, preserveTimestamps: true });
}

function resetFixture(): void {
  fs.rmSync(DAMOCLES, { recursive: true, force: true });
  fs.rmSync(USER_DATA, { recursive: true, force: true });
  fs.cpSync(path.join(TEMPLATE, 'home'), DAMOCLES, { recursive: true, preserveTimestamps: true });
  fs.cpSync(path.join(TEMPLATE, 'user-data'), USER_DATA, { recursive: true, preserveTimestamps: true });
}

const backupOf = (applied: Run): string => {
  const backup = applied.lines.find((each) => each.startsWith('backup '));
  expect(backup, applied.stdout).toBeDefined();
  return backup!.slice('backup '.length);
};

describe('migrate-design-folders.mjs', { timeout: 120_000 }, () => {
  beforeAll(buildFixture, 120_000);
  beforeEach(resetFixture);

  it('starts from ids core refuses, whose new ids core accepts, and repos at the ids core derived for the old folders', () => {
    for (const id of OLD_IDS) {
      expect(isDesignFolderId(id), id).toBe(false);
      expect(isDesignFolderId(NEW_ID[id]!), id).toBe(true);
      expect(parsePageFolderId(NEW_ID[id]!)?.name, id).toBe(OWN_DESIGN_NAME);
    }
    expect(plainTurn.folderId).toBe(oldRepoId(PLAIN));
    for (const id of [PLAIN, CARRIED]) expect(fs.existsSync(path.join(getFolderRepoDir(oldRepoId(id)), 'folder.json')), id).toBe(true);
  });

  it('dry run lists every action and changes nothing', async () => {
    const before = trees({ dirMtimes: true });
    const dry = await run();
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(trees({ dirMtimes: true })).toEqual(before);
    expect(dry.lines[0]).toBe('mode: dry run');
    expect(dry.stdout).not.toMatch(/^backup /m);
    expect(dry.lines).toEqual(expect.arrayContaining([
      `design ${PLAIN} -> ${own(P1)} owner ${P1} by hash-link`,
      `design ${FORK} -> ${own(F)} owner ${F} by hash-role`,
      `design ${CARRIED} -> ${own(P2)} owner ${P2} by hash-link`,
      `design ${ORPHANED} -> ${own(P3)} owner ${P3} by link-parent`,
    ]));
    for (const id of OLD_IDS) {
      expect(dry.lines, id).toContain(`move ${oldFolder(id)} -> ${newFolderOf(id)}`);
      expect(dry.lines, id).toContain(`move ${oldState(id)} -> ${designStateDirOf(NEW_ID[id]!)}`);
    }
    for (const id of [PLAIN, CARRIED]) {
      expect(dry.lines, id).toContain(`move ${getFolderRepoDir(oldRepoId(id))} -> ${getFolderRepoDir(newRepoId(id))}`);
    }
    for (const id of [P1, DC1, F, P2, P2B, DC2, DC3]) expect(dry.stdout, id).toMatch(new RegExp(`^rewrite ${regexpText(sessionFile(id))} \\(\\d+ changes?\\)$`, 'm'));
    expect(dry.stdout).not.toContain(sessionFile(NO_DESIGN));
    expect(dry.stdout).toMatch(new RegExp(`^rewrite ${regexpText(path.join(USER_DATA, 'panels.json'))} `, 'm'));
    expect(dry.lines.filter((each) => /^rewrite .*link\.json \(/.test(each))).toHaveLength(OLD_IDS.length);
    expect(dry.lines).toEqual(expect.arrayContaining([
      `delete ${path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db')}`,
      `delete ${path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db-wal')}`,
      `delete ${path.join(MIRROR, `2025-03-04T05-06-07-000Z_${REMOTE}.jsonl`)}`,
    ]));
    expect(dry.stdout).not.toContain('_plain.jsonl');
    expect(dry.lines.at(-1)).toMatch(/^summary: 4 designs, \d+ moves, \d+ rewrites, 3 deletes, 0 skipped$/);
  });

  it('--apply moves every design to its owner chat and rewrites every reference, then a second --apply does nothing', async () => {
    const before = trees();
    const repoRegistration = path.join(getFolderRepoDir(oldRepoId(PLAIN)), 'sessions', `${DC1}.json`);
    const registrationMtime = Math.floor(fs.statSync(repoRegistration).mtimeMs);
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.lines[0]).toBe('mode: apply');
    expect(applied.lines.at(-1)).toMatch(/^summary: 4 designs, /);
    expect(applied.stdout).not.toMatch(/^(left|skip|refuse) /m);

    for (const id of OLD_IDS) {
      const newId = NEW_ID[id]!;
      expect(fs.existsSync(oldFolder(id)), id).toBe(false);
      expect(fs.existsSync(oldState(id)), id).toBe(false);
      expect(fs.readFileSync(path.join(newFolderOf(id), 'design.md'), 'utf8')).toBe('# Contacts\r\n');
      expect(JSON.parse(fs.readFileSync(path.join(newFolderOf(id), 'manifest.json'), 'utf8'))).toMatchObject({ designId: newId });
      expect(fs.readFileSync(path.join(newFolderOf(id), 'screens', 'S1-contacts.journey.json'), 'utf8')).toBe(`${JSON.stringify(JOURNEY, null, 2)}\n`);
      const linkFile = await readDesignLink(designStateDirOf(newId));
      expect(linkFile, id).toMatchObject({ designId: newId, folder: newFolderOf(id) });
      expect(JSON.parse(fs.readFileSync(path.join(designStateDirOf(newId), 'versions', 'v1.json'), 'utf8'))).toMatchObject({ designId: newId, summary: `See ${newFolderOf(id)}` });
    }
    expect((await readDesignLink(designStateDirOf(own(P2))))?.parentSessionId).toBe(P2B);
    expect((await readDesignLink(designStateDirOf(own(P3))))?.parentSessionId).toBe(P3);
    expect(fs.readdirSync(DESIGNS).filter((name) => !name.startsWith('.')).sort()).toEqual([P1, F, P2, P3].sort());
    expect(fs.existsSync(path.join(DESIGNS, '.state')) ? fs.readdirSync(path.join(DESIGNS, '.state')) : []).toEqual([]);

    // The checkpoint repos moved to the ids core derives for the new folders, with the registrations' mtimes kept.
    for (const id of [PLAIN, CARRIED]) {
      expect(fs.existsSync(getFolderRepoDir(oldRepoId(id))), id).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(getFolderRepoDir(newRepoId(id)), 'folder.json'), 'utf8'))).toEqual({ path: newFolderOf(id), layout: 1 });
    }
    expect(Math.floor(fs.statSync(path.join(getFolderRepoDir(newRepoId(PLAIN)), 'sessions', `${DC1}.json`)).mtimeMs)).toBe(registrationMtime);

    // Session files keep their place and mtime; their entries name the new ids, folders and repo.
    for (const id of [P1, DC1, F, P2, P2B, DC2, DC3]) expect(Math.floor(fs.statSync(sessionFile(id)).mtimeMs), id).toBe(T0.getTime());
    expect(designRoleOf(readEntries(sessionFile(DC1)))).toMatchObject({ designId: own(P1), folder: newFolderOf(PLAIN), parentSessionId: P1 });
    expect(designRoleOf(readEntries(sessionFile(F)))).toMatchObject({ designId: own(F), folder: newFolderOf(FORK), parentSessionId: null });
    expect(designRoleOf(readEntries(sessionFile(DC3)))).toMatchObject({ designId: own(P3), parentSessionId: P3 });
    expect(getCheckpointEntries(readEntries(sessionFile(F)))).toEqual([{ ...plainTurn, folderId: newRepoId(PLAIN) }]);
    const plainChat = fs.readFileSync(sessionFile(DC1), 'utf8');
    expect(plainChat.split('\n')).toContain(TORN);
    expect(plainChat).toContain(JSON.stringify(SCREEN(newFolderOf(PLAIN))).slice(1, -1));

    // panels.json's preview tabs, as main reads them.
    const panels = parsePanels(fs.readFileSync(path.join(USER_DATA, 'panels.json'), 'utf8'), () => undefined);
    expect(panels.chats.map((chat) => chat.designTabs?.map((tab) => tab.designId))).toEqual([[own(P1)], [own(F)]]);
    expect(Math.floor(fs.statSync(path.join(USER_DATA, 'panels.json')).mtimeMs)).toBe(T0.getTime());

    expect(fs.existsSync(path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db'))).toBe(false);
    expect(fs.existsSync(path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db-wal'))).toBe(false);
    expect(fs.existsSync(path.join(MIRROR, `2025-03-04T05-06-07-000Z_${REMOTE}.jsonl`))).toBe(false);
    expect(snapshot(MIRROR)['2025-03-04T05-06-07-000Z_plain.jsonl']).toBe(snapshot(path.join(TEMPLATE, 'user-data', path.relative(USER_DATA, MIRROR)))['2025-03-04T05-06-07-000Z_plain.jsonl']);
    expect(Math.floor(fs.statSync(sessionFile(NO_DESIGN)).mtimeMs)).toBe(T0.getTime());
    expect(fs.readdirSync(path.join(DAMOCLES, 'plans')).sort()).toEqual([`${CARRIED}.md`, `${PLAIN}.md`].sort());

    // No old id is left outside the backup, in any spelling of its path. A checkpoint repo's git index keeps the old work tree
    // in its untracked-cache ident, which git drops when the ident no longer matches.
    const outsideBackups = (rel: string): boolean => rel === 'backups';
    for (const id of OLD_IDS) {
      expect(filesHolding(DAMOCLES, id, outsideBackups).filter((rel) => !/^pi\/checkpoints\/folders\/[0-9a-f]{16}\/index$/.test(rel)), id).toEqual([]);
      expect(filesHolding(USER_DATA, id, () => false), id).toEqual([]);
    }
    expect(before.home).not.toEqual(trees().home);

    const afterFirst = trees();
    const again = await run('--apply');
    expect(again.code, again.stdout + again.stderr).toBe(0);
    expect(again.lines.at(-1)).toBe('nothing to do');
    expect(again.stdout).not.toMatch(/^(move|rewrite|delete|write|backup) /m);
    expect(trees()).toEqual(afterFirst);
  });

  it('--restore brings back the tree as it was before --apply, byte for byte', async () => {
    const before = trees({ withoutBackups: true });
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    const backup = backupOf(applied);
    expect(path.dirname(backup)).toBe(path.join(DAMOCLES, 'backups'));
    expect(path.basename(backup)).toMatch(/^migrate-design-folders-\d{8}T\d{6}Z$/);
    const restored = await run('--restore', backup);
    expect(restored.code, restored.stdout + restored.stderr).toBe(0);
    expect(restored.lines[0]).toBe(`mode: restore ${backup}`);
    expect(trees({ withoutBackups: true })).toEqual(before);
  });

  it('--restore refuses, changing nothing, when a folder the run made holds something added since', async () => {
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    writeFile(path.join(DESIGNS, P1, 'notes.md'), 'added after the run\n');
    const before = trees();
    const restored = await run('--restore', backupOf(applied));
    expect(restored.code, restored.stdout + restored.stderr).toBe(1);
    expect(restored.stdout).toMatch(new RegExp(`^conflict ${regexpText(path.join(DESIGNS, P1, 'notes.md'))}: `, 'm'));
    expect(trees()).toEqual(before);
  });

  it('a rewind in a migrated design chat restores the files from its moved repo', async () => {
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    const folder = designFolderOf(designRoleOf(readEntries(sessionFile(DC1)))!.designId);
    expect(folder).toBe(newFolderOf(PLAIN));
    const [turn] = getCheckpointEntries(readEntries(sessionFile(DC1)));
    expect(turn).toMatchObject({ v: 3, folderId: folderIdFor(folder), beforeCommit: plainTurn.beforeCommit });
    expect(folderRepoIdsOf(folder).has((turn as CheckpointEntryV3).folderId)).toBe(true);
    expect(fs.readFileSync(SCREEN(folder), 'utf8')).toBe(SCREEN_CARDS);

    const producer = new AutoCheckpointProducer({
      sessionId: DC1,
      sessionFile: sessionFile(DC1),
      cwd: folder,
      capturesTracked: false,
      maxFileSizeBytes: () => 25 * 1024 * 1024,
      createTurnId: () => 'turn-after',
      now: () => new Date(),
    });
    try {
      expect(await producer.restore(turn!)).toMatchObject({ ok: true });
    } finally {
      producer.dispose();
    }
    expect(fs.readFileSync(SCREEN(folder), 'utf8')).toBe(SCREEN_TABLE);
  });

  it('a D72 pause after migration compares against the converted stamp', async () => {
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    const parent = readEntries(sessionFile(P1));
    expect(approvedDesignVersion(parent)?.stamp).toEqual({ [own(P1)]: 1 });
    expect(unansweredVersionPause(parent, P1)).toEqual({ designId: own(P1), fromVersion: 1, toVersion: 2 });
    // A null stamp stays null, which core reads as no version.
    const stampOn = (sessionId: string): unknown => readEntries(sessionFile(sessionId)).flatMap((each) => {
      const message = (each as { message?: { toolName?: string; details?: { designVersion?: unknown } } }).message;
      return message?.toolName === 'ExitPlanMode' ? [message.details?.designVersion] : [];
    });
    expect(stampOn(P1)).toEqual([{ [own(P1)]: 1 }]);
    expect(stampOn(P2)).toEqual([null]);
    expect(stampOn(P2B)).toEqual([null]);
    // An approval stamped before any version counts as version 0, for the first chat and the one the rewind carried it to.
    expect(approvedVersionAfterLink(readEntries(sessionFile(P2)), P2, own(P2))).toEqual({ designId: own(P2), fromVersion: 0 });
    expect(approvedVersionAfterLink(readEntries(sessionFile(P2B)), P2B, own(P2))).toEqual({ designId: own(P2), fromVersion: 0 });
  });

  it.runIf(process.platform === 'win32')('folds a home spelled in another case onto the repo ids core derives, as folderKey does', async () => {
    const applied = await runAt(HOME.toUpperCase(), ['--apply']);
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    for (const id of [PLAIN, CARRIED]) {
      expect(fs.existsSync(getFolderRepoDir(oldRepoId(id))), id).toBe(false);
      expect(fs.existsSync(path.join(getFolderRepoDir(newRepoId(id)), 'folder.json')), id).toBe(true);
    }
    expect(fs.existsSync(path.join(newFolderOf(PLAIN), 'design.md'))).toBe(true);
  });

  it('skips a design no session owns and one whose target exists, and migrates the rest', async () => {
    const unowned = `notes-${h8('gone')}`;
    designFolder(unowned, SCREEN_TABLE);
    fs.mkdirSync(designFolderOf(own(P2)), { recursive: true });
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(4);
    expect(applied.stdout).toMatch(new RegExp(`^skip ${unowned}: `, 'm'));
    expect(applied.stdout).toMatch(new RegExp(`^skip ${CARRIED}: `, 'm'));
    expect(fs.existsSync(path.join(oldFolder(unowned), 'design.md'))).toBe(true);
    expect(fs.existsSync(path.join(oldFolder(CARRIED), 'design.md'))).toBe(true);
    expect(fs.readdirSync(designFolderOf(own(P2)))).toEqual([]);
    expect(fs.existsSync(path.join(newFolderOf(PLAIN), 'design.md'))).toBe(true);
  });

  it('reports an old id in a design JSON file\'s prose, such as a brief naming its plan file, as a mention', async () => {
    const planFile = path.join(DAMOCLES, 'plans', `${PLAIN}.md`);
    writeJson(path.join(oldState(PLAIN), 'briefs', 'b1.json'), { schemaVersion: 1, briefId: 'b1', seq: 1, parentSessionId: P1, designSessionId: DC1, text: `Design from the plan at ${planFile}.`, reopened: false, createdAt: T0.toISOString() });
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).not.toMatch(/^left /m);
    expect(applied.lines).toContain(`mention ${path.join(designStateDirOf(own(P1)), 'briefs', 'b1.json')}: ${PLAIN}`);
  });

  it('leaves chat worktrees and the voice runtime out of the scan', async () => {
    const inWorktree = path.join(DAMOCLES, 'worktrees', 'project-abc123', 'w1', 'notes.md');
    const inVoice = path.join(DAMOCLES, 'voice', 'runtime', 'notes.md');
    for (const file of [inWorktree, inVoice]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `See ${PLAIN}.\n`);
    }
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).not.toContain(inWorktree);
    expect(applied.stdout).not.toContain(inVoice);
  });

  it('reports an old id held as a whole value in a design JSON file the run does not rewrite as left', async () => {
    writeJson(path.join(oldFolder(PLAIN), 'screens', 'data.json'), { designId: PLAIN });
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(4);
    expect(applied.lines).toContain(`left ${path.join(newFolderOf(PLAIN), 'screens', 'data.json')}: ${PLAIN}`);
  });

  it('leaves an old path in a journey file, which the content hash covers, and reports it as left', async () => {
    const journey = path.join(oldFolder(PLAIN), 'screens', 'S1-contacts.journey.json');
    writeJson(journey, { ...JOURNEY, file: SCREEN(oldFolder(PLAIN)) });
    const bytes = fs.readFileSync(journey);
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(4);
    const moved = path.join(newFolderOf(PLAIN), 'screens', 'S1-contacts.journey.json');
    expect(applied.lines).toContain(`left ${moved}: ${PLAIN}`);
    expect(fs.readFileSync(moved)).toEqual(bytes);
  });

  it('leaves a session whose only plan approval is stamped null untouched and unlisted', async () => {
    const file = sessionFile(NULL_STAMP);
    const bytes = fs.readFileSync(file);
    const dry = await run();
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(dry.stdout).not.toContain(file);
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(0);
    expect(applied.stdout).not.toContain(file);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(Math.floor(fs.statSync(file).mtimeMs)).toBe(T0.getTime());
  });

  it('skips each design a session file that cannot be rewritten names, and migrates the rest', async () => {
    const spaced = '019a0000-0000-7000-8000-00000000000c';
    const torn = '019a0000-0000-7000-8000-00000000000d';
    writeSession(spaced, [header(spaced), line(link(CARRIED, P2)).replace('{"', '{ "')]);
    // A crash tore a multi-byte character after a line naming the fork's folder, whose id holds the plain design's id.
    writeFile(sessionFile(torn), `${line(header(torn))}\n${line(user(`See ${oldFolder(FORK)}`))}\n`);
    fs.appendFileSync(sessionFile(torn), Buffer.from([0xe2, 0x82]));
    const bytes = { spaced: fs.readFileSync(sessionFile(spaced)), torn: fs.readFileSync(sessionFile(torn)) };
    const applied = await run('--apply');
    expect(applied.code, applied.stdout + applied.stderr).toBe(4);
    expect(applied.lines).toContain(`skip ${CARRIED}: ${sessionFile(spaced)} cannot be rewritten (line 2 is not in the form JSON.stringify writes)`);
    expect(applied.lines).toContain(`skip ${FORK}: ${sessionFile(torn)} cannot be rewritten (not valid UTF-8)`);
    expect(applied.lines.filter((each) => each.startsWith('skip '))).toHaveLength(2);
    for (const id of [CARRIED, FORK]) expect(fs.existsSync(path.join(oldFolder(id), 'design.md')), id).toBe(true);
    for (const id of [PLAIN, ORPHANED]) expect(fs.existsSync(path.join(newFolderOf(id), 'design.md')), id).toBe(true);
    expect(fs.readFileSync(sessionFile(spaced))).toEqual(bytes.spaced);
    expect(fs.readFileSync(sessionFile(torn))).toEqual(bytes.torn);
  });

  describe('a run that stops part way', () => {
    let cleanTree: ReturnType<typeof trees> | undefined;
    /** What an uninterrupted --apply leaves outside the backups; the fixture is reset after. */
    const cleanApplied = async (): Promise<ReturnType<typeof trees>> => {
      if (cleanTree) return cleanTree;
      const applied = await run('--apply');
      expect(applied.code, applied.stdout + applied.stderr).toBe(0);
      cleanTree = trees({ withoutBackups: true });
      resetFixture();
      return cleanTree;
    };
    /**
     * Stops an --apply at the rename `at` picks from the plan's rewrite count (rename 1 records the plan, then each rewrite, then
     * each move), before that rename or, with `crash`, after it and before the run records it.
     */
    const stop = async (at: (rewrites: number) => number, crash = false): Promise<{ backup: string; stderr: string }> => {
      const dry = await run();
      const rename = at(dry.lines.filter((each) => /^(rewrite|write) /.test(each)).length);
      const stopped = await runWithFaults(crash ? { crashAfterRename: rename } : { renameAt: rename }, '--apply');
      expect(stopped.code, stopped.stdout + stopped.stderr).toBe(1);
      expect(stopped.stderr).toMatch(/injected (failure|crash after) renaming /);
      return { backup: backupOf(stopped), stderr: stopped.stderr };
    };
    const STOPS: ReadonlyArray<readonly [string, (rewrites: number) => number, boolean, boolean]> = [
      ['in the rewrites', () => 4, false, true],
      ['in the moves', (rewrites) => rewrites + 4, false, false],
      ['after a rewrite, before its record', () => 4, true, true],
      ['after a move, before its record', (rewrites) => rewrites + 4, true, false],
    ];

    it.each(STOPS)('%s finishes on the next --apply as an uninterrupted run would, which --restore undoes', async (_name, at, crash, inRewrites) => {
      const clean = await cleanApplied();
      const before = trees({ withoutBackups: true });
      const { backup, stderr } = await stop(at, crash);
      expect(stderr.includes('.tmp')).toBe(inRewrites);
      const resumed = await run('--apply');
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.lines).toContain(`resume ${backup}`);
      expect(trees({ withoutBackups: true })).toEqual(clean);
      const restored = await run('--restore', backup);
      expect(restored.code, restored.stdout + restored.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(before);
    });

    it.each(STOPS)('%s is undone by --restore, byte for byte', async (_name, at, crash) => {
      const before = trees({ withoutBackups: true });
      const { backup } = await stop(at, crash);
      expect(trees({ withoutBackups: true })).not.toEqual(before);
      const restored = await run('--restore', backup);
      expect(restored.code, restored.stdout + restored.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(before);
    });

    it('whose last journal record a crash tore is finished by the next --apply, and only that one', async () => {
      const before = trees({ withoutBackups: true });
      const applied = await run('--apply');
      expect(applied.code, applied.stdout + applied.stderr).toBe(0);
      const backup = backupOf(applied);
      const afterFirst = trees({ withoutBackups: true });
      const journalFile = path.join(backup, 'journal.jsonl');
      const records = fs.readFileSync(journalFile, 'utf8').split('\n').filter((each) => each !== '');
      expect(records.at(-1)).toBe('{"phase":"complete"}');
      fs.writeFileSync(journalFile, `${records.slice(0, -1).join('\n')}\n{"phase":"comp`);
      const resumed = await run('--apply');
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(resumed.lines).toContain(`resume ${backup}`);
      expect(resumed.stdout).not.toMatch(/^backup again /m);
      expect(trees({ withoutBackups: true })).toEqual(afterFirst);
      const again = await run('--apply');
      expect(again.lines.at(-1), again.stdout + again.stderr).toBe('nothing to do');
      const restored = await run('--restore', backup);
      expect(restored.code, restored.stdout + restored.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(before);
    });

    it('refuses, changing nothing, while two runs are unfinished', async () => {
      const { backup } = await stop(() => 4);
      fs.cpSync(backup, `${backup}-copy`, { recursive: true, preserveTimestamps: true });
      const before = trees();
      const refused = await run('--apply');
      expect(refused.code, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stderr).toContain(`more than one unfinished run: `);
      expect(trees()).toEqual(before);
    });

    it('at a session list cache held open finishes once it is free', async () => {
      const clean = await cleanApplied();
      const cache = path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db');
      const held = await runWithFaults({ rmMatching: 'index.s9.pi-1.5.2.db' }, '--apply');
      expect(held.code, held.stdout + held.stderr).toBe(1);
      expect(held.stderr).toContain(`${cache} is held open (EPERM)`);
      expect(fs.existsSync(cache)).toBe(true);
      const resumed = await run('--apply');
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(clean);
    });

    it('backs up again each file the app changed after the stop, acts on it as found, and --restore returns it to those bytes', async () => {
      // Rename 2 is the first rewrite, so no step ran.
      const { backup } = await stop(() => 2);
      const cache = path.join(DAMOCLES, 'cache', 'session-meta', 'index.s9.pi-1.5.2.db');
      const asked = line(user('Asked after the stop'));
      fs.appendFileSync(sessionFile(P1), `${asked}\n`);
      fs.writeFileSync(cache, 'sqlite, written after the stop');
      const changed = trees({ withoutBackups: true });
      const resumed = await run('--apply');
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      for (const file of [sessionFile(P1), cache]) expect(resumed.stdout).toMatch(new RegExp(`^backup again ${regexpText(file)}: changed since the plan, kept in `, 'm'));
      expect(approvedDesignVersion(readEntries(sessionFile(P1)))?.stamp).toEqual({ [own(P1)]: 1 });
      expect(fs.readFileSync(sessionFile(P1), 'utf8').endsWith(`${asked}\n`)).toBe(true);
      expect(fs.existsSync(cache)).toBe(false);
      const restored = await run('--restore', backup);
      expect(restored.code, restored.stdout + restored.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(changed);
    });

    it('stops at a move whose target was made after the stop, saying what to do, and finishes once it is moved away', async () => {
      const clean = await cleanApplied();
      const { backup } = await stop(() => 4);
      const made = designFolderOf(own(P2));
      writeFile(path.join(made, 'design.md'), '# New\n');
      const refused = await run('--apply');
      expect(refused.code, refused.stdout + refused.stderr).toBe(1);
      expect(refused.stderr).toContain(`cannot move ${oldFolder(CARRIED)} to ${made}: the target exists, made since this run planned the move; move it out of the way, then run --apply again to finish the run, or --restore ${backup} to undo it`);
      fs.rmSync(made, { recursive: true });
      const resumed = await run('--apply');
      expect(resumed.code, resumed.stdout + resumed.stderr).toBe(0);
      expect(trees({ withoutBackups: true })).toEqual(clean);
    });
  });

  describe('refuses while Damocles runs, and changes nothing', () => {
    const refuses = async (condition: RegExp): Promise<Run> => {
      const before = trees({ dirMtimes: true, withoutLocks: true });
      const refused = await run('--apply');
      expect(refused.code, refused.stdout + refused.stderr).toBe(3);
      expect(refused.stdout).toMatch(condition);
      expect(refused.stdout).not.toMatch(/^backup /m);
      expect(trees({ dirMtimes: true, withoutLocks: true })).toEqual(before);
      return refused;
    };

    it('a fresh session lease', async () => {
      const holder: SessionLeaseHolder = { onSessionLeaseLost: () => undefined };
      expect(acquireSessionLease(DC1, holder)).toBe(true);
      try {
        await refuses(/^refuse: session lease: /m);
      } finally {
        releaseSessionLease(DC1, holder);
      }
    });

    it('a stale session lease does not refuse', async () => {
      const lease = path.join(DAMOCLES, 'locks', 'sessions', `${DC1}.lock`);
      fs.mkdirSync(lease, { recursive: true });
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lease, old, old);
      const dry = await run();
      expect(dry.code, dry.stdout + dry.stderr).toBe(0);
      expect(dry.stdout).not.toMatch(/^refuse: /m);
    });

    it.skipIf(process.platform === 'win32')('the desktop app\'s SingletonLock naming a live pid', async () => {
      fs.mkdirSync(USER_DATA, { recursive: true });
      fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(USER_DATA, 'SingletonLock'));
      await refuses(/^refuse: desktop app: .*SingletonLock/m);
    });

    it.runIf(process.platform === 'win32')('the desktop app\'s lockfile held as Chromium holds it', async () => {
      const lockfile = path.join(USER_DATA, 'lockfile');
      // FileShare Read is Chromium's share mode for its instance lockfile.
      const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$f = [IO.File]::Open('${lockfile}', 'OpenOrCreate', 'ReadWrite', 'Read'); [Console]::Out.WriteLine('held'); [Console]::In.ReadLine() | Out-Null; $f.Close()`], { stdio: ['pipe', 'pipe', 'inherit'] });
      try {
        await new Promise<void>((resolve, reject) => {
          holder.on('error', reject);
          holder.on('exit', (code) => reject(new Error(`the lock holder exited with ${code}`)));
          holder.stdout.setEncoding('utf8').on('data', (chunk: string) => chunk.includes('held') && resolve());
        });
        await refuses(/^refuse: desktop app: .*lockfile is held \(EBUSY\)/m);
      } finally {
        holder.stdin.end();
        await new Promise<void>((resolve) => (holder.exitCode !== null ? resolve() : holder.once('exit', () => resolve())));
      }
    });

    it('a server holding its lock whose daemon.lock.owner names a live pid on this host, with the command that ends it', async () => {
      fs.mkdirSync(path.join(DAMOCLES, 'server', 'run-test', 'daemon.lock'), { recursive: true });
      writeFile(path.join(DAMOCLES, 'server', 'run-test', 'daemon.lock.owner'), `${os.hostname()} ${process.pid}\n`);
      // A server has no window, so only a forced taskkill ends it.
      const end = process.platform === 'win32' ? `taskkill /F /PID ${process.pid}` : `kill ${process.pid}`;
      await refuses(new RegExp(`^refuse: server: .*daemon\\.lock\\.owner names pid ${process.pid} on this host; end it with: ${regexpText(end)}$`, 'm'));
    });

    it('a live pid in the owner file of a stale server lock, with no command that would end an unrelated process', async () => {
      writeFile(path.join(DAMOCLES, 'server', 'run-test', 'daemon.lock.owner'), `${os.hostname()} ${process.pid}\n`);
      const refused = await refuses(new RegExp(`^refuse: server: .*daemon\\.lock\\.owner names pid ${process.pid}, `, 'm'));
      expect(refused.stdout).not.toMatch(/end it with/);
    });

    it('a fresh design state lock', async () => {
      await withFolderLock(oldState(PLAIN), () => refuses(/^refuse: design state lock: /m));
    });

    it('a held checkpoint repo lock', async () => {
      await withRepoLock(getFolderRepoDir(oldRepoId(PLAIN)), () => refuses(/^refuse: checkpoint lock: /m));
    });
  });

});

function regexpText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

describe('migrate-design-folders.mjs source', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  // Comments may name anything; only code counts.
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((text) => !text.trim().startsWith('//')).join('\n');

  it('is type-checked JavaScript', () => {
    expect(source.split('\n')[0]?.trim() === '// @ts-check' || source.split('\n')[1]?.trim() === '// @ts-check').toBe(true);
  });

  it('imports only node: built-ins, statically', () => {
    const specifiers = [...code.matchAll(/\b(?:import|export)\s+(?:[^'";]*?\s+from\s+)?['"]([^'"]+)['"]/g)].map((match) => match[1]);
    expect(specifiers.length).toBeGreaterThan(0);
    for (const specifier of specifiers) expect(specifier).toMatch(/^node:[a-z_/]+$/);
    expect(code).not.toMatch(/\bimport\s*\(/);
    expect(code).not.toMatch(/\brequire\s*\(|\bcreateRequire\b/);
  });

  // Debian 12 and Ubuntu 24.04 package Node 18.19. Each entry is an API Node 18.19 lacks, with the version that added it.
  const POST_18: ReadonlyArray<readonly [string, RegExp]> = [
    ['import.meta.dirname / filename (20.11)', /import\.meta\.(?:dirname|filename)/],
    ['fs.glob / globSync (22)', /\bglob(?:Sync)?\s*\(/],
    ['path.matchesGlob (22)', /\bmatchesGlob\b/],
    ['fs.openAsBlob (19.8)', /\bopenAsBlob\b/],
    ['crypto.hash (21.7)', /\bcrypto\.hash\s*\(|\bhash\s*\(\s*['"]sha/],
    ['process.loadEnvFile (21.7)', /\bloadEnvFile\b/],
    ['process.getBuiltinModule (22.3)', /\bgetBuiltinModule\b/],
    ['util.styleText (20.12)', /\bstyleText\b/],
    ['node:sqlite (22.5)', /node:sqlite/],
    ['Array toSorted / toReversed / toSpliced / with (20)', /\.(?:toSorted|toReversed|toSpliced)\s*\(/],
    ['Object.groupBy / Map.groupBy (21)', /\b(?:Object|Map)\.groupBy\b/],
    ['Promise.withResolvers (22)', /\bPromise\.withResolvers\b/],
    ['Array.fromAsync (22)', /\bArray\.fromAsync\b/],
    ['Set methods (22)', /\.(?:union|intersection|difference|symmetricDifference|isSubsetOf|isSupersetOf|isDisjointFrom)\s*\(/],
    ['Iterator helpers (22)', /\bIterator\.from\b|\.values\(\)\s*\.(?:map|filter|take|drop|flatMap|reduce|toArray|forEach|some|every|find)\s*\(/],
    ['String isWellFormed / toWellFormed (20)', /\.(?:isWellFormed|toWellFormed)\s*\(/],
    ['ArrayBuffer transfer (21)', /\.transfer(?:ToFixedLength)?\s*\(/],
    ['AbortSignal.any (20.3)', /\bAbortSignal\.any\b/],
    ['RegExp v flag (20)', /\/[dgimsuy]*v[dgimsuy]*(?=[\s,;).\]])/],
    ['import attributes `with` (18.20)', /\bimport\b[^;]*\bwith\s*\{/],
    ['using declarations (24)', /\b(?:await\s+)?using\s+[A-Za-z_$][\w$]*\s*=/],
    ['navigator global (21)', /\bnavigator\./],
    ['fs.Dirent parentPath (18.20)', /\.parentPath\b/],
  ];

  it.each(POST_18)('uses nothing newer than Node 18: %s', (_name, pattern) => {
    expect(code).not.toMatch(pattern);
  });
});

describe("the script's default user data", () => {
  // The script cannot import TypeScript, so it keeps its own copy of electronUserData; this ties the two together.
  const cases: ReadonlyArray<Readonly<Record<string, string>>> = process.platform === 'win32'
    ? [{ APPDATA: path.join(HOME, 'roaming-elsewhere') }, { APPDATA: '' }]
    : [{ XDG_CONFIG_HOME: path.join(HOME, 'config-elsewhere') }, { XDG_CONFIG_HOME: 'relative-config' }, { XDG_CONFIG_HOME: '' }];

  it.each(cases)('is electronUserData of the packaged app for %o', async (overrides) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-default-home-'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-default-cwd-'));
    const env = { ...process.env, HOME: home, USERPROFILE: home, ...overrides };
    const run = await new Promise<{ code: number | null; stdout: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [SCRIPT], { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
      let stdout = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (stdout += chunk));
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout }));
    });
    const expected = electronUserData(DESKTOP_APP_NAME, { platform: process.platform, env, home });
    expect(run.stdout.split(/\r?\n/).find((each) => each.startsWith('user data: ')), run.stdout).toBe(`user data: ${expected}`);
  });
});

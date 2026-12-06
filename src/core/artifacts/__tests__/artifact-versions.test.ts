import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_DATE_MS } from '../../../shared/date-range';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { contentStore } from '../../page-folders/content-store';
import { createArtifactMeta, readArtifactMeta } from '../artifact-meta';
import { artifactFolderOf } from '../artifact-paths';
import { artifactStateGet, artifactStateSet, flushArtifactStates } from '../artifact-state';
import {
  artifactVersionHistory, latestArtifactVersion, manifestOf, MAX_ARTIFACT_VERSION, pruneArtifactVersions, recordArtifactVersion, restoreArtifactVersion, writeManifestLocked, type ArtifactManifest,
} from '../artifact-versions';

const CHAT = '0190a0b1-0000-7000-8000-000000000501';
const ID = `${CHAT}.page`;
const FOLDER = artifactFolderOf(ID);
const AUTHOR = { chatId: CHAT, chatTitle: 'Release planning', userEntryId: 'user-1' };
// a restore is the user's, from the history, so it names no user message
const USER = { chatId: CHAT, chatTitle: 'Release planning' };
const allow = async (): Promise<void> => undefined;

function write(relPath: string, text: string): void {
  const file = path.join(FOLDER, ...relPath.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

// a volume that keeps `a` and `A` apart (Linux; not NTFS or APFS by default)
const caseSensitive = ((): boolean => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'case-'));
  fs.writeFileSync(path.join(probe, 'a'), '');
  const sensitive = !fs.existsSync(path.join(probe, 'A'));
  fs.rmSync(probe, { recursive: true });
  return sensitive;
})();

const read = (relPath: string): string => fs.readFileSync(path.join(FOLDER, ...relPath.split('/')), 'utf8');
const manifest = (version: number): ArtifactManifest => JSON.parse(fs.readFileSync(path.join(FOLDER, 'versions', `v${version}.json`), 'utf8')) as ArtifactManifest;
const manifests = (): string[] => fs.readdirSync(path.join(FOLDER, 'versions')).filter((name) => name.endsWith('.json')).sort();
const objects = (): string[] => fs.readdirSync(path.join(FOLDER, 'versions', 'objects')).sort();

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('recording a version', () => {
  // a manifest names the chat, so other local users never read it
  it.skipIf(process.platform === 'win32')('writes its manifest readable by its owner only', async () => {
    write('index.html', '<title>First</title>');
    await createArtifactMeta(FOLDER, { title: 'page', project: { key: 'k', path: 'p', name: 'p' }, chatId: CHAT });
    fs.mkdirSync(path.join(FOLDER, 'versions'), { mode: 0o755 });
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toEqual({ version: 1, recorded: true });
    expect(fs.statSync(path.join(FOLDER, 'versions', 'v1.json')).mode & 0o777).toBe(0o600);
  });

  it('stores the agent files as a manifest and objects, skips a tree equal to the latest and refreshes the title', async () => {
    write('index.html', '<title>First</title>');
    write('assets/app.js', 'run()');
    await createArtifactMeta(FOLDER, { title: 'page', project: { key: 'k', path: 'p', name: 'p' }, chatId: CHAT });
    write('state.json', '{"a": 1}\n');
    write('thumbnail.jpg', 'jpeg');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toEqual({ version: 1, recorded: true });
    const v1 = manifest(1);
    expect(v1).toMatchObject({ v: 1, version: 1, chatId: CHAT, chatTitle: 'Release planning', userEntryId: 'user-1', source: 'agent' });
    expect(v1.files.map((file) => file.path)).toEqual(['assets/app.js', 'index.html']);
    expect(fs.readFileSync(path.join(FOLDER, 'versions', 'v1.json'), 'utf8')).toBe(`${JSON.stringify(v1)}\n`);
    expect(objects()).toHaveLength(2);
    expect((await readArtifactMeta(FOLDER))).toMatchObject({ kind: 'meta', meta: { title: 'First' } });
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toEqual({ version: 1, recorded: false });
    write('index.html', '<title>Second</title>');
    expect(await recordArtifactVersion(ID, AUTHOR, 'user')).toEqual({ version: 2, recorded: true });
    expect(objects()).toHaveLength(3);
    expect((await readArtifactMeta(FOLDER))).toMatchObject({ kind: 'meta', meta: { title: 'Second' } });
    expect(await latestArtifactVersion(ID)).toBe(2);
  });

  it('records nothing for an artifact without index.html, nor past the file limit, and never recreates a removed folder', async () => {
    write('assets/only.js', 'x');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    write('index.html', 'x');
    for (let at = 0; at < 256; at++) write(`assets/f${at}.js`, String(at));
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    fs.rmSync(FOLDER, { recursive: true });
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    expect(fs.existsSync(FOLDER)).toBe(false);
  });

  it.runIf(caseSensitive)('records nothing while two agent files differ only in case, which no manifest may hold', async () => {
    write('index.html', 'x');
    write('assets/a.js', 'lower');
    write('assets/A.js', 'upper');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    expect(fs.existsSync(path.join(FOLDER, 'versions'))).toBe(false);
  });

  it.runIf(caseSensitive)('removes by exact path the files a restored version lacks, so a case twin does not stay', async () => {
    write('index.html', 'x');
    write('assets/a.js', 'lower');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    fs.rmSync(path.join(FOLDER, 'assets', 'a.js'));
    write('assets/A.js', 'upper');
    await restoreArtifactVersion(ID, 1, USER);
    expect(fs.readdirSync(path.join(FOLDER, 'assets'))).toEqual(['a.js']);
    expect(manifests()).toHaveLength(3);
  });

  it('takes the next number past every manifest name, a hostile one included, and never overwrites it', async () => {
    write('index.html', 'one');
    fs.mkdirSync(path.join(FOLDER, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(FOLDER, 'versions', 'v7.json'), 'not json');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toEqual({ version: 8, recorded: true });
    expect(fs.readFileSync(path.join(FOLDER, 'versions', 'v7.json'), 'utf8')).toBe('not json');
  });

  it('records nothing once the next number would pass the highest a manifest name holds', async () => {
    write('index.html', 'one');
    fs.mkdirSync(path.join(FOLDER, 'versions'), { recursive: true });
    fs.writeFileSync(path.join(FOLDER, 'versions', `v${MAX_ARTIFACT_VERSION}.json`), 'not json');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    expect(fs.readdirSync(path.join(FOLDER, 'versions'))).toEqual([`v${MAX_ARTIFACT_VERSION}.json`]);
    expect((await artifactVersionHistory(ID, async () => new Map()))!.count).toBe(1);
    const past: ArtifactManifest = { v: 1, version: MAX_ARTIFACT_VERSION + 1, files: [], createdAt: 1, chatId: CHAT, chatTitle: 't', source: 'import' };
    await expect(writeManifestLocked(FOLDER, past)).rejects.toThrow('past the numbers a manifest name holds');
  });

  it('never records through a link planted at versions/ or versions/objects/', async () => {
    write('index.html', 'one');
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(FOLDER, 'versions'), 'junction');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(path.join(FOLDER, 'versions'));
    fs.mkdirSync(path.join(FOLDER, 'versions'));
    fs.symlinkSync(outside, path.join(FOLDER, 'versions', 'objects'), 'junction');
    expect(await recordArtifactVersion(ID, AUTHOR, 'agent')).toBeUndefined();
    expect(fs.readdirSync(outside)).toEqual([]);
    expect(fs.readdirSync(path.join(FOLDER, 'versions'))).toEqual(['objects']);
  });

  it('writes no manifest into a linked versions/', async () => {
    write('index.html', 'one');
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(FOLDER, 'versions'), 'junction');
    const v1: ArtifactManifest = { v: 1, version: 1, files: [], createdAt: 1, chatId: CHAT, chatTitle: 't', source: 'agent' };
    await expect(writeManifestLocked(FOLDER, v1)).rejects.toThrow('not a folder of its own');
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('parses a manifest as hostile, within every bound', () => {
    const good = { v: 1, version: 3, files: [{ path: 'index.html', sha256: 'a'.repeat(64), bytes: 4 }], createdAt: 1, chatId: CHAT, chatTitle: 't', source: 'restore', restoredFrom: 1 };
    expect(manifestOf(good, 3)).toEqual(good);
    expect(manifestOf({ ...good, createdAt: MAX_DATE_MS }, 3)).toBeDefined();
    for (const bad of [
      { ...good, version: 4 },
      { ...good, v: 2 },
      { ...good, source: 'other' },
      { ...good, files: [{ path: 'meta.json', sha256: 'a'.repeat(64), bytes: 4 }] },
      { ...good, files: [{ path: '../x/index.html', sha256: 'a'.repeat(64), bytes: 4 }] },
      { ...good, files: [{ path: 'assets/..\\..\\x.html', sha256: 'a'.repeat(64), bytes: 4 }] },
      { ...good, files: [{ path: 'index.html', sha256: 'A'.repeat(64), bytes: 4 }] },
      { ...good, files: [{ path: 'index.html', sha256: 'a'.repeat(64), bytes: 17 * 1024 * 1024 }] },
      { ...good, files: [{ path: 'index.html', sha256: 'a'.repeat(64), bytes: 1 }, { path: 'INDEX.html', sha256: 'a'.repeat(64), bytes: 1 }] },
      { ...good, chatTitle: 'x'.repeat(121) },
      { ...good, restoredFrom: 0 },
      { ...good, createdAt: '2026' },
      { ...good, createdAt: MAX_DATE_MS + 1 },
    ]) expect(manifestOf(bad, 3), JSON.stringify(bad).slice(0, 120)).toBeUndefined();
  });
});

describe('restoring a version', () => {
  it('records unrecorded changes first, puts the old tree back, removes what it lacks and keeps state.json byte for byte', async () => {
    write('index.html', '<title>One</title>');
    write('assets/a.js', 'a1');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    write('index.html', '<title>Two</title>');
    write('assets/b.js', 'b');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    await artifactStateSet(ID, 'count', '41', allow);
    // a shell's edit no version holds yet
    write('assets/a.js', 'unrecorded');
    const restored = await restoreArtifactVersion(ID, 1, USER);
    expect(restored).toEqual({ version: 4, unrecorded: 3 });
    expect(read('index.html')).toBe('<title>One</title>');
    expect(read('assets/a.js')).toBe('a1');
    expect(fs.existsSync(path.join(FOLDER, 'assets', 'b.js'))).toBe(false);
    expect(manifest(3)).toMatchObject({ source: 'unrecorded' });
    expect(manifest(4)).toMatchObject({ source: 'restore', restoredFrom: 1, chatTitle: 'Release planning' });
    expect(manifest(4)).not.toHaveProperty('userEntryId');
    expect(manifest(4).files).toEqual(manifest(1).files);
    // the unrecorded edit is kept in v3
    expect(await restoreArtifactVersion(ID, 3, USER)).toEqual({ version: 5 });
    expect(read('assets/a.js')).toBe('unrecorded');
    expect(await artifactStateGet(ID, 'count', allow)).toEqual({ json: '41' });
    await flushArtifactStates();
    const state = fs.readFileSync(path.join(FOLDER, 'state.json'));
    await restoreArtifactVersion(ID, 2, USER);
    expect(fs.readFileSync(path.join(FOLDER, 'state.json'))).toEqual(state);
  });

  it('records a new version for a restore whose tree equals the latest version', async () => {
    write('index.html', 'one');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    write('index.html', 'two');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    write('index.html', 'one');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    const objectsBefore = objects();
    expect(await restoreArtifactVersion(ID, 1, USER)).toEqual({ version: 4 });
    expect(manifest(4)).toMatchObject({ source: 'restore', restoredFrom: 1 });
    expect(manifest(4).files).toEqual(manifest(3).files);
    expect(await restoreArtifactVersion(ID, 4, USER)).toEqual({ version: 5 });
    expect(manifest(5)).toMatchObject({ source: 'restore', restoredFrom: 4 });
    expect(objects()).toEqual(objectsBefore);
  });

  it('answers missing for a version not there, and changes nothing when a version\'s object is broken', async () => {
    write('index.html', 'one');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    write('index.html', 'two');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    expect(await restoreArtifactVersion(ID, 9, USER)).toBe('missing');
    const object = manifest(1).files[0]!.sha256;
    fs.writeFileSync(path.join(FOLDER, 'versions', 'objects', object), 'broken');
    write('index.html', 'three');
    await expect(restoreArtifactVersion(ID, 1, USER)).rejects.toThrow();
    expect(read('index.html')).toBe('three');
    expect(manifests()).toEqual(['v1.json', 'v2.json']);
  });

  it('never writes through a link planted at assets/', async () => {
    write('index.html', 'one');
    write('assets/a.js', 'a');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    fs.rmSync(path.join(FOLDER, 'assets'), { recursive: true });
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync(outside, path.join(FOLDER, 'assets'), 'junction');
    write('index.html', 'two');
    await expect(restoreArtifactVersion(ID, 1, USER)).rejects.toThrow('is not a folder');
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});

describe('history and pruning', () => {
  it('lists the versions newest first with each chat\'s current title and the disk size', async () => {
    write('index.html', 'one');
    await recordArtifactVersion(ID, AUTHOR, 'agent');
    write('index.html', 'two');
    await recordArtifactVersion(ID, { chatId: 'gone-chat', chatTitle: 'Old title' }, 'user');
    const history = await artifactVersionHistory(ID, async () => new Map([[CHAT, 'Current title']]));
    expect(history).toMatchObject({ count: 2, rows: [{ version: 2, source: 'user', chatId: 'gone-chat', chatTitle: 'Old title' }, { version: 1, source: 'agent', chatTitle: 'Current title' }] });
    const onDisk = [...manifests().map((name) => path.join(FOLDER, 'versions', name)), ...objects().map((name) => path.join(FOLDER, 'versions', 'objects', name))].reduce((sum, file) => sum + fs.statSync(file).size, 0);
    expect(history!.bytes).toBe(onDisk);
  });

  it('reports the lowest number kept, an unreadable manifest\'s included, which the rows leave out, and 0 with none kept', async () => {
    write('index.html', 'zero');
    expect(await artifactVersionHistory(ID, async () => new Map())).toMatchObject({ count: 0, oldest: 0, rows: [] });
    for (const text of ['one', 'two', 'three']) {
      write('index.html', text);
      await recordArtifactVersion(ID, AUTHOR, 'agent');
    }
    await pruneArtifactVersions(ID, 2);
    fs.writeFileSync(path.join(FOLDER, 'versions', 'v2.json'), '{');
    const history = await artifactVersionHistory(ID, async () => new Map());
    expect(history).toMatchObject({ count: 2, oldest: 2 });
    expect(history!.rows.map((row) => row.version)).toEqual([3]);
  });

  it('deletes the older manifests and keeps every object a remaining manifest names', async () => {
    for (const text of ['one', 'two', 'three']) {
      write('index.html', text);
      write('assets/shared.js', 'shared');
      await recordArtifactVersion(ID, AUTHOR, 'agent');
    }
    expect(await pruneArtifactVersions(ID, 9)).toBe('missing');
    const pruned = await pruneArtifactVersions(ID, 2);
    expect(pruned).toMatchObject({ deleted: 1, latest: 3 });
    expect(manifests()).toEqual(['v2.json', 'v3.json']);
    const named = new Set([2, 3].flatMap((version) => manifest(version).files.map((file) => file.sha256)));
    expect(new Set(objects())).toEqual(named);
    const store = contentStore(path.join(FOLDER, 'versions', 'objects'));
    for (const sha256 of named) expect(await store.read(sha256, 100)).toBeDefined();
    expect(await restoreArtifactVersion(ID, 2, USER)).toEqual({ version: 4 });
    expect(read('index.html')).toBe('two');
  });

  it('sweeps nothing while a remaining manifest does not parse', async () => {
    for (const text of ['one', 'two']) {
      write('index.html', text);
      await recordArtifactVersion(ID, AUTHOR, 'agent');
    }
    fs.writeFileSync(path.join(FOLDER, 'versions', 'v5.json'), '{');
    const before = objects();
    expect(await pruneArtifactVersions(ID, 2)).toMatchObject({ deleted: 1 });
    expect(objects()).toEqual(before);
  });

  it('never deletes or sweeps through a link planted at versions/objects/', async () => {
    for (const text of ['one', 'two']) {
      write('index.html', text);
      await recordArtifactVersion(ID, AUTHOR, 'agent');
    }
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, 'outside');
    fs.renameSync(path.join(FOLDER, 'versions', 'objects'), outside);
    fs.symlinkSync(outside, path.join(FOLDER, 'versions', 'objects'), 'junction');
    const held = fs.readdirSync(outside).sort();
    await expect(pruneArtifactVersions(ID, 2)).rejects.toThrow('not a folder of its own');
    expect(fs.readdirSync(outside).sort()).toEqual(held);
    expect(manifests()).toEqual(['v1.json', 'v2.json']);
  });
});

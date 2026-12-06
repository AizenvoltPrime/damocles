import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_DATE_MS } from '../../../shared/date-range';
import { englishText } from '../../../shared/localized-text';
import { MAX_ARTIFACT_TITLE_CHARS } from '../../../shared/types/artifacts';
import type { ArtifactBundleSummary, BundleSummary } from '../../../shared/types/bundles';
import { BUNDLE_LIMITS, openZip } from '../../bundles';
import { crc32, hexText, S_IFDIR, S_IFLNK, unixMode, zip, type FixtureEntry } from '../../bundles/__tests__/zip-fixture';
import { log } from '../../logger';
import { sha256Of } from '../../page-folders/content-store';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { folderKey } from '../../workspace-folders/folder-key';
import { ArchiveRefusedError } from '../../bundles';
import { readArtifactBundle, sanitizedTools } from '../artifact-bundle';
import { artifactFolderOf, chatArtifactsFolderOf, MAX_ARTIFACTS_PER_CHAT } from '../artifact-paths';
import { artifactStateGet, artifactStateSet, flushArtifactStates } from '../artifact-state';
import { artifactVersionHistory, MAX_ARTIFACT_VERSION, MAX_MANIFEST_BYTES, recordArtifactVersion } from '../artifact-versions';
import { reserveNew } from '../artifact-write-rule';
import { SessionArtifacts, type PreparedArtifactImport } from '../session-artifacts';

vi.mock('../../logger', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../logger')>();
  return { ...real, log: vi.fn(real.log) };
});

const CHAT_A = '0190a0b1-0000-7000-8000-000000000601';
const CHAT_B = '0190a0b1-0000-7000-8000-000000000602';
// its own chat: the write rule's reservations last for minutes in this process
const CHAT_C = '0190a0b1-0000-7000-8000-000000000603';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-bundle-')));
const ID = `${CHAT_A}.chart`;
const allow = async (): Promise<void> => undefined;
const BOMB = new Uint8Array(1024 * 1024).fill(0x61);

function artifacts(chatId: string, chatTitle: string): SessionArtifacts {
  return new SessionArtifacts({
    platform: { settings: { get: (_key: string, fallback?: unknown) => fallback } as never, artifactPages: { open: async () => undefined, changed: () => undefined, openGallery: async () => undefined, versionsChanged: () => undefined, check: async () => ({ errors: [], violations: [] }), render: () => Promise.reject(new Error('no render in this test')) } },
    cwd: () => PROJECT,
    chatId: () => chatId,
    isDesignChat: () => false,
    panelId: () => 'panel-1',
    emit: () => undefined,
    branch: () => [],
    chatTitle: () => chatTitle,
    appendTurn: () => false,
  });
}

/** Chat A's artifact `chart` with two versions, the first under a user message, and a saved state. */
async function chart(): Promise<string> {
  const dir = artifactFolderOf(ID);
  fs.mkdirSync(path.join(dir, 'assets', 'img'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<title>Release chart</title><script src="assets/app.js"></script>');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'run(1)');
  fs.writeFileSync(path.join(dir, 'assets', 'img', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: 'Release chart', project: { key: folderKey(PROJECT), path: PROJECT, name: 'p' }, chatId: CHAT_A, createdAt: 'a', updatedAt: 'a', grants: [{ kind: 'model' }] }));
  await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A', userEntryId: 'entry-a1' }, 'agent');
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'run(2)');
  await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A', userEntryId: 'entry-a2' }, 'agent');
  await artifactStateSet(ID, 'count', '3', allow);
  return dir;
}

async function exported(includeState: boolean): Promise<Uint8Array> {
  const made = await artifacts(CHAT_A, 'Chat A').exportArtifact(ID, { format: 'bundle', includeState, appVersion: '3.7.0' });
  if (!made || 'refused' in made) throw new Error('not exported');
  expect(made.fileName).toBe('chart.damocles-artifact');
  return made.bytes;
}

/** A bundle's entries as fixture entries, names as UTF-8, so a test can change one and zip them again. */
async function entriesOf(bytes: Uint8Array): Promise<FixtureEntry[]> {
  const reader = openZip(bytes, BUNDLE_LIMITS);
  const entries: FixtureEntry[] = [];
  for (const name of reader.names) entries.push({ name: Buffer.from(name, 'latin1').toString('utf8'), data: (await reader.read(name, 64 * 1024 * 1024))!, deflate: true });
  return entries;
}

async function prepare(bytes: Uint8Array, chat = artifacts(CHAT_B, 'Chat B')): Promise<{ readonly summary: BundleSummary; readonly prepared?: PreparedArtifactImport }> {
  return chat.prepareImport(bytes, 'C:\\Downloads\\chart.damocles-artifact');
}

// the reason a bundle is refused, or 'accepted'
async function refusal(bytes: Uint8Array): Promise<string> {
  try {
    const read = await readArtifactBundle(bytes);
    return 'kind' in read ? read.kind : 'accepted';
  } catch (err) {
    if (err instanceof ArchiveRefusedError) return err.reason as string;
    throw err;
  }
}

const json = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));
const replaced = (entries: readonly FixtureEntry[], name: string, change: (entry: FixtureEntry) => FixtureEntry | undefined): FixtureEntry[] =>
  entries.flatMap((entry) => (entry.name === name ? [change(entry)].filter((kept): kept is FixtureEntry => kept !== undefined) : [entry]));

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('an artifact exported in one chat and imported in another', () => {
  it('lands in a new folder with every version under its number, an import version, imported set, no grants and no saved state', async () => {
    await chart();
    const bytes = await exported(false);
    const { summary, prepared } = await prepare(bytes);
    expect(summary).toMatchObject({ kind: 'artifact', title: 'Release chart', versions: 2, size: bytes.length, appVersion: '3.7.0', includesState: false, tools: [{ kind: 'model' }], chatId: CHAT_B });
    const { name, folder } = summary as ArtifactBundleSummary;
    expect(name).toMatch(/^release-chart-[0-9a-f]{8}$/);
    expect(folder).toBe(artifactFolderOf(`${CHAT_B}.${name}`));
    const committed = await artifacts(CHAT_B, 'Chat B').commitImport(prepared!);
    expect(committed).toEqual({ artifactId: `${CHAT_B}.${name}`, title: 'Release chart' });
    expect(fs.readFileSync(path.join(folder, 'assets', 'app.js'), 'utf8')).toBe('run(2)');
    expect(fs.readFileSync(path.join(folder, 'assets', 'img', 'logo.png'))).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
    const meta = JSON.parse(fs.readFileSync(path.join(folder, 'meta.json'), 'utf8'));
    expect(meta).toMatchObject({ title: 'Release chart', chatId: CHAT_B, project: { key: folderKey(PROJECT) }, grants: [], imported: { file: 'chart.damocles-artifact', originalTitle: 'Release chart' } });
    expect(Date.parse(meta.imported.at)).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(folder, 'state.json'))).toBe(false);
    const history = await artifactVersionHistory(`${CHAT_B}.${name}`, async () => new Map());
    expect(history?.rows.map((row) => [row.version, row.source, row.chatTitle])).toEqual([[3, 'import', 'Chat B'], [2, 'agent', 'Chat B'], [1, 'agent', 'Chat B']]);
    // no imported manifest names a message of the chat that exported it
    for (const version of [1, 2, 3]) expect(fs.readFileSync(path.join(folder, 'versions', `v${version}.json`), 'utf8')).not.toContain('userEntryId');
    const info = await artifacts(CHAT_B, 'Chat B').info(`${CHAT_B}.${name}`);
    expect(info).toMatchObject({ title: 'Release chart', imported: true });
    // the source is untouched
    expect(JSON.parse(fs.readFileSync(path.join(artifactFolderOf(ID), 'meta.json'), 'utf8')).imported).toBeUndefined();
  });

  it('carries no title or id of the chats that recorded its versions, and the import names the importing chat', async () => {
    const dir = await chart();
    fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'run(3)');
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Secret plans', userEntryId: 'entry-a3' }, 'agent');
    const bytes = await exported(false);
    for (const entry of (await entriesOf(bytes)).filter((candidate) => candidate.name.startsWith('versions/v'))) {
      const text = new TextDecoder().decode(entry.data);
      expect(text, entry.name).not.toContain('Secret plans');
      expect(text, entry.name).not.toContain('Chat A');
      expect(text, entry.name).not.toContain(CHAT_A);
      expect(text, entry.name).not.toContain('entry-a');
    }
    const { prepared } = await prepare(bytes);
    const { artifactId } = (await artifacts(CHAT_B, 'Chat B').commitImport(prepared!)) as { artifactId: string };
    const history = await artifactVersionHistory(artifactId, async () => new Map());
    expect(history?.rows.map((row) => [row.version, row.source, row.chatId, row.chatTitle])).toEqual([
      [4, 'import', CHAT_B, 'Chat B'], [3, 'agent', CHAT_B, 'Chat B'], [2, 'agent', CHAT_B, 'Chat B'], [1, 'agent', CHAT_B, 'Chat B'],
    ]);
  });

  it('carries the saved state only when the export opted in', async () => {
    await chart();
    const { summary, prepared } = await prepare(await exported(true));
    expect(summary).toMatchObject({ kind: 'artifact', includesState: true });
    const { artifactId } = (await artifacts(CHAT_B, 'Chat B').commitImport(prepared!)) as { artifactId: string };
    expect(await artifactStateGet(artifactId, 'count', allow)).toEqual({ json: '3' });
  });

  it('carries the saved state a page reads: a change still pending, and nothing of a state.json that is no saved state, moved aside and logged', async () => {
    const dir = await chart();
    await flushArtifactStates();
    const stateOf = async (bytes: Uint8Array): Promise<{ readonly includesState: boolean; readonly state?: string }> => {
      const entries = await entriesOf(bytes);
      const text = (name: string): string | undefined => {
        const entry = entries.find((candidate) => candidate.name === name);
        return entry && new TextDecoder().decode(entry.data);
      };
      const state = text('state.json');
      return { includesState: (JSON.parse(text('bundle.json')!) as { includesState: boolean }).includesState, ...(state === undefined ? {} : { state }) };
    };
    // the pending write waits on a timer that never fires here, so only the export's own release lets it land
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await artifactStateSet(ID, 'pending', '"yes"', allow);
      expect(await stateOf(await exported(true))).toEqual({ includesState: true, state: '{\n  "count": 3,\n  "pending": "yes"\n}\n' });
    } finally {
      vi.useRealTimers();
    }
    const corrupt = '{"count": 3,';
    fs.writeFileSync(path.join(dir, 'state.json'), corrupt);
    vi.mocked(log).mockClear();
    expect(await stateOf(await exported(true))).toEqual({ includesState: false });
    expect(fs.existsSync(path.join(dir, 'state.json'))).toBe(false);
    const aside = fs.readdirSync(dir).filter((name) => /^state\.corrupt-\d+\.json$/.test(name));
    expect(aside.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))).toEqual([corrupt]);
    expect(vi.mocked(log).mock.calls.filter((call) => call.includes(ID) && call.includes(path.join(dir, aside[0]!)))).toHaveLength(1);
  });

  it('gives each import of one bundle its own folder', async () => {
    await chart();
    const bytes = await exported(false);
    const first = await prepare(bytes);
    const second = await prepare(bytes);
    expect((first.summary as ArtifactBundleSummary).name).not.toBe((second.summary as ArtifactBundleSummary).name);
    await artifacts(CHAT_B, 'Chat B').commitImport(first.prepared!);
    await artifacts(CHAT_B, 'Chat B').commitImport(second.prepared!);
    expect(fs.readdirSync(chatArtifactsFolderOf(CHAT_B)).filter((entry) => !entry.endsWith('.lock'))).toHaveLength(2);
  });

  it('is refused at the summary and at the commit once the chat holds 100 artifacts', async () => {
    await chart();
    const bytes = await exported(false);
    const { prepared } = await prepare(bytes);
    for (let n = 0; n < MAX_ARTIFACTS_PER_CHAT; n++) fs.mkdirSync(artifactFolderOf(`${CHAT_B}.a${n}`), { recursive: true });
    const late = await prepare(bytes);
    expect(late.summary.kind).toBe('bad');
    expect(late.prepared).toBeUndefined();
    const committed = await artifacts(CHAT_B, 'Chat B').commitImport(prepared!);
    expect(committed && 'refused' in committed && englishText(committed.refused)).toBe('This chat holds 100 artifacts, the most a chat may. Delete one, then import again.');
  });

  it('counts the write rule\'s reservations of new artifacts toward the cap at the commit', async () => {
    await chart();
    const chat = artifacts(CHAT_C, 'Chat C');
    const { prepared } = await prepare(await exported(false), chat);
    for (let n = 0; n < MAX_ARTIFACTS_PER_CHAT; n++) expect(await reserveNew(CHAT_C, `${CHAT_C}.r${n}`)).toBe(true);
    const committed = await chat.commitImport(prepared!);
    expect(committed && 'refused' in committed).toBe(true);
    expect(fs.existsSync(chatArtifactsFolderOf(CHAT_C))).toBe(false);
  });

  it('refuses to export an index.html spelled in another case, which its own import would refuse', async () => {
    const dir = await chart();
    fs.renameSync(path.join(dir, 'index.html'), path.join(dir, 'tmp.html'));
    fs.renameSync(path.join(dir, 'tmp.html'), path.join(dir, 'Index.html'));
    // only a file system that folds case opens Index.html as the page; on any other the folder holds no artifact to export
    const foldsCase = fs.existsSync(path.join(dir, 'index.html'));
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A' }, 'agent');
    const made = await artifacts(CHAT_A, 'Chat A').exportArtifact(ID, { format: 'bundle', includeState: false, appVersion: '3.7.0' });
    if (!foldsCase) {
      expect(made).toBeUndefined();
      return;
    }
    expect(made && 'refused' in made && englishText(made.refused)).toBe('This artifact\'s index.html is spelled in another case, which a bundle cannot carry. Rename it to index.html, then export again.');
  });

  it('refuses to export a file name its own import would refuse', async () => {
    const dir = await chart();
    fs.writeFileSync(path.join(dir, 'assets', 'a\u007f.js'), 'x');
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A' }, 'agent');
    const made = await artifacts(CHAT_A, 'Chat A').exportArtifact(ID, { format: 'bundle', includeState: false, appVersion: '3.7.0' });
    expect(made && 'refused' in made && englishText(made.refused)).toMatch(/^This artifact has a file named .*, which a bundle cannot carry\./);
  });

  it('is not committed by a chat other than the one it was prepared for', async () => {
    await chart();
    const { prepared } = await prepare(await exported(false));
    expect(await artifacts(CHAT_A, 'Chat A').commitImport(prepared!)).toBeUndefined();
    expect(fs.existsSync(chatArtifactsFolderOf(CHAT_B))).toBe(false);
  });

  it('is told apart as a bad bundle with its cause, and as a newer one', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const bad = await prepare(zip(replaced(entries, 'files/assets/app.js', (entry) => ({ ...entry, data: new TextEncoder().encode('evil()') }))));
    expect(bad.summary.kind === 'bad' && englishText(bad.summary.cause)).toBe('The files in this bundle are not its latest version\'s.');
    const newer = await prepare(zip(replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: json({ kind: 'artifact', schemaVersion: 2, appVersion: '9.0.0' }) }))));
    expect(newer.summary).toEqual({ kind: 'newer', schemaVersion: 2, supported: 1, appVersion: '9.0.0' });
    expect(newer.prepared).toBeUndefined();
  });
});

describe('a bundle that is not a well-formed artifact bundle', () => {
  it('is refused for every malformed archive a theme file is refused for', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const first = entries.find((entry) => entry.name === 'files/assets/app.js')!;
    const cases: Array<[string, FixtureEntry[] | Uint8Array]> = [
      ['symlink', replaced(entries, first.name, (entry) => ({ ...entry, madeBy: 3, external: unixMode(S_IFLNK, 0o777) }))],
      ['symlink', replaced(entries, first.name, (entry) => ({ ...entry, madeBy: 0, external: unixMode(S_IFLNK, 0o777) }))],
      ['unexpectedEntry', replaced(entries, first.name, (entry) => ({ ...entry, madeBy: 3, external: unixMode(S_IFDIR, 0o755) }))],
      ['duplicate', [...entries, first]],
      ['corrupt', replaced(entries, first.name, (entry) => ({ ...entry, localName: '../app.js' }))],
      ['encrypted', replaced(entries, first.name, (entry) => ({ ...entry, flags: 0x1 }))],
      ['method', replaced(entries, first.name, (entry) => ({ ...entry, method: 12 }))],
      ['corrupt', replaced(entries, first.name, (entry) => ({ ...entry, crc: crc32(new TextEncoder().encode('other')) }))],
      ['ratio', [...entries, { name: `versions/objects/${sha256Of(BOMB)}`, data: BOMB, deflate: true, declaredSize: 1 }]],
      ['badName', [...entries, { name: `files/assets/${'a'.repeat(1100)}`, data: new Uint8Array(1) }]],
      ['tooManyEntries', [...entries, ...Array.from({ length: BUNDLE_LIMITS.entries }, (_, n) => ({ name: `files/assets/f${n}.txt`, data: new Uint8Array(1) }))]],
      ['tooLarge', new Uint8Array(BUNDLE_LIMITS.archiveBytes + 1)],
      ['notZip', new TextEncoder().encode('PK not really')],
    ];
    for (const [reason, bundle] of cases) expect(await refusal(bundle instanceof Uint8Array ? bundle : zip(bundle)), reason).toBe(reason);
    const zip64 = zip(entries);
    new DataView(zip64.buffer).setUint16(zip64.length - 22 + 10, 0xffff, true);
    expect(await refusal(zip64)).toBe('corrupt');
  });

  it('is refused for a name that could reach outside it, or a path a write tool could not write', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    for (const name of [
      '../bundle.json', 'files/../meta.json', '/files/index.html', 'C:/files/index.html', 'files\\index.html', 'files/./index.html', 'files//index.html',
      'files/a\u0000.html', 'files/assets/a\u0085b.js',
    ]) {
      expect(await refusal(zip([...entries, { name, data: new Uint8Array(1) }])), JSON.stringify(name)).toBe('badName');
    }
    for (const name of [
      'meta.json', 'thumbnail.jpg', 'files/meta.json', 'files/state.json', 'files/versions/v1.json', 'files/assets/a/b/c/d/e.js', 'files/assets/con.txt',
      'files/assets/a.js.', 'files/assets/a:b.js', 'versions/v0.json', 'versions/objects/ABC', 'versions/other', 'readme.md',
    ]) {
      expect(await refusal(zip([...entries, { name, data: new Uint8Array(1) }])), name).toBe('unexpectedEntry');
    }
    expect(await refusal(zip([...entries, { ...entries.find((entry) => entry.name === 'files/assets/app.js')!, name: 'files/assets/APP.js' }]))).toBe('duplicate');
  });

  it('is refused on every host for index.html or assets/ spelled in another case, which an agent on Linux could not edit', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    for (const name of ['files/Index.html', 'files/Assets/x.png', 'files/ASSETS/img/y.png']) {
      expect(await refusal(zip([...entries, { name, data: new Uint8Array(1) }])), name).toBe('unexpectedEntry');
    }
    // the same bundle with assets/ spelled Assets/ in files/ and in every version, which a host that folds case would accept whole
    const respelled = entries.map((entry) => entry.name.startsWith('versions/v')
      ? { ...entry, data: new TextEncoder().encode(new TextDecoder().decode(entry.data).replaceAll('"assets/', '"Assets/')) }
      : { ...entry, name: entry.name.replace(/^files\/assets\//, 'files/Assets/') });
    expect(await refusal(zip(respelled))).toBe('unexpectedEntry');
  });

  it('is refused for a settings, hooks, MCP, pi or git file in any folder of it, in files/ or in an older version', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const refused = async (bytes: Uint8Array): Promise<string> => {
      try {
        await readArtifactBundle(bytes);
      } catch (err) {
        if (err instanceof ArchiveRefusedError) return `${err.reason}: ${englishText(err.text)}`;
        throw err;
      }
      return 'accepted';
    };
    const named = ['assets/.damocles/hooks.json', 'assets/.pi/extensions/x.js', 'assets/.mcp.json', 'assets/.git/config', 'assets/a/.claude/settings.json'];
    for (const name of named) {
      expect(await refused(zip([...entries, { name: `files/${name}`, data: new Uint8Array(1) }])), name)
        .toBe(`controlFile: This bundle holds files/${name}, a settings, hooks, MCP, pi or git file, which a bundle never carries.`);
    }
    const data = new TextEncoder().encode('{}');
    const v1 = JSON.parse(Buffer.from(entries.find((entry) => entry.name === 'versions/v1.json')!.data).toString('utf8')) as { files: unknown[] };
    const tampered = replaced(entries, 'versions/v1.json', (entry) => ({ ...entry, data: json({ ...v1, files: [...v1.files, { path: 'assets/.mcp.json', sha256: sha256Of(data), bytes: data.length }] }) }));
    expect(await refused(zip([...tampered, { name: `versions/objects/${sha256Of(data)}`, data }])))
      .toBe('controlFile: This bundle holds assets/.mcp.json, a settings, hooks, MCP, pi or git file, which a bundle never carries.');
  });

  it('is not exported while a version holds a settings, hooks, MCP, pi or git file', async () => {
    const dir = await chart();
    fs.writeFileSync(path.join(dir, 'assets', '.mcp.json'), '{}');
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A' }, 'agent');
    fs.rmSync(path.join(dir, 'assets', '.mcp.json'));
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A' }, 'agent');
    const made = await artifacts(CHAT_A, 'Chat A').exportArtifact(ID, { format: 'bundle', includeState: false, appVersion: '3.7.0' });
    expect(made && 'refused' in made && englishText(made.refused)).toBe('A version of this artifact holds assets/.mcp.json, a settings, hooks, MCP, pi or git file, which a bundle never carries. Delete the file and the versions that hold it in its history, then export again.');
  });

  it('is refused for a tampered object, a missing object, an object no version names, and files/ unlike the latest version', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const objects = entries.filter((entry) => entry.name.startsWith('versions/objects/'));
    const tampered = objects[0]!;
    expect(await refusal(zip(replaced(entries, tampered.name, (entry) => ({ ...entry, data: new TextEncoder().encode('tampered') }))))).toBe('hashMismatch');
    expect(await refusal(zip(replaced(entries, tampered.name, () => undefined)))).toBe('missingObject');
    const stray = new TextEncoder().encode('stray');
    expect(await refusal(zip([...entries, { name: `versions/objects/${sha256Of(stray)}`, data: stray }]))).toBe('unexpectedEntry');
    expect(await refusal(zip(replaced(entries, 'files/assets/app.js', () => undefined)))).toBe('filesMismatch');
    expect(await refusal(zip([...entries, { name: 'files/assets/extra.js', data: new Uint8Array(1) }]))).toBe('filesMismatch');
    // index.html spelled in another case, which a case-sensitive volume would not serve, so no host carries it
    const v2 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v2.json')!.data));
    const recased = { ...v2, files: v2.files.map((file: { path: string }) => (file.path === 'index.html' ? { ...file, path: 'Index.html' } : file)) };
    const withIndex = replaced(replaced(entries, 'versions/v2.json', (entry) => ({ ...entry, data: json(recased) })), 'files/index.html', (entry) => ({ ...entry, name: 'files/Index.html' }));
    expect(await refusal(zip(withIndex))).toBe('unexpectedEntry');
    // the first version's app.js is no file of the latest
    const v1 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v1.json')!.data));
    const old = v1.files.find((file: { path: string }) => file.path === 'assets/app.js');
    const oldBytes = entries.find((entry) => entry.name === `versions/objects/${old.sha256}`)!.data;
    expect(await refusal(zip(replaced(entries, 'files/assets/app.js', (entry) => ({ ...entry, data: oldBytes }))))).toBe('filesMismatch');
  });

  it('is refused for a bundle.json or a manifest that does not read, or a version count or saved state it does not hold', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const bundleJson = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'bundle.json')!.data));
    const withBundle = (value: unknown): Uint8Array => zip(replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: json(value) })));
    expect(await refusal(zip(replaced(entries, 'bundle.json', () => undefined)))).toBe('badBundle');
    expect(await refusal(zip(replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: new TextEncoder().encode('{ not json') }))))).toBe('badBundle');
    expect(await refusal(withBundle({ ...bundleJson, kind: 'design' }))).toBe('badBundle');
    expect(await refusal(withBundle({ ...bundleJson, schemaVersion: 0 }))).toBe('badBundle');
    expect(await refusal(withBundle({ ...bundleJson, appVersion: '<script>' }))).toBe('badBundle');
    expect(await refusal(withBundle({ ...bundleJson, versions: 3 }))).toBe('badManifest');
    expect(await refusal(withBundle({ ...bundleJson, includesState: true }))).toBe('badState');
    expect(await refusal(withBundle({ ...bundleJson, schemaVersion: 7 }))).toBe('newer');
    expect(await refusal(zip(replaced(entries, 'versions/v1.json', (entry) => ({ ...entry, data: json({ v: 1, version: 2 }) }))))).toBe('badManifest');
    // an older version's path a restore would write: Windows reads its backslashes as separators
    const v1 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v1.json')!.data));
    const climbing = { ...v1, files: v1.files.map((file: { path: string }) => (file.path === 'assets/app.js' ? { ...file, path: 'assets/..\\..\\..\\x.cmd' } : file)) };
    expect(await refusal(zip(replaced(entries, 'versions/v1.json', (entry) => ({ ...entry, data: json(climbing) }))))).toBe('badManifest');
    expect(await refusal(zip([...entries, { name: 'state.json', data: json({ count: 3 }) }]))).toBe('badState');
    expect(await refusal(zip([...replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: json({ ...bundleJson, includesState: true }) })), { name: 'state.json', data: json([1]) }]))).toBe('badState');
  });

  it('keeps only well-formed tools, once each, at most 32, and never a grant', async () => {
    expect(sanitizedTools([
      { kind: 'model' }, { kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'linear_search_issues', server: 'linear' },
      { kind: 'tool', name: 'a b' }, { kind: 'tool', name: 'x', server: '<b>' }, { kind: 'tool', name: 'n'.repeat(129) }, { kind: 'grant', name: 'x' }, 'model', null,
      { kind: 'tool', name: 'ForgeIssues', allowed: true },
    ])).toEqual([{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'linear_search_issues', server: 'linear' }]);
    expect(sanitizedTools(Array.from({ length: 40 }, (_, n) => ({ kind: 'tool', name: `t${n}` })))).toHaveLength(32);
    await chart();
    const entries = await entriesOf(await exported(false));
    const bundleJson = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'bundle.json')!.data));
    const { summary } = await prepare(zip(replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: json({ ...bundleJson, tools: [{ kind: 'tool', name: 'ok' }, { kind: 'tool', name: '\u202eevil' }] }) }))));
    expect(summary).toMatchObject({ kind: 'artifact', tools: [{ kind: 'tool', name: 'ok' }] });
  });

  it("lists the artifact's tool grants in bundle.json as names and servers only, and the import holds none of them", async () => {
    const dir = await chart();
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
    // a server name with a space is one a grant may hold but no bundle carries, so the export leaves it out
    meta.grants = [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues', allowed: true }, { kind: 'tool', name: 'search_issues', server: 'linear' }, { kind: 'tool', name: 'q', server: 'my server' }];
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta));
    const bytes = await exported(false);
    const bundleJson = JSON.parse(new TextDecoder().decode((await entriesOf(bytes)).find((entry) => entry.name === 'bundle.json')!.data));
    expect(bundleJson.tools).toEqual([{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'search_issues', server: 'linear' }]);
    const { summary, prepared } = await prepare(bytes);
    expect(summary).toMatchObject({ tools: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }, { kind: 'tool', name: 'search_issues', server: 'linear' }] });
    await artifacts(CHAT_B, 'Chat B').commitImport(prepared!);
    const { folder } = summary as ArtifactBundleSummary;
    expect(JSON.parse(fs.readFileSync(path.join(folder, 'meta.json'), 'utf8')).grants).toEqual([]);
  });

  it('is refused when its latest version leaves no number for the import version', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const v2 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v2.json')!.data));
    const numbered = (version: number): FixtureEntry[] => replaced(entries, 'versions/v2.json', (entry) => ({ ...entry, name: `versions/v${version}.json`, data: json({ ...v2, version }) }));
    expect(await refusal(zip(numbered(MAX_ARTIFACT_VERSION - 1)))).toBe('accepted');
    const { summary } = await prepare(zip(numbered(MAX_ARTIFACT_VERSION)));
    expect(summary.kind === 'bad' && englishText(summary.cause)).toBe(`Version ${MAX_ARTIFACT_VERSION} in this bundle is not a version Damocles reads.`);
  });

  it('is refused for two files a volume may open as one, and for a file that is another\'s folder', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const data = new TextEncoder().encode('extra');
    // `paths` added to the latest version and to files/, so only the clash can refuse the bundle
    const withLatest = (paths: readonly string[]): Uint8Array => {
      const v2 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v2.json')!.data));
      const files = [...v2.files, ...paths.map((relPath) => ({ path: relPath, sha256: sha256Of(data), bytes: data.length }))];
      return zip([
        ...replaced(entries, 'versions/v2.json', (entry) => ({ ...entry, data: json({ ...v2, files }) })),
        { name: `versions/objects/${sha256Of(data)}`, data }, ...paths.map((relPath) => ({ name: `files/${relPath}`, data })),
      ]);
    };
    expect(await refusal(withLatest(['assets/é.png']))).toBe('accepted');
    const refused = async (bytes: Uint8Array): Promise<string> => {
      const { summary } = await prepare(bytes);
      return summary.kind === 'bad' ? englishText(summary.cause) : summary.kind;
    };
    expect(await refused(withLatest(['assets/é.png', 'assets/É.png']))).toBe('This bundle names files/assets/é.png and files/assets/É.png, which a file system may read as one file.');
    expect(await refused(withLatest(['assets/caf\u00e9.js', 'assets/cafe\u0301.js']))).toBe('This bundle names files/assets/caf\u00e9.js and files/assets/cafe\u0301.js, which a file system may read as one file.');
    expect(await refused(withLatest(['assets/a', 'assets/a/b.js']))).toBe('This bundle holds files/assets/a both as a file and as a folder.');
  });

  it('is refused for a manifest, or the import version on top, that passes the manifest bound once the importing chat is named in it', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const appJs = entries.find((entry) => entry.name === 'files/assets/app.js')!;
    // what naming the importing chat at its longest adds to a manifest: an empty id and title become 6 bytes a character
    const author = 6 * (128 + MAX_ARTIFACT_TITLE_CHARS);
    // version `version` grown with files of app.js's bytes to exactly `target` bytes as the bundle holds it; the latest's in files/ too
    const grown = (version: number, target: number): Uint8Array => {
      const name = `versions/v${version}.json`;
      const manifest = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === name)!.data));
      const sized = (files: readonly unknown[]): number => Buffer.byteLength(`${JSON.stringify({ ...manifest, files })}\n`);
      // hex names, which deflate within the ratio bound and fit an entry name
      const pad = (n: number, length: number): { path: string; sha256: string; bytes: number } => ({ path: `assets/p${n}-${Buffer.from(hexText(length, n + 1)).toString()}`, sha256: sha256Of(appJs.data), bytes: appJs.data.length });
      const files = [...manifest.files];
      while (sized([...files, pad(files.length, 700)]) <= target - 150) files.push(pad(files.length, 700));
      const all = [...files, pad(files.length, target - sized([...files, pad(files.length, 0)]))];
      expect(sized(all)).toBe(target);
      const added = version === 2 ? all.slice(manifest.files.length).map((file) => ({ ...appJs, name: `files/${file.path}` })) : [];
      return zip([...replaced(entries, name, (entry) => ({ ...entry, data: json({ ...manifest, files: all }) })), ...added]);
    };
    const cause = async (bytes: Uint8Array): Promise<string> => {
      const { summary } = await prepare(bytes);
      return summary.kind === 'bad' ? englishText(summary.cause) : summary.kind;
    };
    expect(await cause(grown(1, MAX_MANIFEST_BYTES - author))).toBe('artifact');
    expect(await cause(grown(1, MAX_MANIFEST_BYTES - author + 1))).toBe('Version 1 in this bundle is larger than a version Damocles imports.');
    // the import version holds a later time and source 'import' where version 2 holds 'agent'
    expect(await cause(grown(2, MAX_MANIFEST_BYTES - author - 20))).toBe('artifact');
    expect(await cause(grown(2, MAX_MANIFEST_BYTES - author - 1))).toBe('Version 2 in this bundle is larger than a version Damocles imports.');
  });

  it('is refused for a name a byte order mark starts, which would read as another entry\'s', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const v1 = entries.find((entry) => entry.name === 'versions/v1.json')!;
    expect(await refusal(zip([...entries, { ...v1, name: '\uFEFFversions/v1.json' }]))).toBe('unexpectedEntry');
  });

  it('is refused for an export date past the latest a date holds', async () => {
    await chart();
    const entries = await entriesOf(await exported(false));
    const bundleJson = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'bundle.json')!.data));
    const exportedAt = (at: number): Uint8Array => zip(replaced(entries, 'bundle.json', (entry) => ({ ...entry, data: json({ ...bundleJson, exportedAt: at }) })));
    expect(await refusal(exportedAt(MAX_DATE_MS))).toBe('accepted');
    expect(await refusal(exportedAt(MAX_DATE_MS + 1))).toBe('badBundle');
    const v1 = JSON.parse(new TextDecoder().decode(entries.find((entry) => entry.name === 'versions/v1.json')!.data));
    expect(await refusal(zip(replaced(entries, 'versions/v1.json', (entry) => ({ ...entry, data: json({ ...v1, createdAt: MAX_DATE_MS + 1 }) }))))).toBe('badManifest');
  });

  it('keeps a file name outside ASCII through export and import', async () => {
    const dir = await chart();
    fs.writeFileSync(path.join(dir, 'assets', 'café.js'), 'x');
    await recordArtifactVersion(ID, { chatId: CHAT_A, chatTitle: 'Chat A' }, 'agent');
    const { summary, prepared } = await prepare(await exported(false));
    expect(summary).toMatchObject({ kind: 'artifact', versions: 3 });
    const { artifactId } = (await artifacts(CHAT_B, 'Chat B').commitImport(prepared!)) as { artifactId: string };
    expect(fs.readFileSync(path.join(artifactFolderOf(artifactId), 'assets', 'café.js'), 'utf8')).toBe('x');
  });
});

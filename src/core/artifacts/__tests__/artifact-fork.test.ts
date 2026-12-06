import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CASELESS } from '../../name-case';
import { contentStore } from '../../page-folders/content-store';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { folderKey } from '../../workspace-folders/folder-key';
import { ARTIFACT_ATTACHED_ENTRY, ARTIFACTS_FORKED_ENTRY, touchedArtifactIds } from '../artifact-entries';
import { artifactFolderOf, chatArtifactsFolderOf } from '../artifact-paths';
import { artifactStateGet, artifactStateSet } from '../artifact-state';
import { ARTIFACT_TURN_ENTRY } from '../artifact-turns';
import { recordArtifactVersion, restoreArtifactVersion } from '../artifact-versions';
import { SessionArtifacts } from '../session-artifacts';

const reads = vi.hoisted(() => ({ objects: 0 }));
vi.mock('../../page-folders/file-read', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../page-folders/file-read')>();
  return {
    ...real,
    readFolderFile: (...args: Parameters<typeof real.readFolderFile>) => {
      if (args[1].startsWith('versions/objects/')) reads.objects++;
      return real.readFolderFile(...args);
    },
  };
});

const PARENT = '0190a0b1-0000-7000-8000-000000000401';
const FORK = '0190a0b1-0000-7000-8000-000000000402';
const GRANDCHILD = '0190a0b1-0000-7000-8000-000000000403';
const OTHER = '0190a0b1-0000-7000-8000-000000000404';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-fork-')));

function artifacts(chatId: string, design = false): SessionArtifacts {
  return new SessionArtifacts({
    platform: { settings: { get: (_key: string, fallback?: unknown) => fallback } as never, artifactPages: { open: async () => undefined, changed: () => undefined, openGallery: async () => undefined, versionsChanged: () => undefined, check: async () => ({ errors: [], violations: [] }), render: () => Promise.reject(new Error('no render in this test')) } },
    cwd: () => PROJECT,
    chatId: () => chatId,
    isDesignChat: () => design,
    panelId: () => 'panel-1',
    emit: () => undefined,
    branch: () => [],
    chatTitle: () => undefined,
    appendTurn: () => false,
  });
}

function artifact(chatId: string, name: string): string {
  const dir = artifactFolderOf(`${chatId}.${name}`);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<title>${name}</title>`);
  fs.writeFileSync(path.join(dir, 'assets', 'app.js'), 'run()');
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: name, project: { key: folderKey(PROJECT), path: PROJECT, name: 'p' }, chatId, createdAt: 'a', updatedAt: 'a', grants: [], imported: { at: 1 } }));
  return dir;
}

const turn = (userEntryId: string, ...artifactIds: string[]) => ({ type: 'custom', customType: ARTIFACT_TURN_ENTRY, data: { userEntryId, artifacts: artifactIds.map((artifactId) => ({ artifactId, created: true, added: [], removed: [] })), tools: [] } });
const user = (id: string) => ({ type: 'message', id, message: { role: 'user' } });
const allow = async (): Promise<void> => undefined;

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  reads.objects = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('a conversation fork', () => {
  it('copies only the artifacts its branch knows, with saved state, the copy naming the fork', async () => {
    artifact(PARENT, 'early');
    artifact(PARENT, 'late');
    artifact(OTHER, 'shared');
    await artifactStateSet(`${PARENT}.early`, 'count', '3', allow);
    // the fork point falls before the second turn
    const branch = [user('u1'), turn('u1', `${PARENT}.early`, `${OTHER}.shared`)];
    const copies = await artifacts(PARENT).copyToFork(branch, FORK);
    expect(copies).toEqual({ fromChatId: PARENT, copied: ['early'], failed: [] });
    expect(fs.readdirSync(chatArtifactsFolderOf(FORK))).toEqual(['early']);
    const copy = artifactFolderOf(`${FORK}.early`);
    expect(fs.readFileSync(path.join(copy, 'assets', 'app.js'), 'utf8')).toBe('run()');
    expect(JSON.parse(fs.readFileSync(path.join(copy, 'meta.json'), 'utf8'))).toMatchObject({ chatId: FORK, title: 'early', imported: { at: 1 } });
    expect(await artifactStateGet(`${FORK}.early`, 'count', allow)).toEqual({ json: '3' });
    expect(fs.existsSync(path.join(artifactFolderOf(`${PARENT}.early`), 'index.html'))).toBe(true);
  });

  it("carries the copied artifact's versions, so the fork restores them and numbers on from them", async () => {
    const dir = artifact(PARENT, 'early');
    const author = { chatId: PARENT, chatTitle: 'Parent' };
    await recordArtifactVersion(`${PARENT}.early`, author, 'agent');
    fs.writeFileSync(path.join(dir, 'index.html'), '<title>early</title><p>2</p>');
    await recordArtifactVersion(`${PARENT}.early`, author, 'agent');
    fs.mkdirSync(path.join(dir, 'versions', 'objects', 'stray-folder'));
    expect((await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).copied).toEqual(['early']);
    const copy = artifactFolderOf(`${FORK}.early`);
    const names = (folder: string): string[] => fs.readdirSync(folder).sort();
    expect(names(path.join(copy, 'versions'))).toEqual(['objects', 'v1.json', 'v2.json']);
    expect(names(path.join(copy, 'versions', 'objects'))).toEqual(names(path.join(dir, 'versions', 'objects')).filter((name) => name !== 'stray-folder'));
    expect(fs.readFileSync(path.join(copy, 'versions', 'v1.json'))).toEqual(fs.readFileSync(path.join(dir, 'versions', 'v1.json')));
    expect(await restoreArtifactVersion(`${FORK}.early`, 1, { chatId: FORK, chatTitle: 'Fork' })).toEqual({ version: 3 });
    expect(fs.readFileSync(path.join(copy, 'index.html'), 'utf8')).toBe('<title>early</title>');
    expect(fs.readFileSync(path.join(dir, 'index.html'), 'utf8')).toBe('<title>early</title><p>2</p>');
  });

  it("lists its own copies, not the parent's, through the fork entry, down a chain of forks", () => {
    const parentEntries = [turn('u1', `${PARENT}.early`), { type: 'custom', customType: ARTIFACT_ATTACHED_ENTRY, data: { userEntryId: 'u2', artifactIds: [`${OTHER}.shared`] } }];
    const forkBranch = [...parentEntries, { type: 'custom', customType: ARTIFACTS_FORKED_ENTRY, data: { fromChatId: PARENT, names: ['early'] } }, turn('u3', `${FORK}.made-here`)];
    expect(touchedArtifactIds(forkBranch, FORK)).toEqual([`${FORK}.early`, `${OTHER}.shared`, `${FORK}.made-here`]);
    const grandchildBranch = [...forkBranch, { type: 'custom', customType: ARTIFACTS_FORKED_ENTRY, data: { fromChatId: FORK, names: ['early'] } }];
    expect(touchedArtifactIds(grandchildBranch, GRANDCHILD)).toEqual([`${GRANDCHILD}.early`, `${OTHER}.shared`, `${FORK}.made-here`]);
    // a fork that copied nothing leaves the parent's ids as they are
    expect(touchedArtifactIds(parentEntries, FORK)).toEqual([`${PARENT}.early`, `${OTHER}.shared`]);
  });

  it("of a design chat copies nothing", async () => {
    artifact(PARENT, 'early');
    expect(await artifacts(PARENT, true).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).toEqual({ fromChatId: '', copied: [], failed: [] });
    expect(fs.existsSync(chatArtifactsFolderOf(FORK))).toBe(false);
  });

  it('skips links in the folder and never copies what they lead to', async () => {
    const dir = artifact(PARENT, 'early');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-outside-'));
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(outside, path.join(dir, 'assets', 'linked'), 'junction');
    fs.linkSync(path.join(outside, 'secret.txt'), path.join(dir, 'assets', 'hard.txt'));
    expect((await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).copied).toEqual(['early']);
    expect(fs.readdirSync(path.join(artifactFolderOf(`${FORK}.early`), 'assets')).sort()).toEqual(['app.js']);
  });

  it("starts with no grants, as an import does, keeping the parent's", async () => {
    const dir = artifact(PARENT, 'early');
    const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8')) as Record<string, unknown>;
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ ...meta, grants: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }] }));
    expect((await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).copied).toEqual(['early']);
    expect(JSON.parse(fs.readFileSync(path.join(artifactFolderOf(`${FORK}.early`), 'meta.json'), 'utf8'))).toMatchObject({ chatId: FORK, grants: [] });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'))).toMatchObject({ grants: [{ kind: 'model' }, { kind: 'tool', name: 'ForgeIssues' }] });
  });

  it('leaves no folder, the fork chat\'s included, when a copy fails after it made them', async () => {
    artifact(PARENT, 'early');
    const exists = Object.assign(new Error('a file is there'), { code: 'EEXIST' });
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValueOnce(exists);
    expect(await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).toEqual({ fromChatId: PARENT, copied: [], failed: ['early'] });
    expect(fs.existsSync(chatArtifactsFolderOf(FORK))).toBe(false);
  });

  it.runIf(CASELESS)('reads a Versions/ folder as versions/ where names compare without case', async () => {
    const dir = artifact(PARENT, 'early');
    await recordArtifactVersion(`${PARENT}.early`, { chatId: PARENT, chatTitle: 'Parent' }, 'agent');
    fs.renameSync(path.join(dir, 'versions'), path.join(dir, 'Versions'));
    expect((await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).copied).toEqual(['early']);
    expect(fs.readdirSync(path.join(artifactFolderOf(`${FORK}.early`), 'versions')).sort()).toEqual(['objects', 'v1.json']);
  });

  it('stops reading a version\'s objects once they pass the copy\'s file bound', async () => {
    const dir = artifact(PARENT, 'early');
    const store = contentStore(path.join(dir, 'versions', 'objects'));
    for (let version = 1; version <= 5; version++) {
      const files = await Promise.all(Array.from({ length: 256 }, async (_, at) => {
        const bytes = Buffer.from(`v${version}-${at}`);
        return { path: `assets/f${String(at).padStart(3, '0')}.js`, sha256: await store.put(bytes), bytes: bytes.length };
      }));
      fs.writeFileSync(path.join(dir, 'versions', `v${version}.json`), JSON.stringify({ v: 1, version, files, createdAt: version, chatId: PARENT, chatTitle: 'Parent', source: 'agent' }));
    }
    expect((await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).copied).toEqual(['early']);
    expect(fs.readdirSync(path.join(artifactFolderOf(`${FORK}.early`), 'versions')).filter((name) => name.endsWith('.json')).sort()).toEqual(['v3.json', 'v4.json', 'v5.json']);
    // v3 to v5 take 771 of the 1024 files, so the fourth's 257 never fit
    expect(reads.objects).toBeLessThan(4 * 256);
  }, 30_000);

  it('refuses an artifact whose folder resolves elsewhere', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-elsewhere-'));
    fs.writeFileSync(path.join(outside, 'index.html'), 'x');
    fs.mkdirSync(chatArtifactsFolderOf(PARENT), { recursive: true });
    fs.symlinkSync(outside, artifactFolderOf(`${PARENT}.early`), 'junction');
    expect(await artifacts(PARENT).copyToFork([turn('u1', `${PARENT}.early`)], FORK)).toEqual({ fromChatId: PARENT, copied: [], failed: ['early'] });
    expect(fs.existsSync(chatArtifactsFolderOf(FORK))).toBe(false);
  });
});

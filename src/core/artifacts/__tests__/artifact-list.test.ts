import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { MAX_ARTIFACT_LIST_SCANNED } from '../../../shared/types/artifacts';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { artifactListChanged, chatArtifacts, listArtifacts, onArtifactListChanged, type ArtifactChat } from '../artifact-list';
import { chatArtifactsFolderOf } from '../artifact-paths';

const CHAT = '0190a0b1-0000-7000-8000-000000000201';
const OTHER = '0190a0b1-0000-7000-8000-000000000202';
const GONE = '0190a0b1-0000-7000-8000-000000000203';
const PROJECT = { key: 'c:\\work\\app', path: 'C:\\work\\app', name: 'app' };
const ELSEWHERE = { key: 'c:\\work\\other', path: 'C:\\work\\other', name: 'other' };

function artifact(chatId: string, name: string, fields: { title?: string; project?: typeof PROJECT; updatedAt?: string; index?: boolean } = {}): string {
  const dir = path.join(chatArtifactsFolderOf(chatId), name);
  fs.mkdirSync(dir, { recursive: true });
  const at = fields.updatedAt ?? '2026-01-01T09:00:00.000Z';
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: fields.title ?? name, project: fields.project ?? PROJECT, chatId, createdAt: '2026-01-01T08:00:00.000Z', updatedAt: at, grants: [] }));
  if (fields.index !== false) fs.writeFileSync(path.join(dir, 'index.html'), '<title>x</title>');
  return dir;
}

// A file symlink needs a privilege unprivileged Windows lacks, so the test that makes one reports a skip there.
const canSymlinkFiles = ((): boolean => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-list-probe-'));
  try {
    fs.writeFileSync(path.join(dir, 'target'), '');
    fs.symlinkSync(path.join(dir, 'target'), path.join(dir, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

const chats = (known: Record<string, ArtifactChat>) => async (ids: readonly string[]): Promise<ReadonlyMap<string, ArtifactChat>> => new Map(ids.map((id) => [id, known[id] ?? {}]));
const list = (touched: readonly string[] = [], known: Record<string, ArtifactChat> = {}) => listArtifacts({ projectKey: PROJECT.key, projectName: 'app', touched: new Set(touched), chats: chats(known) });

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('listArtifacts', () => {
  it("lists the project's artifacts newest change first, joined with their chats, the asking chat's touched ones marked", async () => {
    artifact(CHAT, 'dashboard', { title: 'Release dashboard', updatedAt: '2026-01-03T09:00:00.000Z' });
    artifact(OTHER, 'notes', { title: 'Notes', updatedAt: '2026-01-02T09:00:00.000Z' });
    artifact(GONE, 'board', { title: 'Board' });
    artifact(OTHER, 'elsewhere', { project: ELSEWHERE });
    artifact(OTHER, 'removed', { index: false });
    const answer = await list([`${CHAT}.dashboard`], { [CHAT]: { title: 'Release\nplanning' }, [GONE]: { deleted: true } });
    expect(answer).toEqual({
      projectName: 'app',
      rows: [
        { artifactId: `${CHAT}.dashboard`, title: 'Release dashboard', chatId: CHAT, chatTitle: 'Release planning', createdAt: Date.parse('2026-01-01T08:00:00.000Z'), updatedAt: Date.parse('2026-01-03T09:00:00.000Z'), thisChat: true },
        { artifactId: `${OTHER}.notes`, title: 'Notes', chatId: OTHER, createdAt: Date.parse('2026-01-01T08:00:00.000Z'), updatedAt: Date.parse('2026-01-02T09:00:00.000Z') },
        { artifactId: `${GONE}.board`, title: 'Board', chatId: GONE, chatDeleted: true, createdAt: Date.parse('2026-01-01T08:00:00.000Z'), updatedAt: Date.parse('2026-01-01T09:00:00.000Z') },
      ],
    });
  });

  it('skips a meta.json that is too large, no meta or a link, and folders whose names are no artifact', async () => {
    const big = artifact(CHAT, 'big');
    fs.writeFileSync(path.join(big, 'meta.json'), `{"pad":"${'x'.repeat(64 * 1024)}"}`);
    const notMeta = artifact(CHAT, 'not-meta');
    fs.writeFileSync(path.join(notMeta, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: 'Not a meta', project: PROJECT }));
    const linked = artifact(CHAT, 'linked');
    fs.rmSync(path.join(linked, 'meta.json'));
    // source drops out too: the hard link is a second name of its own meta.json, which the confined read refuses as well
    fs.linkSync(path.join(artifact(OTHER, 'source'), 'meta.json'), path.join(linked, 'meta.json'));
    fs.mkdirSync(path.join(chatArtifactsFolderOf(CHAT), 'Not.An.Artifact'), { recursive: true });
    expect((await list()).rows.map((row) => row.artifactId)).toEqual([]);
  });

  it.skipIf(!canSymlinkFiles)('skips a meta.json that is a symbolic link to a valid meta', async () => {
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, '..', 'artifact-list-outside');
    fs.rmSync(outside, { recursive: true, force: true });
    fs.mkdirSync(outside, { recursive: true });
    const target = path.join(outside, 'meta.json');
    fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, title: 'Outside', project: PROJECT, chatId: CHAT, createdAt: '2026-01-01T08:00:00.000Z', updatedAt: '2026-01-01T09:00:00.000Z', grants: [] }));
    const dir = artifact(CHAT, 'symlinked');
    fs.rmSync(path.join(dir, 'meta.json'));
    fs.symlinkSync(target, path.join(dir, 'meta.json'), 'file');
    expect((await list()).rows).toEqual([]);
    fs.rmSync(outside, { recursive: true, force: true });
  });

  it('reads a time before 1970 or past the date range as 0, which the wire accepts', async () => {
    const dir = artifact(CHAT, 'old');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: 'Old', project: PROJECT, chatId: CHAT, createdAt: '1969-12-31T23:59:59.000Z', updatedAt: '+275760-09-13T00:00:00.001Z', grants: [] }));
    expect((await list()).rows).toMatchObject([{ artifactId: `${CHAT}.old`, createdAt: 0, updatedAt: 0 }]);
  });

  it('reads a meta.json again once it changed, and keeps it otherwise', async () => {
    const dir = artifact(CHAT, 'dashboard', { title: 'First' });
    expect((await list()).rows[0]?.title).toBe('First');
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: 'Second title', project: PROJECT, chatId: CHAT, createdAt: 'a', updatedAt: 'b', grants: [] }));
    expect((await list()).rows[0]?.title).toBe('Second title');
  });

  it(`scans at most ${MAX_ARTIFACT_LIST_SCANNED} folders and says so`, async () => {
    artifact(CHAT, 'a-first');
    for (let at = 0; at < MAX_ARTIFACT_LIST_SCANNED; at++) fs.mkdirSync(path.join(chatArtifactsFolderOf(OTHER), `p${at}`), { recursive: true });
    const answer = await list();
    expect(answer.truncated).toBe(true);
    expect(answer.rows.map((row) => row.artifactId)).toEqual([`${CHAT}.a-first`]);
  });
});

describe('chatArtifacts', () => {
  it("counts a chat's own artifacts, names at most 20, and the projects they belong to", async () => {
    for (let at = 0; at < 22; at++) artifact(CHAT, `page-${String(at).padStart(2, '0')}`, { title: `Page ${at}`, project: at === 0 ? ELSEWHERE : PROJECT });
    artifact(OTHER, 'notes');
    const summary = await chatArtifacts(CHAT);
    expect(summary.count).toBe(22);
    expect(summary.titles).toHaveLength(20);
    expect(summary.titles[0]).toBe('Page 0');
    expect([...summary.projectKeys].sort()).toEqual([PROJECT.key, ELSEWHERE.key].sort());
    expect(await chatArtifacts(GONE)).toEqual({ count: 0, titles: [], projectKeys: new Set() });
  });

  it('reads nothing through a linked chat folder', async () => {
    const outside = path.join(DAMOCLES_ARTIFACTS_DIR, '..', 'artifact-list-linked-chat');
    fs.rmSync(outside, { recursive: true, force: true });
    artifact(OTHER, 'notes', { title: 'Outside notes' });
    fs.renameSync(chatArtifactsFolderOf(OTHER), outside);
    fs.symlinkSync(outside, chatArtifactsFolderOf(CHAT), 'junction');
    expect(await chatArtifacts(CHAT)).toEqual({ count: 0, titles: [], projectKeys: new Set() });
    fs.rmSync(chatArtifactsFolderOf(CHAT));
    fs.rmSync(outside, { recursive: true, force: true });
  });
});

describe('onArtifactListChanged', () => {
  it('tells each listener once per project', () => {
    const heard: string[] = [];
    const subscription = onArtifactListChanged((key) => heard.push(key));
    artifactListChanged([PROJECT.key, PROJECT.key, ELSEWHERE.key]);
    subscription.dispose();
    artifactListChanged([PROJECT.key]);
    expect(heard).toEqual([PROJECT.key, ELSEWHERE.key]);
  });
});

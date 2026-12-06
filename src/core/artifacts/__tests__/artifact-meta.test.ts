import * as fs from 'node:fs';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { createArtifactMeta, MAX_META_BYTES, pageTitleOf, readArtifactMeta, updateArtifactGrants, updateArtifactMeta, updateArtifactProject, withArtifactLock } from '../artifact-meta';
import { artifactFolderOf } from '../artifact-paths';

const FOLDER = artifactFolderOf('0190a0b1-0000-7000-8000-000000000001.dashboard');
const CHAT_FOLDER = path.dirname(FOLDER);
const PROJECT = { key: 'c:\\work\\app', path: 'C:\\work\\app', name: 'app' };
const MOVED = { key: 'c:\\new\\app', path: 'C:\\new\\app', name: 'app' };
const meta = (): Record<string, unknown> => JSON.parse(fs.readFileSync(path.join(FOLDER, 'meta.json'), 'utf8')) as Record<string, unknown>;

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  fs.mkdirSync(FOLDER, { recursive: true });
  fs.writeFileSync(path.join(FOLDER, 'index.html'), '<title>Dashboard</title>');
});

describe('meta.json', () => {
  it('is created once, with the schema, the project and empty grants', async () => {
    expect(await createArtifactMeta(FOLDER, { title: 'Release dashboard', project: PROJECT, chatId: 'chat-1' })).toBe(true);
    expect(await createArtifactMeta(FOLDER, { title: 'Other', project: PROJECT, chatId: 'chat-2' })).toBe(false);
    expect(meta()).toMatchObject({ schemaVersion: 1, title: 'Release dashboard', project: PROJECT, chatId: 'chat-1', grants: [] });
    expect(await readArtifactMeta(FOLDER)).toMatchObject({ kind: 'meta', meta: { title: 'Release dashboard', project: PROJECT } });
  });

  it('reads a missing file as missing, and one that is no meta, too large or not JSON as invalid', async () => {
    expect(await readArtifactMeta(FOLDER)).toEqual({ kind: 'missing' });
    for (const text of ['{', '[]', JSON.stringify({ schemaVersion: 2, title: 't', project: PROJECT, chatId: 'c', createdAt: 'a', updatedAt: 'a', grants: [] }),
      JSON.stringify({ schemaVersion: 1, title: 'x'.repeat(121), project: PROJECT, chatId: 'c', createdAt: 'a', updatedAt: 'a', grants: [] }),
      JSON.stringify({ schemaVersion: 1, title: 't', project: { key: '', path: '', name: '' }, chatId: 'c', createdAt: 'a', updatedAt: 'a', grants: [] }),
      `{"schemaVersion":1,"pad":"${'x'.repeat(MAX_META_BYTES)}"}`]) {
      fs.writeFileSync(path.join(FOLDER, 'meta.json'), text);
      expect(await readArtifactMeta(FOLDER), text.slice(0, 40)).toEqual({ kind: 'invalid' });
    }
  });

  it('refuses a meta.json with another hard link, which may be any file', async () => {
    await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' });
    fs.linkSync(path.join(FOLDER, 'meta.json'), path.join(FOLDER, 'second.json'));
    expect(await readArtifactMeta(FOLDER)).toEqual({ kind: 'invalid' });
  });

  it('changes the project and title, keeping the fields core does not read, and writes nothing when the change is none', async () => {
    await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' });
    fs.writeFileSync(path.join(FOLDER, 'meta.json'), JSON.stringify({ ...meta(), imported: { at: 'x', file: 'y', originalTitle: 'z' } }));
    const moved = { key: 'c:\\new\\app', path: 'C:\\new\\app', name: 'app' };
    expect(await updateArtifactMeta(FOLDER, () => ({ project: moved }))).toMatchObject({ kind: 'meta', meta: { project: moved } });
    expect(meta()).toMatchObject({ project: moved, imported: { originalTitle: 'z' } });
    const before = fs.readFileSync(path.join(FOLDER, 'meta.json'), 'utf8');
    await updateArtifactMeta(FOLDER, () => undefined);
    expect(fs.readFileSync(path.join(FOLDER, 'meta.json'), 'utf8')).toBe(before);
    fs.rmSync(path.join(FOLDER, 'meta.json'));
    expect(await updateArtifactMeta(FOLDER, () => ({ project: moved }))).toEqual({ kind: 'missing' });
    expect(fs.existsSync(path.join(FOLDER, 'meta.json'))).toBe(false);
  });

  it('changes the project keeping updatedAt, which orders the gallery, and every other field', async () => {
    await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' });
    fs.writeFileSync(path.join(FOLDER, 'meta.json'), JSON.stringify({ ...meta(), updatedAt: '2026-01-02T00:00:00.000Z', grants: [{ kind: 'model' }] }));
    expect(await updateArtifactProject(FOLDER, (current) => (current.project.key === PROJECT.key ? MOVED : undefined))).toMatchObject({ kind: 'meta', meta: { project: MOVED } });
    expect(meta()).toMatchObject({ project: MOVED, updatedAt: '2026-01-02T00:00:00.000Z', grants: [{ kind: 'model' }], title: 'T' });
    const before = fs.readFileSync(path.join(FOLDER, 'meta.json'), 'utf8');
    expect(await updateArtifactProject(FOLDER, (current) => (current.project.key === PROJECT.key ? MOVED : undefined))).toMatchObject({ kind: 'meta' });
    expect(fs.readFileSync(path.join(FOLDER, 'meta.json'), 'utf8')).toBe(before);
  });

  it('reads the title as one bounded visible form, whatever another program wrote', async () => {
    await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' });
    fs.writeFileSync(path.join(FOLDER, 'meta.json'), JSON.stringify({ ...meta(), title: `a\u202eb\n c${'\u200b'.repeat(114)}` }));
    const read = await readArtifactMeta(FOLDER);
    expect(read.kind === 'meta' && read.meta.title.startsWith('a\\u{202E}b c\\u{200B}')).toBe(true);
    expect(read.kind === 'meta' && read.meta.title.length).toBeLessThanOrEqual(120);
  });

  it('is created only beside an index.html, never in a removed folder', async () => {
    fs.rmSync(path.join(FOLDER, 'index.html'));
    expect(await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' })).toBe(false);
    expect(fs.readdirSync(FOLDER)).toEqual([]);
    fs.rmSync(FOLDER, { recursive: true });
    expect(await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' })).toBe(false);
    expect(fs.existsSync(FOLDER)).toBe(false);
  });
});

describe("the artifact's lock", () => {
  it('runs on a missing folder without creating it, and fails without creating a removed chat folder', async () => {
    fs.rmSync(FOLDER, { recursive: true });
    expect(await withArtifactLock(FOLDER, async () => fs.existsSync(FOLDER))).toBe(false);
    expect(fs.readdirSync(CHAT_FOLDER)).toEqual([]);
    fs.rmSync(CHAT_FOLDER, { recursive: true });
    await expect(withArtifactLock(FOLDER, async () => undefined)).rejects.toThrow();
    expect(fs.existsSync(CHAT_FOLDER)).toBe(false);
  });

  it('lets no grant or meta change bring back a deleted artifact', async () => {
    await createArtifactMeta(FOLDER, { title: 'T', project: PROJECT, chatId: 'chat-1' });
    fs.rmSync(FOLDER, { recursive: true });
    expect(await updateArtifactGrants(FOLDER, () => [])).toBe(false);
    expect(await updateArtifactGrants(FOLDER, () => [{ kind: 'model' }])).toBe(false);
    expect(await updateArtifactMeta(FOLDER, () => ({ project: MOVED }))).toEqual({ kind: 'missing' });
    expect(await updateArtifactProject(FOLDER, () => MOVED)).toEqual({ kind: 'missing' });
    expect(fs.existsSync(FOLDER)).toBe(false);
    fs.rmSync(CHAT_FOLDER, { recursive: true });
    await expect(updateArtifactGrants(FOLDER, () => [])).rejects.toThrow();
    expect(fs.existsSync(CHAT_FOLDER)).toBe(false);
  });
});

describe('the page title', () => {
  it('is the <title> text on one line, entities decoded, hidden characters shown, cut to 120', () => {
    expect(pageTitleOf('<html><head><TITLE lang="en">\n  Release &amp; dashboard\n</TITLE>')).toBe('Release & dashboard');
    expect(pageTitleOf('<title>a\u202eb</title>')).toBe('a\\u{202E}b');
    expect(pageTitleOf(`<title>${'x'.repeat(300)}</title>`)).toHaveLength(120);
    expect(pageTitleOf('<titles>no</titles><title>yes</title>')).toBe('yes');
    // a character whose lower case is longer must not shift where the title is cut from
    expect(pageTitleOf('<p>İİİ</p><TITLE>Right</TITLE>')).toBe('Right');
    for (const none of ['<p>no title</p>', '<title>   </title>', '<title>open']) expect(pageTitleOf(none), none).toBeUndefined();
  });

  it('scans a hostile page in linear time', () => {
    const started = performance.now();
    expect(pageTitleOf('<title'.repeat(11_000))).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(500);
  });
});

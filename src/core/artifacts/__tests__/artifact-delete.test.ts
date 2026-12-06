import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { folderKey } from '../../workspace-folders/folder-key';
import { chatDeletedArtifacts, deleteArtifactFolder } from '../artifact-delete';
import { onArtifactListChanged } from '../artifact-list';
import { artifactFolderOf, chatArtifactsFolderOf } from '../artifact-paths';
import { artifactStateSet } from '../artifact-state';
import { SessionArtifacts } from '../session-artifacts';

const CHAT = '0190a0b1-0000-7000-8000-000000000501';
const OTHER = '0190a0b1-0000-7000-8000-000000000502';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-delete-')));
const KEY = folderKey(PROJECT);
const allow = async (): Promise<void> => undefined;

function artifact(chatId: string, name: string, project = KEY): string {
  const dir = artifactFolderOf(`${chatId}.${name}`);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<title>${name}</title>`);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title: name, project: { key: project, path: PROJECT, name: 'p' }, chatId, createdAt: 'a', updatedAt: 'a', grants: [] }));
  return dir;
}

function outsideFile(): { readonly dir: string; readonly file: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-outside-'));
  const file = path.join(dir, 'keep.txt');
  fs.writeFileSync(file, 'mine');
  return { dir, file };
}

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('deleting one artifact', () => {
  it("removes only that artifact's folder and announces its project's listing", async () => {
    const dir = artifact(CHAT, 'dashboard');
    const sibling = artifact(CHAT, 'notes');
    const heard: string[] = [];
    const subscription = onArtifactListChanged((key) => heard.push(key));
    expect(await deleteArtifactFolder(`${CHAT}.dashboard`)).toBe('deleted');
    subscription.dispose();
    expect(fs.existsSync(dir)).toBe(false);
    expect(fs.existsSync(path.join(sibling, 'index.html'))).toBe(true);
    expect(heard).toEqual([KEY]);
    expect(await deleteArtifactFolder(`${CHAT}.dashboard`)).toBe('missing');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('writes a pending saved state first and is not brought back by it', async () => {
    const dir = artifact(CHAT, 'dashboard');
    await artifactStateSet(`${CHAT}.dashboard`, 'k', '1', allow);
    expect(await deleteArtifactFolder(`${CHAT}.dashboard`)).toBe('deleted');
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(fs.existsSync(dir)).toBe(false);
    await expect(artifactStateSet(`${CHAT}.dashboard`, 'k', '2', allow)).rejects.toThrow('has no index.html');
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('refuses a folder holding a junction or a hard-linked file, removing nothing and following nothing', async () => {
    const outside = outsideFile();
    const dir = artifact(CHAT, 'dashboard');
    fs.symlinkSync(outside.dir, path.join(dir, 'assets', 'linked'), 'junction');
    expect(await deleteArtifactFolder(`${CHAT}.dashboard`)).toBe('refused');
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
    expect(fs.readFileSync(outside.file, 'utf8')).toBe('mine');

    const hard = artifact(CHAT, 'notes');
    fs.linkSync(outside.file, path.join(hard, 'assets', 'keep.txt'));
    expect(await deleteArtifactFolder(`${CHAT}.notes`)).toBe('refused');
    expect(fs.existsSync(path.join(hard, 'index.html'))).toBe(true);
  });

  it('refuses an artifact folder that is itself a link', async () => {
    const outside = outsideFile();
    fs.writeFileSync(path.join(outside.dir, 'index.html'), 'x');
    fs.mkdirSync(chatArtifactsFolderOf(CHAT), { recursive: true });
    fs.symlinkSync(outside.dir, artifactFolderOf(`${CHAT}.dashboard`), 'junction');
    expect(await deleteArtifactFolder(`${CHAT}.dashboard`)).toBe('refused');
    expect(fs.readFileSync(outside.file, 'utf8')).toBe('mine');
  });

  it('through a chat, only one the chat may open', async () => {
    const chat = new SessionArtifacts({
      platform: { settings: { get: (_key: string, fallback?: unknown) => fallback } as never, artifactPages: { open: async () => undefined, changed: () => undefined, openGallery: async () => undefined, versionsChanged: () => undefined, check: async () => ({ errors: [], violations: [] }), render: () => Promise.reject(new Error('no render in this test')) } },
      cwd: () => PROJECT,
      chatId: () => CHAT,
      isDesignChat: () => false,
      panelId: () => 'panel-1',
      emit: () => undefined,
      branch: () => [],
      chatTitle: () => undefined,
      appendTurn: () => false,
    });
    const foreign = artifact(OTHER, 'private', 'c:\\elsewhere');
    expect(await chat.delete(`${OTHER}.private`)).toBe('refused');
    expect(fs.existsSync(foreign)).toBe(true);
    artifact(OTHER, 'shared');
    expect(await chat.delete(`${OTHER}.shared`)).toBe('deleted');
  });
});

describe("a deleted chat's artifacts", () => {
  it('stay when not asked, and their projects hear the chat is gone', async () => {
    const dir = artifact(CHAT, 'dashboard');
    const heard: string[] = [];
    const subscription = onArtifactListChanged((key) => heard.push(key));
    expect(await chatDeletedArtifacts(CHAT, false)).toBe('missing');
    subscription.dispose();
    expect(fs.existsSync(path.join(dir, 'index.html'))).toBe(true);
    expect(heard).toEqual([KEY]);
  });

  it("go with only that chat's folder when asked", async () => {
    artifact(CHAT, 'dashboard');
    artifact(CHAT, 'notes');
    const other = artifact(OTHER, 'dashboard');
    expect(await chatDeletedArtifacts(CHAT, true)).toBe('deleted');
    expect(fs.existsSync(chatArtifactsFolderOf(CHAT))).toBe(false);
    expect(fs.existsSync(path.join(other, 'index.html'))).toBe(true);
  });

  it('stay whole when a link is anywhere in the folder, and nothing outside is touched', async () => {
    const outside = outsideFile();
    const first = artifact(CHAT, 'a-first');
    const linked = artifact(CHAT, 'b-linked');
    fs.symlinkSync(outside.dir, path.join(linked, 'assets', 'linked'), 'junction');
    expect(await chatDeletedArtifacts(CHAT, true)).toBe('refused');
    expect(fs.existsSync(path.join(first, 'index.html'))).toBe(true);
    expect(fs.readFileSync(outside.file, 'utf8')).toBe('mine');
  });

  it('stay when the chat folder itself is a link', async () => {
    const outside = outsideFile();
    fs.mkdirSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true });
    fs.symlinkSync(outside.dir, chatArtifactsFolderOf(CHAT), 'junction');
    expect(await chatDeletedArtifacts(CHAT, true)).toBe('refused');
    expect(fs.readFileSync(outside.file, 'utf8')).toBe('mine');
  });
});

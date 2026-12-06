import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { attachmentContent } from '../../chat-panel/mcp-resource-attachments';
import { TerminalAttachmentManager, type TakenAttachment } from '../../chat-panel/terminal-attachment-manager';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { attachmentInfo, formatArtifactAttachmentBlock, splitTerminalAttachments } from '../../terminal-attachment';
import { folderKey } from '../../workspace-folders/folder-key';
import { ARTIFACT_ATTACHED_ENTRY, touchedArtifactIds } from '../artifact-entries';
import { artifactFolderOf } from '../artifact-paths';
import { recordArtifactVersion } from '../artifact-versions';
import { SessionArtifacts, type ArtifactAttachmentRead } from '../session-artifacts';

const CHAT = '0190a0b1-0000-7000-8000-000000000301';
const OTHER = '0190a0b1-0000-7000-8000-000000000302';
const PROJECT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-attachment-')));
const ID = `${CHAT}.dashboard`;

function artifacts(): SessionArtifacts {
  return new SessionArtifacts({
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
}

function artifact(chatId: string, name: string, title: string, project = folderKey(PROJECT)): string {
  const dir = artifactFolderOf(`${chatId}.${name}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<title>${title}</title>`);
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ schemaVersion: 1, title, project: { key: project, path: PROJECT, name: 'p' }, chatId, createdAt: 'a', updatedAt: 'a', grants: [] }));
  return dir;
}

const taken = (artifactId: string, title: string): TakenAttachment => {
  const attachment = { kind: 'artifact' as const, artifactId, title };
  return { attachment, info: attachmentInfo('chip-1', attachment) };
};
const noResources = async () => ({ port: null, filter: { resourceDenyRule: () => undefined } as never });

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('an attached artifact', () => {
  it('is attached once with its title, and only one the chat may open', async () => {
    artifact(CHAT, 'dashboard', 'Release dashboard');
    artifact(OTHER, 'private', 'Private', 'c:\\elsewhere');
    expect(await artifacts().attachment(ID)).toEqual({ kind: 'artifact', artifactId: ID, title: 'Release dashboard' });
    expect(await artifacts().attachment(`${OTHER}.private`)).toBeUndefined();
    const manager = new TerminalAttachmentManager(() => undefined);
    const attachment = (await artifacts().attachment(ID))!;
    expect(manager.addArtifact(attachment, true)).toBe('added');
    expect(manager.addArtifact(attachment, true)).toBe('attached');
    expect(manager.displayInfo()).toEqual([{ id: expect.any(String), kind: 'artifact', artifactId: ID, title: 'Release dashboard' }]);
  });

  it('carries the latest version to the chip, and none before the first is recorded', async () => {
    artifact(CHAT, 'dashboard', 'Release dashboard');
    expect(await artifacts().attachment(ID)).not.toHaveProperty('version');
    await recordArtifactVersion(ID, { chatId: CHAT, chatTitle: 'c' }, 'agent');
    const attachment = (await artifacts().attachment(ID))!;
    expect(attachment).toEqual({ kind: 'artifact', artifactId: ID, title: 'Release dashboard', version: 1 });
    expect(attachmentInfo('chip-1', attachment)).toEqual({ id: 'chip-1', kind: 'artifact', artifactId: ID, title: 'Release dashboard', version: 1 });
  });

  it('moves keyboard focus to the composer only when asked, so an attach from the chat itself leaves focus where it is', async () => {
    artifact(CHAT, 'dashboard', 'Release dashboard');
    const focused: boolean[] = [];
    const manager = new TerminalAttachmentManager((_attachments, added) => focused.push(added));
    const attachment = (await artifacts().attachment(ID))!;
    expect(manager.addArtifact(attachment, false)).toBe('added');
    manager.remove(manager.displayInfo()[0]!.id);
    expect(manager.addArtifact(attachment, true)).toBe('added');
    expect(focused).toEqual([false, false, true]);
  });

  it("sends a block naming its title, index.html, state.json with its saved state's size and its version, that a reload reads back as the chip", async () => {
    const dir = artifact(CHAT, 'dashboard', 'Release "dashboard"');
    fs.writeFileSync(path.join(dir, 'state.json'), '{\n  "kk": 1\n}\n');
    await recordArtifactVersion(ID, { chatId: CHAT, chatTitle: 'c' }, 'agent');
    const built = await attachmentContent([taken(ID, 'Old title')], 0, noResources, (id) => artifacts().attachmentRead(id), new AbortController().signal);
    expect(built.ok).toBe(true);
    const block = (built as { blocks: string[] }).blocks[0]!;
    expect(block).toContain(`id="${ID}"`);
    expect(block).toContain('title="Release &quot;dashboard&quot;"');
    expect(block).toContain(`index="${path.join(dir, 'index.html')}"`);
    expect(block).toContain(`state="${path.join(dir, 'state.json')}"`);
    // the quota's measure: the key's and the value's JSON text's UTF-8 bytes
    expect(block).toContain('state_bytes="3"');
    expect(block).toContain('version="1"');
    const split = splitTerminalAttachments(`${block}\nWhat does it show?`, 1);
    expect(split).toEqual({ attachments: [{ kind: 'artifact', artifactId: ID, title: 'Release "dashboard"', version: 1 }], text: 'What does it show?' });
    expect(attachmentInfo('x', split.attachments[0]!)).toEqual({ id: 'x', kind: 'artifact', artifactId: ID, title: 'Release "dashboard"', version: 1 });
  });

  it('names no state size or version its body lacks', () => {
    const block = formatArtifactAttachmentBlock({ kind: 'artifact', artifactId: ID, title: 'T' }, { indexPath: '/a/index.html', statePath: '/a/state.json' });
    expect(block).not.toContain('state_bytes');
    expect(block).not.toContain('version');
  });

  it('reads back no version from a block whose version is not a whole number from 1', () => {
    const block = formatArtifactAttachmentBlock({ kind: 'artifact', artifactId: ID, title: 'T' }, { indexPath: '/a/index.html', statePath: '/a/state.json', version: 3 });
    for (const bad of ['0', '-1', '1.5', 'x', '1e3', '9007199254740993']) {
      const split = splitTerminalAttachments(`${block.replace('version="3"', `version="${bad}"`)}\nq`, 1);
      expect(split.attachments).toEqual([{ kind: 'artifact', artifactId: ID, title: 'T' }]);
    }
  });

  it('answers stopped as the send is stopped while an artifact is read, without waiting for the read, through one abort listener', async () => {
    artifact(CHAT, 'dashboard', 'Release dashboard');
    const controller = new AbortController();
    const listen = vi.spyOn(controller.signal, 'addEventListener');
    const asked: string[] = [];
    // the second read waits as one behind a held lock would
    const read = (id: string): Promise<ArtifactAttachmentRead | undefined> => {
      asked.push(id);
      return asked.length === 1 ? artifacts().attachmentRead(id) : new Promise(() => undefined);
    };
    const built = attachmentContent([taken(ID, 'Release dashboard'), taken(ID, 'Release dashboard')], 0, noResources, read, controller.signal);
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    controller.abort();
    expect(await Promise.race([built, new Promise((resolve) => setTimeout(() => resolve('still reading'), 500))])).toEqual({ ok: false, stopped: true });
    expect(listen.mock.calls.filter(([type]) => type === 'abort')).toHaveLength(1);
  });

  it('refuses the whole message when the artifact is gone by the send', async () => {
    const built = await attachmentContent([taken(ID, 'Release dashboard')], 0, noResources, (id) => artifacts().attachmentRead(id), new AbortController().signal);
    expect(built.ok).toBe(false);
    expect(englishText((built as { reason: Parameters<typeof englishText>[0] }).reason)).toBe('The artifact Release dashboard is gone, or this chat may not open it.');
  });

  it('counts in the touched set through its attached entry', () => {
    const branch = [{ type: 'custom', customType: ARTIFACT_ATTACHED_ENTRY, data: { userEntryId: 'u1', artifactIds: [`${OTHER}.notes`, 'not an id'] } }];
    expect(touchedArtifactIds(branch, CHAT)).toEqual([]);
    expect(touchedArtifactIds([{ type: 'custom', customType: ARTIFACT_ATTACHED_ENTRY, data: { userEntryId: 'u1', artifactIds: [`${OTHER}.notes`] } }], CHAT)).toEqual([`${OTHER}.notes`]);
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { MAX_RESTORED_REFUSALS, type ArtifactAttachmentInput, type ChatAttachmentInput, type CommitAttachmentInput, type McpResourceAttachmentInput, type RestoredAttachmentRefusal } from '@shared/types/chat-attachment';
import type { TerminalAttachmentInput } from '@shared/types/terminal-attachment';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import { MAX_PENDING_TERMINAL_ATTACHMENTS, MAX_PENDING_TERMINAL_ATTACHMENT_CHARS, TerminalAttachmentManager } from '../terminal-attachment-manager';
import { createChatHandlers } from '../message-router/handlers/chat-handlers';
import type { HandlerContext, HandlerDependencies } from '../message-router/types';
import { createHarness, folderEntry, makeFakeHost, type Harness } from './panel-manager-harness';

vi.mock('../ide-context-manager', () => ({
  IdeContextManager: class {
    refresh(): void {}
    dispose(): void {}
  },
}));

const terminal = (text: string): TerminalAttachmentInput => ({ kind: 'terminal', source: 'command', commandLine: 'npm test', exitCode: 1, terminalTitle: 'pwsh', text, omittedLines: 0 });
const COMMIT: CommitAttachmentInput = { kind: 'commit', hash: 'c'.repeat(40), subject: 'Fix', author: 'Ada', authorDate: 1, text: 'diff', omittedLines: 0 };
const mcp = (serverId: string, uri = 'docs://auth-flow.md'): McpResourceAttachmentInput => ({ kind: 'mcpResource', server: 'docs-server', uri, name: 'auth-flow.md', serverId });

const updates = (posted: readonly ExtensionToWebviewMessage[]) => posted.flatMap((message) => (message.type === 'terminalAttachmentsUpdate' ? [message] : []));
const lastRefusals = (posted: readonly ExtensionToWebviewMessage[]): readonly RestoredAttachmentRefusal[] => updates(posted).at(-1)?.refused ?? [];

let h: Harness | undefined;
afterEach(() => {
  h?.dispose();
  h = undefined;
});

// an artifact the chat may open as core reads it now: its title and latest version
const artifactNow = (artifactId: string): ArtifactAttachmentInput => ({ kind: 'artifact', artifactId, title: `Page ${artifactId}`, version: 2 });

async function chat(name: string, serverIdNow = 'server-2', artifacts: readonly string[] | ((artifactId: string) => Promise<ArtifactAttachmentInput | undefined>) = []) {
  h = createHarness([folderEntry(path.join(path.resolve(os.tmpdir(), name), 'alpha'))]);
  const host = makeFakeHost();
  const panelId = await h.manager.initializeHost(host);
  host.send({ type: 'ready', panelToken: '00000000-0000-4000-8000-000000000000' });
  const session = h.sessions.at(-1)! as unknown as Record<string, unknown>;
  session['mcpUserResources'] = () => ({ serverIdOf: (server: string) => (server === 'docs-server' ? serverIdNow : undefined) });
  const attachment = typeof artifacts === 'function' ? artifacts : async (artifactId: string) => (artifacts.includes(artifactId) ? artifactNow(artifactId) : undefined);
  session['artifacts'] = { attachment, attachmentRead: () => { throw new Error('a restore reads no artifact content'); } };
  return { host, panelId, manager: h.manager };
}

describe('PanelManager draft attachments', () => {
  it('answers what a stored draft keeps and tells its listener on every change, never through the chat entry', async () => {
    const { panelId, manager } = await chat('drafts-held');
    const changed: string[] = [];
    manager.onAttachmentsChanged((id) => changed.push(id));
    manager.addTerminalAttachment(panelId, terminal('out'));
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [terminal('out')], refused: [] });
    expect(changed).toEqual([panelId]);
  });

  it('re-adds a draft\'s attachments while core still runs the server an MCP resource came from', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-same', 'server-1');
    await manager.restoreAttachments(panelId, [terminal('out'), COMMIT, mcp('server-1')], []);
    expect(manager.draftAttachments(panelId)!.pending.map((input) => input.kind)).toEqual(['terminal', 'commit', 'mcpResource']);
    expect(lastRefusals(host.posted)).toEqual([]);
  });

  it('lists an MCP resource whose server changed for Re-attach, with no reason, and keeps it in the draft', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-mcp', 'server-2');
    await manager.restoreAttachments(panelId, [mcp('server-1')], []);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [], refused: [mcp('server-1')] });
    const [refusal] = lastRefusals(host.posted);
    expect(refusal).toMatchObject({ retry: 'reattach', attachment: { kind: 'mcpResource', server: 'docs-server', name: 'auth-flow.md' } });
    expect(refusal!.reason).toBeUndefined();
    expect(refusal!.attachment.id).toBe(refusal!.id);
  });

  it('keeps an artifact that is gone with core\'s reason and Remove only, never dropping it, and re-adds one it may open as it is now', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-artifact', 'server-2', ['kept']);
    await manager.restoreAttachments(panelId, [{ kind: 'artifact', artifactId: 'kept', title: 'Kept' }, { kind: 'artifact', artifactId: 'gone', title: 'Gone' }], []);
    expect(manager.draftAttachments(panelId)!.pending).toEqual([artifactNow('kept')]);
    expect(lastRefusals(host.posted)).toEqual([expect.objectContaining({ retry: null, reason: { message: 'The artifact {0} is gone, or this chat may not open it.', args: ['Gone'] } })]);
  });

  it('adds an artifact the composer already holds once', async () => {
    const { panelId, manager } = await chat('drafts-restore-artifact-twice', 'server-2', ['kept']);
    await manager.restoreAttachments(panelId, [{ kind: 'artifact', artifactId: 'kept', title: 'Kept' }], []);
    await manager.restoreAttachments(panelId, [{ kind: 'artifact', artifactId: 'kept', title: 'Kept' }, { kind: 'artifact', artifactId: 'kept', title: 'Kept' }], []);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [artifactNow('kept')], refused: [] });
  });

  it('applies a panel\'s restores in the order they came, so a resume\'s replace wins over an earlier open still reading', async () => {
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const { panelId, manager } = await chat('drafts-restore-order', 'server-2', async (artifactId) => {
      await released;
      return artifactNow(artifactId);
    });
    const opened = manager.restoreAttachments(panelId, [{ kind: 'artifact', artifactId: 'slow', title: 'Slow' }], []);
    const resumed = manager.restoreAttachments(panelId, [COMMIT], [], true);
    release();
    await Promise.all([opened, resumed]);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [COMMIT], refused: [] });
  });

  it('redacts a secret in a restored terminal or commit attachment again', async () => {
    const SECRET = `ghp_${'A'.repeat(36)}`;
    const { panelId, manager } = await chat('drafts-restore-redacted');
    await manager.restoreAttachments(panelId, [terminal(`push ${SECRET}`), { ...COMMIT, subject: `Use ${SECRET}`, text: `+ key ${SECRET}` }], []);
    const held = JSON.stringify(manager.draftAttachments(panelId));
    expect(held).not.toContain(SECRET);
    expect(held.match(/\[redacted\]/g)).toHaveLength(3);
  });

  it('keeps at most the refusals a stored draft holds', async () => {
    const { panelId, manager } = await chat('drafts-restore-refusals', 'server-2');
    const refused = Array.from({ length: MAX_RESTORED_REFUSALS + 1 }, (_, index) => mcp('server-1', `docs://${index}`));
    await manager.restoreAttachments(panelId, refused, []);
    expect(manager.draftAttachments(panelId)!.refused).toEqual(refused.slice(0, MAX_RESTORED_REFUSALS));
  });

  it('refuses attachments past the cap with Retry, without dropping the oldest, and retries one once a slot frees', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-cap');
    const inputs: ChatAttachmentInput[] = Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS + 1 }, (_, index) => terminal(`out ${index}`));
    await manager.restoreAttachments(panelId, inputs, []);
    expect(manager.draftAttachments(panelId)!.pending).toEqual(inputs.slice(0, MAX_PENDING_TERMINAL_ATTACHMENTS));
    const [refusal] = lastRefusals(host.posted);
    expect(refusal).toMatchObject({ retry: 'retry', reason: { message: 'A message holds at most {0} attachments. Remove one to attach another.', args: [MAX_PENDING_TERMINAL_ATTACHMENTS] } });

    const held = h!.instance(panelId).terminalAttachments;
    held.retryRefused(refusal!.id);
    expect(lastRefusals(host.posted)[0]).toMatchObject({ failed: true, retry: 'retry' });
    expect(manager.draftAttachments(panelId)!.pending).toHaveLength(MAX_PENDING_TERMINAL_ATTACHMENTS);

    held.remove(updates(host.posted).at(-1)!.attachments[0]!.id);
    held.retryRefused(refusal!.id);
    expect(lastRefusals(host.posted)).toEqual([]);
    expect(manager.draftAttachments(panelId)!.pending.at(-1)).toEqual(terminal(`out ${MAX_PENDING_TERMINAL_ATTACHMENTS}`));
  });

  it('refuses text past the character bound with Retry', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-chars');
    await manager.restoreAttachments(panelId, [terminal('a'.repeat(MAX_PENDING_TERMINAL_ATTACHMENT_CHARS)), terminal('b')], []);
    expect(manager.draftAttachments(panelId)!.pending).toHaveLength(1);
    expect(lastRefusals(host.posted)).toEqual([expect.objectContaining({ retry: 'retry', attachment: expect.objectContaining({ kind: 'terminal' }) })]);
  });

  it('restores refused inputs after the pending ones, checked again', async () => {
    const { host, panelId, manager } = await chat('drafts-restore-refused', 'server-1');
    await manager.restoreAttachments(panelId, [terminal('out')], [mcp('server-1'), mcp('server-0', 'docs://other')]);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [terminal('out'), mcp('server-1')], refused: [mcp('server-0', 'docs://other')] });
    expect(lastRefusals(host.posted)).toHaveLength(1);
  });

  it('removes one refusal, and Dismiss removes every one left from the draft', async () => {
    const { host, panelId, manager } = await chat('drafts-dismiss', 'server-9');
    await manager.restoreAttachments(panelId, [mcp('server-1'), mcp('server-1', 'docs://b'), mcp('server-1', 'docs://c')], []);
    const [first] = lastRefusals(host.posted);
    const held = h!.instance(panelId).terminalAttachments;
    held.removeRefused(first!.id);
    expect(lastRefusals(host.posted)).toHaveLength(2);
    held.dropRefused();
    expect(lastRefusals(host.posted)).toEqual([]);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [], refused: [] });
  });

  it('replaces the panel\'s pending and refused attachments with a resumed conversation\'s, an empty set included', async () => {
    const { host, panelId, manager } = await chat('drafts-replace', 'server-2');
    await manager.restoreAttachments(panelId, [terminal('left behind')], [mcp('server-1')]);
    await manager.restoreAttachments(panelId, [COMMIT], [], true);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [COMMIT], refused: [] });
    expect(lastRefusals(host.posted)).toEqual([]);
    await manager.restoreAttachments(panelId, [], [], true);
    expect(manager.draftAttachments(panelId)).toEqual({ pending: [], refused: [] });
    expect(updates(host.posted).at(-1)!.attachments).toEqual([]);
  });

  it('throws for a chat that is not loaded', async () => {
    const { manager } = await chat('drafts-unknown');
    await expect(manager.restoreAttachments('nope', [], [])).rejects.toThrow('The chat is not loaded');
  });
});

describe('PanelManager.keepUndelivered', () => {
  it('returns the session\'s queue as content without posting to the page', async () => {
    const { host, panelId, manager } = await chat('drafts-keep');
    const keep = vi.fn(() => [{ type: 'text' as const, text: 'queued one' }]);
    (h!.sessions.at(-1)! as unknown as Record<string, unknown>)['keepUndelivered'] = keep;
    const before = host.posted.length;
    expect(manager.keepUndelivered(panelId)).toEqual([{ type: 'text', text: 'queued one' }]);
    expect(keep).toHaveBeenCalledTimes(1);
    expect(host.posted).toHaveLength(before);
  });
});

describe('the restore notice\'s messages', () => {
  function handlers(outcome = 'sent', slash = 'text') {
    const sent: ExtensionToWebviewMessage[] = [];
    const deps = {
      postMessage: (_host: unknown, message: ExtensionToWebviewMessage) => { sent.push(message); },
      storageManager: { broadcastPromptHistoryEntry: vi.fn() },
      workspaceManager: { findSkill: async () => undefined, findCommand: async () => undefined },
      markUserTypedDuringTurn: vi.fn(),
      worktrees: () => ({ interceptSend: () => false }),
      platform: {},
    } as unknown as HandlerDependencies;
    const terminalAttachments = new TerminalAttachmentManager((attachments, _added, refused) => sent.push({ type: 'terminalAttachmentsUpdate', attachments, ...(refused.length > 0 ? { refused } : {}) }));
    const ctx = {
      host: { id: 'panel-1' },
      session: { sendMessage: vi.fn(async () => outcome), resolveSlashInvocation: async () => ({ kind: slash }), beginSend: () => ({ signal: new AbortController().signal, end: () => undefined }), artifacts: {} },
      ideContextManager: { getDisplayInfo: () => null },
      terminalAttachments,
    } as unknown as HandlerContext;
    const chat = createChatHandlers(deps);
    const send = (message: WebviewToExtensionMessage) => chat[message.type]!(message, ctx);
    return { sent, terminalAttachments, send };
  }
  const full = Array.from({ length: MAX_PENDING_TERMINAL_ATTACHMENTS }, (_, index) => ({ attachment: terminal(`held ${index}`) }));

  it('Retry re-adds a cap refusal through core, which refuses it again while the composer is full', async () => {
    const t = handlers();
    t.terminalAttachments.restoreDraft([...full, { attachment: COMMIT }]);
    const [refusal] = t.terminalAttachments.refusalInfo();
    await t.send({ type: 'retryRestoredAttachment', id: refusal!.id });
    expect(t.terminalAttachments.refusalInfo()).toEqual([expect.objectContaining({ id: refusal!.id, failed: true })]);
    await t.send({ type: 'removeTerminalAttachment', id: t.terminalAttachments.displayInfo()[0]!.id });
    await t.send({ type: 'retryRestoredAttachment', id: refusal!.id });
    expect(t.terminalAttachments.refusalInfo()).toEqual([]);
    expect(t.terminalAttachments.heldInputs().pending.at(-1)).toEqual(COMMIT);
  });

  it('Re-attach takes its refusal with the add, and leaves focus to the page that attached', () => {
    const added: boolean[] = [];
    const held = new TerminalAttachmentManager((_attachments, focus) => added.push(focus));
    held.restoreDraft([{ attachment: mcp('a'), refused: { retry: 'reattach' } }]);
    held.addReattached(mcp('b'));
    expect(added).toEqual([false, false]);
    expect(held.refusalInfo()).toEqual([]);
  });

  it('Remove and Dismiss take refusals out of the draft; a malformed id changes nothing', async () => {
    const t = handlers();
    t.terminalAttachments.restoreDraft([mcp('a'), mcp('b', 'docs://b')].map((attachment) => ({ attachment, refused: { retry: 'reattach' as const } })));
    await t.send({ type: 'removeRestoredAttachment', id: 7 as unknown as string });
    expect(t.terminalAttachments.refusalInfo()).toHaveLength(2);
    await t.send({ type: 'removeRestoredAttachment', id: t.terminalAttachments.refusalInfo()[0]!.id });
    expect(t.terminalAttachments.refusalInfo()).toHaveLength(1);
    await t.send({ type: 'dismissRestoreNotice' });
    expect(t.terminalAttachments.heldInputs()).toEqual({ pending: [], refused: [] });
    expect(t.sent.at(-1)).toEqual({ type: 'terminalAttachmentsUpdate', attachments: [] });
  });

  it('a send takes the notice away with it', async () => {
    const t = handlers();
    t.terminalAttachments.restoreDraft([{ attachment: mcp('a'), refused: { retry: 'reattach' } }]);
    await t.send({ type: 'sendMessage', content: 'go', sessionId: null });
    expect(t.terminalAttachments.refusalInfo()).toEqual([]);
  });

  it('keeps the notice for a send that comes back to the composer, and for a command, whose attachments stay', async () => {
    const t = handlers('unsent');
    t.terminalAttachments.restoreDraft([{ attachment: mcp('a'), refused: { retry: 'reattach' } }, { attachment: terminal('out') }]);
    await t.send({ type: 'sendMessage', content: 'go', sessionId: null });
    expect(t.terminalAttachments.refusalInfo()).toHaveLength(1);

    const command = handlers('sent', 'command');
    command.terminalAttachments.restoreDraft([{ attachment: mcp('a'), refused: { retry: 'reattach' } }, { attachment: terminal('out') }]);
    const ids = command.terminalAttachments.displayInfo().map((info) => info.id);
    await command.send({ type: 'sendMessage', content: '/todos', sessionId: null, terminalAttachmentIds: ids });
    expect(command.terminalAttachments.refusalInfo()).toHaveLength(1);
    expect(command.terminalAttachments.displayInfo().map((info) => info.id)).toEqual(ids);
  });
});

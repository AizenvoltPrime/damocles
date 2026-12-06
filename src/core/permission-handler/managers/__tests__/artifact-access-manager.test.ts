import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { ToolCallEvent } from '@earendil-works/pi-coding-agent';
import { ArtifactAccessManager, type ArtifactAccessAnnounce, type ArtifactAccessAsk } from '../artifact-access-manager';
import { PermissionState } from '../../state';
import { PermissionHandler } from '../..';
import { createFakePlatform } from '../../../../__mocks__/fake-platform';
import type { ExtensionToWebviewMessage } from '../../../../shared/types/messages';
import { getPiCodingAgent, initPiLoader } from '../../../pi-session/pi-loader';
import { runPermissionGate, type PanelGateContext, type PreToolUseHookGate } from '../../../pi-session/permission-gate';
import { ShellCancelStore } from '../../../pi-session/tools/shell-cancel-registry';

// A page's access prompt is the user's alone: only resolveAccess settles it with an answer.

const ASK: ArtifactAccessAsk = { artifactId: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.board', title: 'Release board', access: { kind: 'model' } };

function announcing() {
  const opened: Array<{ promptId: string; access: unknown; ask: ArtifactAccessAsk }> = [];
  const closed: string[] = [];
  const announce: ArtifactAccessAnnounce = { opened: (promptId, ask) => opened.push({ promptId, access: ask.access, ask }), closed: (promptId) => closed.push(promptId) };
  return { announce, opened, closed };
}

function setup() {
  const state = new PermissionState();
  let changes = 0;
  state.onPendingChanged = () => changes++;
  return { state, manager: new ArtifactAccessManager(state), changes: () => changes, ...announcing() };
}

describe('ArtifactAccessManager', () => {
  it('raises an artifactAccess prompt main is told of, holds it in the pending state, and resolves with the answer, which main is told of only once the caller recorded it', async () => {
    const { state, manager, announce, opened, closed, changes } = setup();
    const answer = manager.requestAccess(ASK, announce, new AbortController().signal);
    expect(opened).toHaveLength(1);
    const { promptId } = opened[0]!;
    expect(opened[0]!.access).toEqual({ kind: 'model' });
    expect(state.pendingPrompts()).toEqual([{ id: promptId, kind: 'artifactAccess', request: { type: 'artifactAccessRequest', ...ASK } }]);
    expect(changes()).toBe(1);
    expect(manager.resolveAccess(promptId, true)).toBe(true);
    expect(state.pendingPrompts()).toEqual([]);
    expect(changes()).toBe(2);
    const answered = await answer;
    expect(answered?.allowed).toBe(true);
    // main reads the grants when told the prompt closed, so the caller announces it after writing them
    expect(closed).toEqual([]);
    answered!.closed();
    expect(closed).toEqual([promptId]);
  });

  it("tells main a tool call's ask whole, with its host and every-call flag, and holds the tool in the pending state", async () => {
    const { state, manager, announce, opened } = setup();
    const ask: ArtifactAccessAsk = { artifactId: ASK.artifactId, title: 'Release board', access: { kind: 'tool', name: 'ForgeIssues' }, forge: 'github', everyCall: true };
    const answer = manager.requestAccess(ask, announce, new AbortController().signal);
    expect(opened[0]!.ask).toEqual(ask);
    expect(state.pendingPrompts()).toEqual([{ id: opened[0]!.promptId, kind: 'artifactAccess', request: { type: 'artifactAccessRequest', artifactId: ASK.artifactId, title: 'Release board', access: { kind: 'tool', name: 'ForgeIssues' } } }]);
    manager.resolveAccess(opened[0]!.promptId, true);
    expect((await answer)?.allowed).toBe(true);
  });

  it('resolves false on Deny', async () => {
    const { manager, announce, opened } = setup();
    const answer = manager.requestAccess(ASK, announce, new AbortController().signal);
    manager.resolveAccess(opened[0]!.promptId, false);
    expect((await answer)?.allowed).toBe(false);
  });

  it('ignores a stale answer: one for a prompt it never raised and a second one', async () => {
    const { manager, announce, opened, closed } = setup();
    const answer = manager.requestAccess(ASK, announce, new AbortController().signal);
    const { promptId } = opened[0]!;
    expect(manager.resolveAccess('artifactaccess-unknown', true)).toBe(false);
    expect(manager.resolveAccess(promptId, false)).toBe(true);
    expect(manager.resolveAccess(promptId, true)).toBe(false);
    const answered = await answer;
    expect(answered?.allowed).toBe(false);
    answered!.closed();
    expect(closed).toEqual([promptId]);
  });

  it('closes unanswered when its signal aborts, and a later answer changes nothing', async () => {
    const { state, manager, announce, opened, closed } = setup();
    const stop = new AbortController();
    const answer = manager.requestAccess(ASK, announce, stop.signal);
    const { promptId } = opened[0]!;
    stop.abort();
    expect(await answer).toBeUndefined();
    expect(closed).toEqual([promptId]);
    expect(state.pendingPrompts()).toEqual([]);
    expect(manager.resolveAccess(promptId, true)).toBe(false);
    expect(closed).toEqual([promptId]);
  });

  it('raises nothing on a signal that already aborted', async () => {
    const { state, manager, announce, opened, closed } = setup();
    const stop = new AbortController();
    stop.abort();
    expect(await manager.requestAccess(ASK, announce, stop.signal)).toBeUndefined();
    expect(opened).toEqual([]);
    expect(closed).toEqual([]);
    expect(state.pendingPrompts()).toEqual([]);
  });

  it('a chat dropping its prompts closes it unanswered', async () => {
    const { state, manager, announce, opened, closed } = setup();
    const answer = manager.requestAccess(ASK, announce, new AbortController().signal);
    state.clearAll();
    expect(await answer).toBeUndefined();
    expect(closed).toEqual([opened[0]!.promptId]);
  });
});

describe('PermissionHandler and the artifactAccess prompt: only the user answers it', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dam-artifact-access-'));
  // the gate's control-file check needs pi, which core loads at start, before any call
  beforeAll(async () => {
    await initPiLoader();
  }, 30_000);
  afterAll(() => fs.rmSync(workspace, { recursive: true, force: true }));

  function handlerWith(rules?: { allow: string[] }) {
    fs.rmSync(path.join(workspace, '.damocles'), { recursive: true, force: true });
    if (rules) {
      fs.mkdirSync(path.join(workspace, '.damocles'), { recursive: true });
      fs.writeFileSync(path.join(workspace, '.damocles', 'settings.local.json'), JSON.stringify({ permissions: rules }));
    }
    const handler = new PermissionHandler(createFakePlatform(), getPiCodingAgent);
    handler.setWorkspacePath(workspace);
    handler.setCwd(workspace);
    const posted: ExtensionToWebviewMessage[] = [];
    handler.setPostMessage((message) => posted.push(message));
    const panel = {
      permissionHandler: handler,
      isPlanMode: () => false,
      shellCancel: new ShellCancelStore().forContext(() => undefined),
      postMessage: () => undefined,
    } as unknown as PanelGateContext;
    const { announce, opened, closed } = announcing();
    const answer = handler.requestArtifactAccess(ASK, announce, new AbortController().signal);
    const kinds = () => handler.pendingPrompts().map((prompt) => prompt.kind);
    return { handler, posted, panel, answer, opened, closed, kinds };
  }

  const ev = (toolName: string, toolCallId: string, input: Record<string, unknown>): ToolCallEvent => ({ type: 'tool_call', toolName, toolCallId, input }) as unknown as ToolCallEvent;

  it('stays open through YOLO and every mode, while their re-check approves an open tool prompt', async () => {
    const { handler, panel, posted, answer, opened, closed, kinds } = handlerWith();
    const shell = runPermissionGate(ev('bash', 's1', { command: 'npm test' }), panel, undefined);
    await expect.poll(() => posted.filter((message) => message.type === 'requestPermission')).toHaveLength(1);
    expect(kinds()).toEqual(['artifactAccess', 'approval']);
    expect(handler.setDangerouslySkipPermissions(true)).toBe(true);
    expect(await shell).toBeUndefined();
    for (const mode of ['acceptEdits', 'plan', 'default'] as const) handler.setPermissionMode(mode);
    handler.setDangerouslySkipPermissions(false);
    handler.setDangerouslySkipPermissions(true);
    expect(kinds()).toEqual(['artifactAccess']);
    expect(closed).toEqual([]);
    expect(handler.answerArtifactAccess(opened[0]!.promptId, true)).toBe(true);
    expect((await answer)?.allowed).toBe(true);
  });

  it('is never posted to a webview, a returning one included', () => {
    const { handler, posted } = handlerWith();
    handler.repostPendingPrompts();
    expect(posted).toEqual([]);
  });

  it('a settings allow rule and a PreToolUse hook allow decide tool calls and leave it open', async () => {
    const { panel, kinds, closed, answer, handler, opened } = handlerWith({ allow: ['Bash'] });
    expect(await runPermissionGate(ev('bash', 's1', { command: 'npm test' }), panel, undefined)).toBeUndefined();
    const hook: PreToolUseHookGate = {
      run: vi.fn(async () => ({ decision: 'allow' as const, finalInput: {}, mutated: false, anyFailed: false, systemMessages: [] })),
      onDecision: () => undefined,
      notify: () => undefined,
      stashContext: () => undefined,
    };
    expect(await runPermissionGate(ev('bash', 's2', { command: 'npm run build' }), panel, undefined, null, hook)).toBeUndefined();
    expect(hook.run).toHaveBeenCalled();
    expect(kinds()).toEqual(['artifactAccess']);
    expect(closed).toEqual([]);
    handler.answerArtifactAccess(opened[0]!.promptId, false);
    expect((await answer)?.allowed).toBe(false);
  });
});

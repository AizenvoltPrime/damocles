// What a host's attach does with each chat remote-state.json kept for it (docs/invariants.md "Remote daemon and wire").
import type { ChatPermissions } from '../../core-protocol';
import type { CoreClient } from '../core-client';
import { keptSetupOf, type KeptSetup } from '../saved-setups';
import type { RemoteChatRecord } from './remote-state';

export interface KeptChatProjects {
  // the project is listed, or a move's host part re-keyed the chat to its new folder before the list names it
  readonly known: (projectKey: string) => boolean;
  readonly absent: (projectKey: string) => boolean;
}

/** open: reopened on the host's core; closed: kept until its folder is back or its move is done; dropped: its project left the list. */
export type KeptChatFate = 'open' | 'closed' | 'dropped';

export function keptChatFate(projectKey: string | undefined, projects: KeptChatProjects): KeptChatFate {
  if (projectKey === undefined) return 'open';
  // a key no project lists reads present
  if (!projects.known(projectKey)) return 'dropped';
  return projects.absent(projectKey) ? 'closed' : 'open';
}

/**
 * The kept chats to reopen: of those naming one conversation the one whose page token is `selected` (the chat to select again),
 * else the first, and none naming a conversation `shown` names.
 */
export function oncePerConversation<T extends Pick<RemoteChatRecord, 'sessionId' | 'panelToken'>>(records: readonly T[], shown: Iterable<string>, selected?: string): T[] {
  // a device shows a panel in one view, so a second view of the conversation could join no panel
  const opened = new Set(shown);
  const kept = new Map<string, T>();
  for (const record of records) {
    if (record.sessionId === undefined || opened.has(record.sessionId)) continue;
    if (!kept.has(record.sessionId) || record.panelToken === selected) kept.set(record.sessionId, record);
  }
  return records.filter((record) => record.sessionId === undefined || kept.get(record.sessionId) === record);
}

/**
 * Kept chats reopening while the window runs (a folder back, a move done): every chat's view opens first, so a selection made
 * while they restore finds its chat loaded instead of opening the conversation in a second view, then their restores run one
 * after another. `restored` is each chat's own restore, which a failure of an earlier one does not stop.
 */
export function openThenRestore<R, V>(records: readonly R[], open: (record: R) => V, restore: (view: V, record: R) => Promise<void>): Array<{ readonly view: V; readonly restored: Promise<void> }> {
  const opened = records.map((record) => ({ record, view: open(record) }));
  let previous: Promise<unknown> = Promise.resolve();
  return opened.map(({ record, view }) => {
    const restored = previous.then(() => restore(view, record));
    previous = restored.catch(() => undefined);
    return { view, restored };
  });
}

export interface KeptChatOpen {
  // the chat's view joins the panel its page token names, else the one holding sessionId; false when none does
  readonly join: (viewKey: string | undefined, sessionId: string | undefined) => Promise<boolean>;
  // a new panel restores the chat into the view a failed join left relayed
  readonly restoreJoining: () => Promise<void>;
  // a new panel restores the chat into its view
  readonly restore: () => Promise<void>;
  // runs either restore, whose new core panel lacks the attachments the chat's draft kept (DraftAttachments.open)
  readonly freshPanel: (restore: () => Promise<void>) => Promise<void>;
}

/**
 * Reopens a kept chat: under the epoch it was open in, its own panel, else a restore; under a new one, the panel another device
 * restored its conversation into, else a restore, so no device restores a second panel of a conversation it could join.
 */
export async function reopenKeptChat(record: Pick<RemoteChatRecord, 'panelToken' | 'sessionId'>, rejoin: boolean, open: KeptChatOpen): Promise<void> {
  if (!rejoin && record.sessionId === undefined) return open.freshPanel(open.restore);
  if (await open.join(rejoin ? record.panelToken : undefined, record.sessionId)) return;
  await open.freshPanel(open.restoreJoining);
}

/** A loaded new chat's record: its panel, project, chat worktree, and the setup, mode and YOLO its core published. */
export function newChatRecord(chat: {
  readonly authority: string;
  readonly panelToken: string;
  readonly panelId: string;
  readonly projectKey: string | undefined;
  readonly worktreeId: string | undefined;
  readonly kept: KeptSetup;
}): RemoteChatRecord {
  const { authority, panelToken, panelId, projectKey, worktreeId, kept } = chat;
  return {
    authority,
    panelToken,
    panelId,
    ...(projectKey !== undefined ? { projectKey } : {}),
    ...(projectKey !== undefined && worktreeId !== undefined ? { worktreeId } : {}),
    ...keptSetupOf(kept),
  };
}

/** The panel a kept chat's view reopens under: its record's, so its chat id stays new:<panelId>, else a fresh one. */
export function keptChatPanelId(record: Pick<RemoteChatRecord, 'panelId'>, fresh: () => string): string {
  return record.panelId ?? fresh();
}

/** A kept record reopens the new chat new:<panelId>: one naming that panel and no session, loaded, parked or skipped. */
export function keepsNewChat(records: Iterable<Pick<RemoteChatRecord, 'panelId' | 'sessionId'>>, panelId: string): boolean {
  for (const record of records) if (record.panelId === panelId && record.sessionId === undefined) return true;
  return false;
}

/** The kept chats an attach reopens: a parked one stays parked (ParkedChats) until it is selected. */
export function reopenedAtAttach<T extends Pick<RemoteChatRecord, 'parked'>>(records: readonly T[]): T[] {
  return records.filter((record) => record.parked !== true);
}

export interface KeptNewChatStart {
  readonly client: Pick<CoreClient, 'restoreChat' | 'restoreRelayed' | 'startInWorktree' | 'startRelayedInWorktree'>;
  readonly view: Parameters<CoreClient['restoreChat']>[0] & { readonly isDisposed: boolean };
  // the project the chat's view opened in
  readonly projectKey: string | undefined;
  // the chat worktree its record names, and New Chat in This Worktree's target for it while main lists that worktree live
  readonly worktreeId: string | undefined;
  readonly liveWorktree: { readonly projectKey: string; readonly worktreeId: string } | undefined;
  // what its ended core published for it after an engine restart, else the mode and YOLO its park or relaunch kept (restoredPermissions)
  readonly permissions: ChatPermissions | undefined;
  // main relays the view already: a rejoin core refused
  readonly relayed: boolean;
  readonly log: (line: string) => void;
}

/**
 * A kept new chat starts again where it worked, since what it holds was typed there (docs/invariants.md "Desktop host", held
 * messages): in its chat worktree while main lists it live in the chat's project, else in its project.
 */
export async function startKeptNewChat(start: KeptNewChatStart): Promise<void> {
  const { client, view, projectKey, worktreeId, liveWorktree, permissions, relayed, log } = start;
  if (projectKey !== undefined && liveWorktree?.projectKey === projectKey) {
    try {
      if (relayed) await client.startRelayedInWorktree(view.panelId, projectKey, liveWorktree.worktreeId, permissions);
      else await client.startInWorktree(view, projectKey, liveWorktree.worktreeId, permissions);
      return;
    } catch (err) {
      if (view.isDisposed) return;
      // the start relayed the view either way
      log(`[remote] a new chat could not start again in its worktree ${liveWorktree.worktreeId}, so it opens in its project: ${err instanceof Error ? err.message : String(err)}`);
      await client.restoreRelayed(view.panelId, permissions, projectKey);
      return;
    }
  }
  if (worktreeId !== undefined) log(`[remote] the worktree ${worktreeId} of a new chat is gone, so it opens in its project`);
  if (relayed) await client.restoreRelayed(view.panelId, permissions, projectKey);
  else await client.restoreChat(view, projectKey, permissions);
}

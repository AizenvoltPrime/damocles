import type { ChatPermissions, ChatSetup } from '../core-protocol';
import type { PermissionMode } from '../../shared/types/settings';
import { NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import { restoredWorkspaceFolderKey } from '../../shared/restored-folder-key';
import type { PanelStateStore, PersistedChat } from './panel-state-store';
import type { RemoteChatRecord, RemoteState } from './remote/remote-state';
import { keptSetupOf, type KeptSetup } from './saved-setups';

/** A new chat the pool unloaded idle: listed until it is closed, and re-created with its setup when selected. */
export interface ParkedChat {
  readonly chatId: string;
  readonly panelId: string;
  readonly authority: string;
  readonly projectKey: string;
  // epoch ms of its last view before it parked, which the Chats list orders it by
  readonly parkedAt: number;
  // a remote chat's page token
  readonly panelToken?: string;
  // the live chat worktree it worked in, where it starts again
  readonly worktreeId?: string;
  readonly setup?: ChatSetup;
  readonly permissionMode?: PermissionMode;
  readonly dangerouslySkipPermissions?: true;
}

export type ParkingChat = Omit<ParkedChat, 'chatId' | 'parkedAt'>;

export interface ParkedChatsDeps {
  // a local parked chat lives in its panels.json entry
  readonly states: Pick<PanelStateStore, 'list' | 'get' | 'set' | 'park' | 'unpark' | 'setSetup' | 'delete'>;
  readonly remote: () => Pick<RemoteState, 'forgetChat'> | undefined;
  readonly clock: () => number;
  // the project a parked local chat lists under (parkedChatProjectKey); undefined while it cannot be known (whenProjectsKnown)
  readonly localProjectOf: (saved: PersistedChat) => string | undefined;
  // a host's parked records changed in memory: the caller writes the host's chats when it is attached (saveRemoteChats)
  readonly remoteChanged: (authority: string) => void;
  readonly log: (line: string) => void;
}

/** A parked chat New Chat reuses: its kept fields without its mode and YOLO, so core starts it in its folder's defaults, as a fresh chat. */
export function renewedForReuse<Kept extends KeptSetup>(kept: Kept): Omit<Kept, 'permissionMode' | 'dangerouslySkipPermissions'> {
  const { permissionMode: _mode, dangerouslySkipPermissions: _yolo, ...rest } = kept;
  return rest;
}

/** The mode and YOLO a parked or relaunched new chat starts in: its saved ones, which core still holds to the host's policy. */
export function restoredPermissions(saved: KeptSetup): ChatPermissions | undefined {
  return saved.permissionMode === undefined ? undefined : { permissionMode: saved.permissionMode, dangerouslySkipPermissions: saved.dangerouslySkipPermissions === true };
}

/**
 * ParkedChatsDeps.localProjectOf: none until main holds a ready core and its worktree records, so a chat whose project is not
 * known yet never reads as one whose project left.
 */
export function whenProjectsKnown<C>(core: () => C | undefined, recordsKnown: () => boolean, projectOf: (core: C, saved: PersistedChat) => string | undefined): (saved: PersistedChat) => string | undefined {
  return (saved) => {
    const ready = core();
    return ready !== undefined && recordsKnown() ? projectOf(ready, saved) : undefined;
  };
}

/** The Chats list's unlisted chats, newest first, each by its last view: a parked one's is its parkedAt. */
export function unlistedOrder(loaded: ReadonlyArray<{ readonly id: string; readonly viewedAt: number }>, parked: readonly ParkedChat[]): string[] {
  return [...loaded.map(({ id, viewedAt }) => ({ id, at: viewedAt })), ...parked.map((chat) => ({ id: chat.chatId, at: chat.parkedAt }))]
    .sort((a, b) => b.at - a.at)
    .map((entry) => entry.id);
}

export class ParkedChats {
  private readonly deps: ParkedChatsDeps;
  // by chat id
  private readonly remoteChats = new Map<string, ParkedChat>();

  constructor(deps: ParkedChatsDeps) {
    this.deps = deps;
  }

  /**
   * False when the chat does not park: a local one with no saved entry, or whose saved folder lists it in another project.
   * viewedAt: its last show (epoch ms), none for a chat never shown, which parks at the clock.
   */
  park(chat: ParkingChat, viewedAt?: number): boolean {
    const at = viewedAt ?? this.deps.clock();
    if (chat.authority !== 'local') {
      this.remoteChats.set(chatIdOf(chat.panelId), { chatId: chatIdOf(chat.panelId), parkedAt: at, ...chat });
      this.deps.remoteChanged(chat.authority);
      return true;
    }
    const saved = this.deps.states.get(chat.panelId);
    if (!saved) return false;
    // the project lists it and its restore opens there, from the folder its saved state names
    const state = typeof saved.state === 'object' && saved.state !== null ? saved.state : {};
    const folder = restoredWorkspaceFolderKey(saved.state);
    const withFolder = { ...saved, state: { ...state, workspaceFolderKey: folder ?? chat.projectKey } };
    if (this.deps.localProjectOf(withFolder) !== chat.projectKey) return false;
    if (folder === undefined) this.deps.states.set({ panelId: chat.panelId, state: withFolder.state });
    this.deps.states.setSetup(chat.panelId, keptSetupOf(chat));
    this.deps.states.park(chat.panelId, at, chat.worktreeId);
    return true;
  }

  /** Core kept the chat loaded after all. */
  unpark(chatId: string): void {
    this.take(chatId);
  }

  get(chatId: string): ParkedChat | undefined {
    const remote = this.remoteChats.get(chatId);
    if (remote || !chatId.startsWith(NEW_CHAT_ID_PREFIX)) return remote;
    const saved = this.deps.states.get(chatId.slice(NEW_CHAT_ID_PREFIX.length));
    return saved && this.localOf(saved);
  }

  listIn(projectKey: string): ParkedChat[] {
    return [...this.local(), ...this.remoteChats.values()].filter((chat) => chat.projectKey === projectKey);
  }

  /** The chat is being re-created: it is no longer parked, and a local one keeps its entry for its view. */
  take(chatId: string): ParkedChat | undefined {
    const chat = this.get(chatId);
    if (!chat) return undefined;
    if (chat.authority === 'local') {
      this.deps.states.unpark(chat.panelId);
    } else {
      this.remoteChats.delete(chatId);
      this.deps.remoteChanged(chat.authority);
    }
    return chat;
  }

  /** The chat was closed; false when it is not parked. */
  forget(chatId: string): boolean {
    const chat = this.get(chatId);
    if (!chat) return false;
    this.drop(chat);
    return true;
  }

  /** The parked chats of each project `gone` names leave with it. */
  forgetProjects(gone: (projectKey: string) => boolean): void {
    for (const chat of [...this.local(), ...this.remoteChats.values()]) if (gone(chat.projectKey)) this.drop(chat);
  }

  /** A relocated remote project's parked chats move with it; a local one's entries move with panels.json's relocate. */
  relocate(fromKey: string, toKey: string): void {
    const authorities = new Set<string>();
    for (const [chatId, chat] of this.remoteChats) {
      if (chat.projectKey !== fromKey) continue;
      this.remoteChats.set(chatId, { ...chat, projectKey: toKey });
      authorities.add(chat.authority);
    }
    for (const authority of authorities) this.deps.remoteChanged(authority);
  }

  /** A launch's remote parked chats, read from remote-state.json before any host attaches. */
  seedRemote(records: readonly RemoteChatRecord[]): void {
    for (const record of records) {
      const { authority, panelToken, projectKey, worktreeId, panelId, parkedAt } = record;
      if (record.parked !== true || panelId === undefined || projectKey === undefined || record.sessionId !== undefined) continue;
      this.remoteChats.set(chatIdOf(panelId), {
        chatId: chatIdOf(panelId), panelId, authority, projectKey, parkedAt: parkedAt ?? 0, panelToken,
        ...(worktreeId !== undefined ? { worktreeId } : {}), ...keptSetupOf(record),
      });
    }
  }

  /** The host's parked chats as its remote-state.json records. */
  remoteRecords(authority: string): RemoteChatRecord[] {
    return [...this.remoteChats.values()].filter((chat) => chat.authority === authority && chat.panelToken !== undefined).map((chat) => ({
      authority,
      panelToken: chat.panelToken!,
      projectKey: chat.projectKey,
      ...(chat.worktreeId !== undefined ? { worktreeId: chat.worktreeId } : {}),
      panelId: chat.panelId,
      parked: true,
      parkedAt: chat.parkedAt,
      ...keptSetupOf(chat),
    }));
  }

  /** Forget host: remote-state.json drops the host's records itself. */
  forgetAuthority(authority: string): void {
    for (const [chatId, chat] of [...this.remoteChats]) if (chat.authority === authority) this.remoteChats.delete(chatId);
  }

  private drop(chat: ParkedChat): void {
    if (chat.authority === 'local') {
      this.deps.states.delete(chat.panelId);
      return;
    }
    this.remoteChats.delete(chat.chatId);
    if (chat.panelToken !== undefined) {
      this.deps.remote()?.forgetChat(chat.authority, chat.panelToken).catch((err: unknown) => {
        this.deps.log(`[chats] forgetting parked chat ${chat.panelId} of ${chat.authority} failed: ${err instanceof Error ? err.message : String(err)}`);
      });
    }
    this.deps.remoteChanged(chat.authority);
  }

  private local(): ParkedChat[] {
    return this.deps.states.list().flatMap((saved) => this.localOf(saved) ?? []);
  }

  // undefined for a chat that is not parked or whose project cannot be known yet, which no forget drops
  private localOf(saved: PersistedChat): ParkedChat | undefined {
    const projectKey = saved.parked ? this.deps.localProjectOf(saved) : undefined;
    if (projectKey === undefined) return undefined;
    return {
      chatId: chatIdOf(saved.panelId), panelId: saved.panelId, authority: 'local', projectKey, parkedAt: saved.parkedAt ?? 0,
      ...(saved.worktreeId !== undefined ? { worktreeId: saved.worktreeId } : {}),
      ...keptSetupOf(saved),
    };
  }
}

const chatIdOf = (panelId: string): string => `${NEW_CHAT_ID_PREFIX}${panelId}`;

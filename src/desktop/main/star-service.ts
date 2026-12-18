import { authorityKeyOfProject } from '../../shared/project-location';
import type { TagColor } from '../../shared/tag-colors';
import type { OverlayAnswer, OverlayRequest } from '../preload/overlay-channels';
import type { PanelStar } from '../preload/panel-channels';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX, type StarredEdit, type StarredEditResult } from '../preload/shell-channels';
import { withGroupLook, type ChatListsStore, type StarGroup, type StarredChat } from './chat-lists-store';

export interface StarServiceDeps<Panel extends object> {
  readonly lists: Pick<ChatListsStore, 'ready' | 'starred' | 'groups' | 'star' | 'unstar' | 'moveStar' | 'editStarred' | 'pruneStarred' | 'setStarTitles'>;
  readonly chatAuthority: (chatId: string) => string;
  // true, after telling the user, while the authority's chats are mirrored transcripts
  readonly refusesMirrored: (authority: string) => boolean;
  // a loaded chat by its id, a new:<panelId> id by its panel whatever conversation it holds now
  readonly loadedChat: (chatId: string) => Panel | undefined;
  // the project of a parked new chat, by its new:<panelId> id
  readonly parkedProjectOf: (chatId: string) => string | undefined;
  // a new:<panelId> chat this computer saved, parked or still to reopen at the launch
  readonly savedNewChat: (chatId: string) => boolean;
  readonly projectOf: (panel: Panel) => string | undefined;
  // the authority has a core to ask
  readonly connected: (authority: string) => boolean;
  // the project whose list holds the stored chat, asked of the authority's core
  readonly storedProjectKey: (authority: string, chatId: string) => Promise<string | undefined>;
  // the chat's title as main last read it, '' for an untitled chat
  readonly titleOf: (projectKey: string, chatId: string) => string | undefined;
  // each tells the user why the chat cannot be starred
  readonly missingChat: () => void;
  readonly notConnected: (authority: string) => void;
  readonly info: (message: string) => void;
  readonly t: (message: string, ...args: Array<string | number>) => string;
  readonly stateChanged: () => void;
  readonly log: (line: string) => void;
  readonly report: (label: string) => (err: unknown) => void;
  readonly chatPages: () => Iterable<Panel>;
  // a page that shows no star: not a chat, an offline transcript, or a chat of a host listed from its mirror
  readonly starless: (panel: Panel) => boolean;
  // the stored session the page's chat is on, else its new:<panelId> id
  readonly chatIdOf: (panel: Panel) => string;
  readonly sendStar: (panel: Panel, star: PanelStar | null) => void;
}

/**
 * The starred chats' main side: one list across every project and host. Stars a stored chat in the project main resolves, or a
 * new chat main lists by its new:<panelId> id, unstars by chat id, edits the order and groups, carries a star across a clear and a
 * first write, prunes the ones a project's complete list lacks, and tells each chat page its star. ChatListsStore holds the list.
 */
export class StarService<Panel extends object> {
  private readonly deps: StarServiceDeps<Panel>;
  private readonly sent = new WeakMap<Panel, string>();
  // projects whose complete list is being read or failed, asked again only once their catalog changed
  private readonly pruning = new Set<string>();
  // by chat id, a title asked to be saved whose save is pending or failed
  private readonly titlesAsked = new Map<string, string>();
  // the open group editor's last edit, shown in place of the saved look until its request ends (editGroup); never saved
  private groupPreview: { readonly groupId: string; readonly name: string; readonly color: TagColor } | undefined;
  // stars and moves being written, which may star an id the shown lists lack
  private starWrites = 0;

  constructor(deps: StarServiceDeps<Panel>) {
    this.deps = deps;
    // a page created before the read was told no star
    void deps.lists.ready().then(() => this.publish()).catch(deps.report('Sending the chat pages their stars'));
  }

  starOf(chatId: string): StarredChat | undefined {
    return this.deps.lists.starred().find((star) => star.chatId === chatId);
  }

  /**
   * Stars a stored chat in its project, or unstars a chat of any project, a host with no connection included, as the list is
   * this computer's; the state is published whatever the write did. A new:<panelId> id names the conversation its panel holds now.
   */
  async setStarred(chatId: string, starred: boolean): Promise<void> {
    const { deps } = this;
    const loaded = deps.loadedChat(chatId);
    const id = loaded ? deps.chatIdOf(loaded) : chatId;
    if (!starred) {
      try {
        await deps.lists.unstar(id);
      } finally {
        deps.stateChanged();
      }
      return;
    }
    const authority = deps.chatAuthority(id);
    if (deps.refusesMirrored(authority)) return;
    const projectKey = id.startsWith(NEW_CHAT_ID_PREFIX) ? this.projectOfNew(id) : await this.projectOfStored(id, authority);
    if (projectKey === undefined) {
      if (id.startsWith(NEW_CHAT_ID_PREFIX) || deps.connected(authority)) deps.missingChat();
      else deps.notConnected(authority);
      return;
    }
    try {
      if (!(await this.whileStarring(() => deps.lists.star(projectKey, id, deps.titleOf(projectKey, id))))) {
        deps.info(deps.t('Damocles keeps at most {0} starred chats. Unstar one to star this chat.', MAX_STARRED_CHATS));
      }
    } finally {
      deps.stateChanged();
    }
  }

  /** Changes the stars' order or groups; whether it was saved, and a new group's id. An editGroup's preview shows until it settles. */
  async editStarred(edit: StarredEdit): Promise<StarredEditResult> {
    const { deps } = this;
    try {
      const result = await deps.lists.editStarred(edit);
      if (!result.saved) deps.log(`[chats] ignoring a ${edit.kind} edit of a starred chat or group main does not hold`);
      return result;
    } finally {
      if (edit.kind === 'editGroup' && this.groupPreview?.groupId === edit.groupId) this.groupPreview = undefined;
      deps.stateChanged();
    }
  }

  /**
   * The groups that hold a star of `shown`, in its order, the open editor's group as it previews; a group whose stars are all
   * hidden stays saved, unlisted.
   */
  shownGroups(shown: readonly { readonly groupId?: string }[]): StarGroup[] {
    const ids = [...new Set(shown.flatMap((star) => (star.groupId === undefined ? [] : [star.groupId])))];
    const groups = this.deps.lists.groups();
    const preview = this.groupPreview;
    return ids.flatMap((id) => groups.filter((group) => group.id === id)).map((group) => (preview?.groupId === group.id ? withGroupLook(group, preview.name, preview.color) : group));
  }

  /** The open group editor's edit (OVERLAY_CHANNELS.starGroupPreview), published and held until its request ends. */
  previewGroup(groupId: string, name: string, color: TagColor): void {
    this.groupPreview = { groupId, name, color };
    this.deps.stateChanged();
  }

  /**
   * Shows the group editor through `ask` and, however its request ends, commits what it kept and drops its preview: its answer,
   * else, for an editor main dismissed or that could not show or answer, its last preview, else the group as it opened. A commit
   * that fails leaves the group as saved and goes to `commitFailed`; `ask`'s own failure rejects. Answers the look it committed.
   */
  async editGroup(
    request: Extract<OverlayRequest, { kind: 'starGroupEditor' }>,
    ask: () => Promise<OverlayAnswer>,
    commitFailed: (err: unknown) => void,
  ): Promise<Extract<OverlayAnswer, { kind: 'starGroupEditor' }>> {
    let answer: OverlayAnswer | undefined;
    let kept: Extract<OverlayAnswer, { kind: 'starGroupEditor' }>;
    try {
      answer = await ask();
    } finally {
      const last = answer?.kind === 'starGroupEditor' ? answer : this.groupPreview?.groupId === request.groupId ? this.groupPreview : request;
      const look = withGroupLook({ id: request.groupId, color: last.color, collapsed: false }, last.name, last.color);
      kept = { kind: 'starGroupEditor', name: look.name ?? '', color: look.color };
      await this.editStarred({ kind: 'editGroup', groupId: request.groupId, name: kept.name, color: kept.color }).catch(commitFailed);
    }
    return kept;
  }

  /**
   * A clear (chat.cleared) replaced a conversation: its star goes to the chat in its place, keeping its slot and group, and the
   * conversation is left unstarred. `chatId` names the chat's id when the move runs, which a first write since may have changed.
   * Repeating it moves nothing.
   */
  moveCleared(replacedSessionId: string, chatId: () => string): Promise<void> {
    return this.move(replacedSessionId, chatId);
  }

  /** A new chat's first write gave it a session id, or it opened a stored conversation: its star follows it, in its place. */
  renamed(from: string, to: string): void {
    this.move(from, () => to).catch(this.deps.report('Moving a chat\'s star'));
  }

  /** A chat closed or deleted for good takes its star with it. */
  chatGone(chatId: string): void {
    void this.deps.lists.unstar(chatId).then((unstarred) => {
      if (unstarred) this.deps.stateChanged();
    }, this.deps.report('Unstarring a closed chat'));
  }

  /** A chat page's star: a chat of a connected host, stored or new, in a project main knows; null shows none. */
  panelStar(panel: Panel): PanelStar | null {
    const { deps } = this;
    if (deps.starless(panel) || deps.projectOf(panel) === undefined) return null;
    return { starred: this.starOf(deps.chatIdOf(panel)) !== undefined };
  }

  /** The star a page reads when it is created, which publish then sends only once it changed. */
  initialStar(panel: Panel): PanelStar | null {
    const star = this.panelStar(panel);
    this.sent.set(panel, JSON.stringify(star));
    return star;
  }

  /** The chat header's star button. */
  toggle(panel: Panel): void {
    const star = this.panelStar(panel);
    if (!star) {
      this.deps.log('[chats] ignoring a star button of a chat that cannot be starred');
      return;
    }
    this.setStarred(this.deps.chatIdOf(panel), !star.starred).catch(this.deps.report('Starring a chat'));
  }

  /** Each chat page hears its star when it changed: a star, a session id assigned, a host going offline. */
  publish(): void {
    for (const page of this.deps.chatPages()) {
      const star = this.panelStar(page);
      const text = JSON.stringify(star);
      if (this.sent.get(page) === text) continue;
      this.sent.set(page, text);
      this.deps.sendStar(page, star);
    }
  }

  /**
   * The stars of the projects `listed` holds, titled as main now knows them, else as saved. A known title that differs from the
   * saved one is saved, so its tab keeps it across a launch; a title already asked for is not asked again until it changes.
   */
  shown(listed: (projectKey: string) => boolean): StarredChat[] {
    const { deps } = this;
    const changed = new Map<string, string>();
    const stars = deps.lists.starred().filter((star) => listed(star.projectKey)).map((star) => {
      const title = deps.titleOf(star.projectKey, star.chatId);
      if (title === undefined) return star;
      if (title !== star.title && this.titlesAsked.get(star.chatId) !== title) changed.set(star.chatId, title);
      return { ...star, title };
    });
    if (changed.size === 0) return stars;
    for (const [chatId, title] of changed) this.titlesAsked.set(chatId, title);
    void deps.lists.setStarTitles(changed).then(() => {
      for (const [chatId, title] of changed) if (this.titlesAsked.get(chatId) === title) this.titlesAsked.delete(chatId);
    }, deps.report('Saving the starred chats\' titles'));
    return stars;
  }

  /**
   * A shown list of the project lacking one of its starred chats asks for the complete list, and the stars it lacks go; a loaded
   * chat stays starred, as the catalog may not list its first write yet, and so does a parked or saved new chat, which no catalog
   * lists. A complete list that failed is not asked for again until the catalog changed.
   */
  prune(projectKey: string, rows: readonly { readonly id: string }[], completeList: () => Promise<readonly { readonly id: string }[]>): void {
    const { deps } = this;
    const listed = new Set(rows.map((row) => row.id));
    if (this.pruning.has(projectKey) || deps.lists.starred().every((star) => star.projectKey !== projectKey || listed.has(star.chatId))) return;
    this.pruning.add(projectKey);
    void completeList().then(async (all) => {
      this.pruning.delete(projectKey);
      const kept = new Set(all.map((row) => row.id));
      return deps.lists.pruneStarred(projectKey, (id) => kept.has(id) || deps.loadedChat(id) !== undefined || deps.parkedProjectOf(id) !== undefined || deps.savedNewChat(id));
    }).then((pruned) => {
      if (pruned) deps.stateChanged();
    }).catch(deps.report('Pruning the starred chats'));
  }

  /** The authority's core says a project's chats changed, or all of them when projectKey is undefined. */
  catalogChanged(authority: string, projectKey: string | undefined): void {
    for (const key of [...this.pruning]) {
      if (projectKey === undefined ? authorityKeyOfProject(key) === authority : key === projectKey) this.pruning.delete(key);
    }
  }

  // The store decides on the lists its earlier queued writes leave, as a star or a move still being written is not shown yet; with
  // none being written, a chat the shown lists do not star has nothing to move.
  private async move(from: string, to: () => string): Promise<void> {
    if (this.starWrites === 0 && this.starOf(from) === undefined) return;
    if (await this.whileStarring(() => this.deps.lists.moveStar(from, to))) this.deps.stateChanged();
  }

  // A write that may star a chat id the shown lists lack.
  private async whileStarring<T>(write: () => Promise<T>): Promise<T> {
    this.starWrites += 1;
    try {
      return await write();
    } finally {
      this.starWrites -= 1;
    }
  }

  // A new chat main lists: a loaded one, which setStarred found still on no conversation, in its own project, else a parked one,
  // in its saved project.
  private projectOfNew(chatId: string): string | undefined {
    const { deps } = this;
    const loaded = deps.loadedChat(chatId);
    return loaded ? deps.projectOf(loaded) : deps.parkedProjectOf(chatId);
  }

  // A loaded chat's own project, else the project its core lists it in.
  private async projectOfStored(chatId: string, authority: string): Promise<string | undefined> {
    const { deps } = this;
    const loaded = deps.loadedChat(chatId);
    const own = loaded ? deps.projectOf(loaded) : undefined;
    if (own !== undefined) return own;
    if (!deps.connected(authority)) return undefined;
    return deps.storedProjectKey(authority, chatId);
  }
}

import { authorityKeyOfProject } from '../../shared/project-location';
import type { PanelStar } from '../preload/panel-channels';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import type { ChatListsStore, StarredChat } from './chat-lists-store';

export interface StarServiceDeps<Panel extends object> {
  readonly lists: Pick<ChatListsStore, 'ready' | 'starred' | 'star' | 'unstar' | 'moveStarred' | 'pruneStarred' | 'setStarTitles'>;
  readonly chatAuthority: (chatId: string) => string;
  // true, after telling the user, while the authority's chats are mirrored transcripts
  readonly refusesMirrored: (authority: string) => boolean;
  readonly loadedChat: (chatId: string) => Panel | undefined;
  readonly projectOf: (panel: Panel) => string | undefined;
  // the authority has a core to ask
  readonly connected: (authority: string) => boolean;
  // the project whose list holds the stored chat, asked of the authority's core
  readonly storedProjectKey: (authority: string, chatId: string) => Promise<string | undefined>;
  // the chat's title as main last read it, '' for an untitled chat
  readonly titleOf: (projectKey: string, chatId: string) => string | undefined;
  // each tells the user why the chat cannot be starred
  readonly unwrittenChat: () => void;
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
  readonly sessionIdOf: (panel: Panel) => string | undefined;
  readonly sendStar: (panel: Panel, star: PanelStar | null) => void;
}

/**
 * The starred chats' main side: one list across every project and host. Stars a stored chat in the project main resolves,
 * unstars and moves by chat id, prunes the ones a project's complete list lacks, and tells each chat page its star.
 * ChatListsStore holds the list.
 */
export class StarService<Panel extends object> {
  private readonly deps: StarServiceDeps<Panel>;
  private readonly sent = new WeakMap<Panel, string>();
  // projects whose complete list is being read or failed, asked again only once their catalog changed
  private readonly pruning = new Set<string>();
  // by chat id, a title asked to be saved whose save is pending or failed
  private readonly titlesAsked = new Map<string, string>();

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
   * this computer's; the state is published whatever the write did.
   */
  async setStarred(chatId: string, starred: boolean): Promise<void> {
    const { deps } = this;
    if (!starred) {
      try {
        await deps.lists.unstar(chatId);
      } finally {
        deps.stateChanged();
      }
      return;
    }
    const authority = deps.chatAuthority(chatId);
    if (deps.refusesMirrored(authority)) return;
    if (chatId.startsWith(NEW_CHAT_ID_PREFIX)) {
      if (deps.loadedChat(chatId)) deps.unwrittenChat();
      else deps.missingChat();
      return;
    }
    const projectKey = await this.projectOfStored(chatId, authority);
    if (projectKey === undefined) {
      if (deps.connected(authority)) deps.missingChat();
      else deps.notConnected(authority);
      return;
    }
    try {
      if (!(await deps.lists.star(projectKey, chatId, deps.titleOf(projectKey, chatId)))) {
        deps.info(deps.t('Damocles keeps at most {0} starred chats. Unstar one to star this chat.', MAX_STARRED_CHATS));
      }
    } finally {
      deps.stateChanged();
    }
  }

  /** Moves a star among all of them; whether it was saved. */
  async moveStarred(chatId: string, toIndex: number): Promise<boolean> {
    const { deps } = this;
    try {
      const saved = await deps.lists.moveStarred(chatId, toIndex);
      if (!saved) deps.log('[chats] ignoring a move of a chat that is not starred, or past the starred chats');
      return saved;
    } finally {
      deps.stateChanged();
    }
  }

  /** A chat page's star: a stored chat of a connected host, in a project main knows; null shows none. */
  panelStar(panel: Panel): PanelStar | null {
    const { deps } = this;
    if (deps.starless(panel)) return null;
    const sessionId = deps.sessionIdOf(panel);
    if (sessionId === undefined || deps.projectOf(panel) === undefined) return null;
    return { starred: this.starOf(sessionId) !== undefined };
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
    const sessionId = this.deps.sessionIdOf(panel);
    if (!star || sessionId === undefined) {
      this.deps.log('[chats] ignoring a star button of a chat that cannot be starred');
      return;
    }
    this.setStarred(sessionId, !star.starred).catch(this.deps.report('Starring a chat'));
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
   * chat stays starred, as the catalog may not list its first write yet. A complete list that failed is not asked for again
   * until the catalog changed.
   */
  prune(projectKey: string, rows: readonly { readonly id: string }[], completeList: () => Promise<readonly { readonly id: string }[]>): void {
    const { deps } = this;
    const listed = new Set(rows.map((row) => row.id));
    if (this.pruning.has(projectKey) || deps.lists.starred().every((star) => star.projectKey !== projectKey || listed.has(star.chatId))) return;
    this.pruning.add(projectKey);
    void completeList().then(async (all) => {
      this.pruning.delete(projectKey);
      const kept = new Set(all.map((row) => row.id));
      return deps.lists.pruneStarred(projectKey, (id) => kept.has(id) || deps.loadedChat(id) !== undefined);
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

import { authorityKeyOfProject } from '../../shared/project-location';
import type { PanelStar } from '../preload/panel-channels';
import { MAX_STARRED_CHATS, NEW_CHAT_ID_PREFIX } from '../preload/shell-channels';
import type { ChatListsStore } from './chat-lists-store';

export interface StarServiceDeps<Panel extends object> {
  readonly lists: Pick<ChatListsStore, 'ready' | 'lists' | 'setStarred' | 'moveStarred' | 'pruneStarred'>;
  readonly chatAuthority: (chatId: string) => string;
  // true, after telling the user, while the authority's chats are mirrored transcripts
  readonly refusesMirrored: (authority: string) => boolean;
  readonly loadedChat: (chatId: string) => Panel | undefined;
  readonly projectOf: (panel: Panel) => string | undefined;
  readonly selectedProjectKey: () => string | undefined;
  // the authority has a core to ask
  readonly connected: (authority: string) => boolean;
  // the project whose list holds the stored chat, asked of the authority's core
  readonly storedProjectKey: (authority: string, chatId: string) => Promise<string | undefined>;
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
 * The starred chats' main side: stars a stored chat in the project main resolves, moves stars among the selected project's,
 * prunes the ones a complete list lacks, and tells each chat page its star. ChatListsStore holds the lists.
 */
export class StarService<Panel extends object> {
  private readonly deps: StarServiceDeps<Panel>;
  private readonly sent = new WeakMap<Panel, string>();
  // projects whose complete list is being read or failed, asked again only once their catalog changed
  private readonly pruning = new Set<string>();

  constructor(deps: StarServiceDeps<Panel>) {
    this.deps = deps;
    // a page created before the read was told no star
    void deps.lists.ready().then(() => this.publish()).catch(deps.report('Sending the chat pages their stars'));
  }

  /** A stored chat's star in its project; the state is published whatever the write did. */
  async setStarred(chatId: string, starred: boolean): Promise<void> {
    const { deps } = this;
    const authority = deps.chatAuthority(chatId);
    if (deps.refusesMirrored(authority)) return;
    if (chatId.startsWith(NEW_CHAT_ID_PREFIX)) {
      if (deps.loadedChat(chatId)) deps.unwrittenChat();
      else deps.missingChat();
      return;
    }
    const projectKey = await this.projectOfStarred(chatId, authority);
    if (projectKey === undefined) {
      if (deps.connected(authority)) deps.missingChat();
      else deps.notConnected(authority);
      return;
    }
    try {
      if (!(await deps.lists.setStarred(projectKey, chatId, starred))) {
        deps.info(deps.t('A project keeps at most {0} starred chats. Unstar one to star this chat.', MAX_STARRED_CHATS));
      }
    } finally {
      deps.stateChanged();
    }
  }

  /** The Starred tabs show the selected project's stars, so a move is among them; whether it was saved. */
  async moveStarred(chatId: string, toIndex: number): Promise<boolean> {
    const { deps } = this;
    const projectKey = deps.selectedProjectKey();
    try {
      if (projectKey === undefined || deps.refusesMirrored(authorityKeyOfProject(projectKey))) return false;
      const saved = await deps.lists.moveStarred(projectKey, chatId, toIndex);
      if (!saved) deps.log('[chats] ignoring a move of a chat the selected project has not starred, or past its starred chats');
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
    const projectKey = deps.projectOf(panel);
    if (sessionId === undefined || projectKey === undefined) return null;
    return { starred: deps.lists.lists(projectKey).starred.includes(sessionId) };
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
   * A shown list lacking a starred chat asks for the complete list, and the stars it lacks go; a loaded chat stays starred, as
   * the catalog may not list its first write yet. A complete list that failed is not asked for again until the catalog changed.
   */
  prune(projectKey: string, rows: readonly { readonly id: string }[], completeList: () => Promise<readonly { readonly id: string }[]>): void {
    const { deps } = this;
    const listed = new Set(rows.map((row) => row.id));
    if (this.pruning.has(projectKey) || deps.lists.lists(projectKey).starred.every((id) => listed.has(id))) return;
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

  // A loaded chat's own project, the selected project for a chat it starred, else the project its core lists it in.
  private async projectOfStarred(chatId: string, authority: string): Promise<string | undefined> {
    const { deps } = this;
    const loaded = deps.loadedChat(chatId);
    const own = loaded ? deps.projectOf(loaded) : undefined;
    if (own !== undefined) return own;
    const selected = deps.selectedProjectKey();
    if (selected !== undefined && authorityKeyOfProject(selected) === authority && deps.lists.lists(selected).starred.includes(chatId)) return selected;
    if (!deps.connected(authority)) return undefined;
    return deps.storedProjectKey(authority, chatId);
  }
}

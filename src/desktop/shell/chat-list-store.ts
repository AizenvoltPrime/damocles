import { ref, shallowRef, type InjectionKey } from 'vue';
import type { DamoclesShellApi, ShellChatList } from '../preload/shell-channels';

/**
 * The selected project's chat list as main answers it, shared by the views that list its chats: the full list, a search's
 * matches, and each project's scroll position in this window's memory.
 */
export function createChatListStore(api: Pick<DamoclesShellApi, 'listChats' | 'searchChats'>) {
  const list = shallowRef<ShellChatList | null>(null);
  const found = shallowRef<ShellChatList | null>(null);
  const loadFailed = ref(false);
  // when the last answer came, for the Today / Yesterday / Earlier labels
  const now = ref(new Date());
  // CSS px by project key
  const scrollTops = new Map<string, number>();

  // Another project's chats never stay on screen under this project's name.
  function dropOtherProject(key: string): void {
    if (list.value?.projectKey === key) return;
    list.value = null;
    found.value = null;
  }

  // A later refresh supersedes an earlier one still in flight, and a later search or refresh an earlier one's matches.
  let refreshSeq = 0;
  let searchSeq = 0;
  /** Asks main for the project's chats, and its matches of a non-blank query, as of the state with `stateRevision`. */
  async function refresh(projectKey: string | undefined, stateRevision: number, query: string): Promise<void> {
    const seq = ++refreshSeq;
    const searched = ++searchSeq;
    if (projectKey === undefined) {
      list.value = null;
      found.value = null;
      loadFailed.value = false;
      return;
    }
    const trimmed = query.trim();
    try {
      const [full, matches] = await Promise.all([
        api.listChats(projectKey, stateRevision),
        trimmed ? api.searchChats(projectKey, trimmed, stateRevision) : Promise.resolve(undefined),
      ]);
      if (seq !== refreshSeq) return;
      // The project left main's list after this state; the state without it, already sent, refreshes the list as its key changes.
      if (full === null || matches === null) {
        dropOtherProject(projectKey);
        return;
      }
      now.value = new Date();
      list.value = full;
      if (searched === searchSeq) found.value = matches ?? null;
      loadFailed.value = false;
    } catch {
      if (seq !== refreshSeq) return;
      dropOtherProject(projectKey);
      loadFailed.value = true;
    }
  }

  /** A query change asks only for its matches, whose groups main counts over the whole list; the list stays as last answered. */
  async function search(projectKey: string | undefined, stateRevision: number, query: string): Promise<void> {
    if (projectKey === undefined || list.value?.projectKey !== projectKey) return refresh(projectKey, stateRevision, query);
    const searched = ++searchSeq;
    const trimmed = query.trim();
    if (!trimmed) {
      found.value = null;
      return;
    }
    try {
      const matches = await api.searchChats(projectKey, trimmed, stateRevision);
      if (searched !== searchSeq) return;
      if (matches === null) {
        dropOtherProject(projectKey);
        return;
      }
      now.value = new Date();
      found.value = matches;
      loadFailed.value = false;
    } catch {
      if (searched !== searchSeq) return;
      loadFailed.value = true;
    }
  }

  /** Nothing refreshes the list any more: it and every answer still in flight go, and the next refresh reads it again. */
  function release(): void {
    refreshSeq++;
    searchSeq++;
    list.value = null;
    found.value = null;
    loadFailed.value = false;
  }

  return { list, found, loadFailed, now, scrollTops, refresh, search, release };
}

export type ChatListStore = ReturnType<typeof createChatListStore>;

// The window's one store, which App.vue provides to the Chats list and the Starred tabs.
export const CHAT_LIST_STORE: InjectionKey<ChatListStore> = Symbol('chatListStore');

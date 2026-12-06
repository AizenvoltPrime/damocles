import { ref, computed, watch, onMounted, onUnmounted, nextTick, type Ref } from 'vue';
import { Fzf, byLengthAsc, type FzfResultItem } from 'fzf';
import { usePlatformBridge } from './usePlatformBridge';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { AVAILABLE_AGENTS, type WorkspaceFileInfo, type CustomAgentInfo, type AtMentionItem } from '@shared/types/commands';
import { MAX_ARTIFACT_MENTIONS } from '@shared/types/artifacts';
import { useArtifactsStore } from '@/stores/useArtifactsStore';

const MAX_VISIBLE_ITEMS = 10;

export type MentionGroup = 'artifacts' | 'files' | 'agents';

// A bare @ shows the groups in this order; it also breaks a tie between equally scored groups.
const GROUP_ORDER: readonly MentionGroup[] = ['artifacts', 'files', 'agents'];

export function mentionGroupOf(item: AtMentionItem): MentionGroup {
  if (item.type === 'artifact') return 'artifacts';
  return item.type === 'file' ? 'files' : 'agents';
}

/** An item's identity across lists, which the highlight follows. */
export function mentionItemKey(item: AtMentionItem): string {
  switch (item.type) {
    case 'file':
      return `file:${item.data.relativePath}`;
    case 'builtin-agent':
      return `builtin-agent:${item.data.id}`;
    case 'custom-agent':
      return `custom-agent:${item.data.name}`;
    case 'artifact':
      return `artifact:${item.data.artifactId}`;
  }
}

// Not widened to `AtMentionItem[]`: the dedupe below keys builtins on `data.id` and custom agents on
// `data.name`, which only typecheck while each list keeps its own variant of the union.
const builtinAgentItems = AVAILABLE_AGENTS
  .map(a => ({ type: 'builtin-agent' as const, data: a }));

/** The composer text of a file mention, for an autocomplete pick and a mention core resolved (a drop, Mention in chat) alike. */
export function fileMentionText(relativePath: string): string {
  return `@${relativePath} `;
}

function getItemSearchString(item: AtMentionItem): string {
  switch (item.type) {
    case 'file':
      return `${item.data.relativePath} ${item.data.relativePath.split('/').pop() || ''}`;
    case 'builtin-agent':
      return `agent-${item.data.id} ${item.data.name} ${item.data.description}`;
    case 'custom-agent':
      return `agent-${item.data.name} ${item.data.description}`;
    case 'artifact':
      return item.data.title;
  }
}

// fzf's score depends only on the query and the item's text, so scores of separate searches compare.
function fuzzy(items: AtMentionItem[], query: string, limit: number): FzfResultItem<AtMentionItem>[] {
  return new Fzf(items, { selector: getItemSearchString, tiebreakers: [byLengthAsc], limit }).find(query);
}

export function useAtMentionAutocomplete(
  inputText: Ref<string>,
  textareaRef: Ref<HTMLTextAreaElement | null>
) {
  const { postMessage, onMessage } = usePlatformBridge();
  const artifactsStore = useArtifactsStore();

  const isOpen = ref(false);
  const query = ref('');
  const atStartIndex = ref(-1);
  const selectedIndex = ref(0);
  const files = ref<WorkspaceFileInfo[]>([]);
  const customAgents = ref<CustomAgentInfo[]>([]);
  const isLoading = ref(false);
  const filesLoaded = ref(false);
  const customAgentsLoaded = ref(false);

  // The project's listing core pushes for this chat; matched here, so a keystroke asks core nothing.
  const artifactItems = computed((): AtMentionItem[] => (artifactsStore.enabled
    ? (artifactsStore.list?.rows ?? []).map((row) => ({ type: 'artifact' as const, data: row }))
    : []));

  const workspaceItems = computed((): AtMentionItem[] => {
    const customAgentItems = customAgents.value.map(a => ({
      type: 'custom-agent' as const,
      data: a,
    }));

    const agentsByName = new Map<string, AtMentionItem>();
    for (const item of builtinAgentItems) {
      agentsByName.set(item.data.id, item);
    }
    for (const item of customAgentItems) {
      agentsByName.set(item.data.name, item);
    }
    const allAgents = Array.from(agentsByName.values());

    const fileItems: AtMentionItem[] = files.value.map(f => ({
      type: 'file' as const,
      data: f,
    }));

    return [...allAgents, ...fileItems];
  });

  // Each group stays contiguous so it can carry a header. A bare @ shows GROUP_ORDER; typed text orders the groups by their
  // best score, so the top row is the best match (docs/usage.md "@ mentions").
  const filteredItems = computed((): AtMentionItem[] => {
    if (!query.value) {
      const shown = [...artifactItems.value.slice(0, MAX_ARTIFACT_MENTIONS), ...workspaceItems.value.slice(0, MAX_VISIBLE_ITEMS)];
      return GROUP_ORDER.flatMap((group) => shown.filter((item) => mentionGroupOf(item) === group));
    }
    const results = [...fuzzy(artifactItems.value, query.value, MAX_ARTIFACT_MENTIONS), ...fuzzy(workspaceItems.value, query.value, MAX_VISIBLE_ITEMS)];
    const ofGroup = (group: MentionGroup) => results.filter((result) => mentionGroupOf(result.item) === group);
    const best = (group: MentionGroup) => Math.max(...ofGroup(group).map((result) => result.score));
    return GROUP_ORDER.filter((group) => ofGroup(group).length > 0)
      .sort((a, b) => best(b) - best(a))
      .flatMap((group) => ofGroup(group).map((result) => result.item));
  });

  // Rows that arrive while the query stands (files, agents, the artifact listing) keep the highlighted item, not its index.
  let rankedFor = query.value;
  watch(filteredItems, (next, prev) => {
    const typed = rankedFor !== query.value;
    rankedFor = query.value;
    const held = prev[selectedIndex.value];
    if (typed || held === undefined) return;
    const at = next.findIndex((item) => mentionItemKey(item) === mentionItemKey(held));
    selectedIndex.value = at >= 0 ? at : Math.min(selectedIndex.value, Math.max(0, next.length - 1));
  });

  function handleMessage(message: ExtensionToWebviewMessage) {
    if (message.type === 'workspaceFiles') {
      files.value = message.files;
      filesLoaded.value = true;
      updateLoadingState();
    } else if (message.type === 'customAgents') {
      customAgents.value = message.agents;
      customAgentsLoaded.value = true;
      updateLoadingState();
    } else if (message.type === 'insertMention') {
      insertResolvedMention(message.display);
    }
  }

  function updateLoadingState() {
    if (filesLoaded.value && customAgentsLoaded.value) {
      isLoading.value = false;
    }
  }

  let cleanup: (() => void) | null = null;

  onMounted(() => {
    cleanup = onMessage(handleMessage);
  });

  onUnmounted(() => {
    cleanup?.();
  });

  function detectAtMention(): { triggered: boolean; query: string; startIndex: number } {
    const textarea = textareaRef.value;
    if (!textarea) return { triggered: false, query: '', startIndex: -1 };

    const cursorPos = textarea.selectionStart;
    const text = inputText.value;

    for (let i = cursorPos - 1; i >= 0; i--) {
      const char = text[i];

      if (char === ' ' || char === '\n' || char === '\t') {
        return { triggered: false, query: '', startIndex: -1 };
      }

      if (char === '@') {
        const isAtStart = i === 0 || /\s/.test(text[i - 1] ?? '');
        if (isAtStart) {
          const mentionQuery = text.slice(i + 1, cursorPos);
          return { triggered: true, query: mentionQuery, startIndex: i };
        }
        return { triggered: false, query: '', startIndex: -1 };
      }
    }

    return { triggered: false, query: '', startIndex: -1 };
  }

  function checkAndUpdateMention() {
    const result = detectAtMention();

    if (result.triggered) {
      query.value = result.query;
      atStartIndex.value = result.startIndex;

      if (!isOpen.value) {
        open();
      }

      if (selectedIndex.value >= filteredItems.value.length) {
        selectedIndex.value = Math.max(0, filteredItems.value.length - 1);
      }
    } else {
      close();
    }
  }

  function open() {
    const needsFilesFetch = !filesLoaded.value;
    const needsAgentsFetch = !customAgentsLoaded.value;

    if ((needsFilesFetch || needsAgentsFetch) && !isLoading.value) {
      isLoading.value = true;
    }

    if (needsFilesFetch) {
      postMessage({ type: 'requestWorkspaceFiles' });
    }
    if (needsAgentsFetch) {
      postMessage({ type: 'requestCustomAgents' });
    }

    isOpen.value = true;
    selectedIndex.value = 0;
  }

  function close() {
    isOpen.value = false;
    query.value = '';
    atStartIndex.value = -1;
    selectedIndex.value = 0;
  }

  function handleKeyDown(event: KeyboardEvent): boolean {
    if (!isOpen.value) return false;

    switch (event.key) {
      case 'ArrowUp':
        if (selectedIndex.value > 0) {
          selectedIndex.value--;
        } else {
          selectedIndex.value = filteredItems.value.length - 1;
        }
        return true;

      case 'ArrowDown':
        if (selectedIndex.value < filteredItems.value.length - 1) {
          selectedIndex.value++;
        } else {
          selectedIndex.value = 0;
        }
        return true;

      case 'Tab':
      case 'Enter': {
        const selected = filteredItems.value[selectedIndex.value];
        if (selected) {
          insertMention(selected);
          return true;
        }
        return false;
      }

      case 'Escape':
        close();
        return true;

      default:
        return false;
    }
  }

  // The one insertion path: replaces [start, end) of the composer text and puts the caret after the mention.
  function insertAt(mention: string, start: number, end: number) {
    const textarea = textareaRef.value;
    if (!textarea) return;

    const before = inputText.value.slice(0, start);
    const after = inputText.value.slice(end);
    inputText.value = before + mention + after;

    nextTick(() => {
      const newPosition = before.length + mention.length;
      textarea.setSelectionRange(newPosition, newPosition);
      textarea.focus();
    });
  }

  // A mention typed or picked mid-word would fuse with the word before it.
  function spacerAt(caret: number): string {
    return caret > 0 && !/\s/.test(inputText.value[caret - 1] ?? '') ? ' ' : '';
  }

  /** A file mention core resolved (insertMention): inserted at the caret exactly as an autocomplete pick of that file. */
  function insertResolvedMention(display: string) {
    const textarea = textareaRef.value;
    if (!textarea) return;
    const caret = textarea.selectionStart;
    insertAt(spacerAt(caret) + fileMentionText(display), caret, textarea.selectionEnd);
  }

  /** The composer's Mention button: an @ at the caret, then the picker opens as for a typed @. */
  function startMention() {
    const textarea = textareaRef.value;
    if (!textarea) return;
    const caret = textarea.selectionStart;
    insertAt(`${spacerAt(caret)}@`, caret, textarea.selectionEnd);
    // after insertAt's own nextTick, which puts the caret after the @
    void nextTick(checkAndUpdateMention);
  }

  function insertMention(item: AtMentionItem) {
    const textarea = textareaRef.value;
    if (!textarea) return;

    let mention: string;
    switch (item.type) {
      case 'file':
        mention = fileMentionText(item.data.relativePath);
        break;
      case 'builtin-agent':
        mention = `@agent-${item.data.id} `;
        break;
      case 'custom-agent':
        mention = `@agent-${item.data.name} `;
        break;
      case 'artifact':
        // An artifact joins the message as an attachment chip core adds, so its @ text leaves the composer.
        insertAt('', atStartIndex.value, textarea.selectionStart);
        close();
        postMessage({ type: 'attachArtifact', artifactId: item.data.artifactId });
        return;
    }

    insertAt(mention, atStartIndex.value, textarea.selectionStart);
    close();
  }

  function selectItem(index: number) {
    const item = filteredItems.value[index];
    if (item) insertMention(item);
  }

  return {
    isOpen,
    query,
    selectedIndex,
    filteredItems,
    isLoading,
    checkAndUpdateMention,
    startMention,
    handleKeyDown,
    selectItem,
    close,
  };
}

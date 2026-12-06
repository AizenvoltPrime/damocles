// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { ref, defineComponent, h, nextTick } from 'vue';
import { mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ExtensionToWebviewMessage } from '@shared/types/messages';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import type { ArtifactListRow } from '@shared/types/artifacts';
import type { AtMentionItem } from '@shared/types/commands';
import { useAtMentionAutocomplete } from '../useAtMentionAutocomplete';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { createArtifactHandlers } from '../message-handler/handlers/artifact-handlers';

const hoisted = vi.hoisted(() => ({
  postMessage: vi.fn(),
  handlers: [] as Array<(message: ExtensionToWebviewMessage) => void>,
}));

vi.mock('../usePlatformBridge', () => ({
  usePlatformBridge: () => ({
    postMessage: hoisted.postMessage,
    onMessage: (handler: (message: ExtensionToWebviewMessage) => void) => {
      hoisted.handlers.push(handler);
      return () => {
        hoisted.handlers = hoisted.handlers.filter(h => h !== handler);
      };
    },
    getState: () => undefined,
    setState: () => {},
  }),
}));

function setup() {
  const inputText = ref('');
  const textarea = document.createElement('textarea');
  let api!: ReturnType<typeof useAtMentionAutocomplete>;
  mount(defineComponent({
    setup() {
      api = useAtMentionAutocomplete(inputText, ref(textarea));
      return () => h('div');
    },
  }));
  const type = (text: string) => {
    inputText.value = text;
    textarea.value = text;
    textarea.setSelectionRange(text.length, text.length);
    api.checkAndUpdateMention();
  };
  const dispatch = (message: ExtensionToWebviewMessage) => hoisted.handlers.forEach(handler => handler(message));
  const files = () => api.filteredItems.value.flatMap(item => (item.type === 'file' ? [item.data.relativePath] : []));
  return { api, type, dispatch, files, inputText };
}

beforeEach(() => {
  setActivePinia(createPinia());
  hoisted.postMessage.mockClear();
  hoisted.handlers = [];
});

describe('useAtMentionAutocomplete', () => {
  it('replaces the files it loaded with a list core pushes, and asks for none itself', async () => {
    const { type, dispatch, files } = setup();
    type('@');
    expect(hoisted.postMessage.mock.calls.map(([message]) => message.type)).toEqual(['requestWorkspaceFiles', 'requestCustomAgents']);
    dispatch({ type: 'customAgents', agents: [] });
    dispatch({ type: 'workspaceFiles', files: [{ relativePath: 'link/out.ts', isDirectory: false }, { relativePath: 'a.ts', isDirectory: false }] });
    type('@ts');
    expect(files()).toContain('link/out.ts');

    dispatch({ type: 'workspaceFiles', files: [{ relativePath: 'a.ts', isDirectory: false }] });
    type('@');
    type('@ts');
    expect(files()).toEqual(['a.ts']);
    expect(hoisted.postMessage).toHaveBeenCalledTimes(2);
  });
});

const artifactRow = (index: number): ArtifactListRow => ({
  artifactId: `chat-1.page-${index}`, title: `Release page ${index}`, chatId: 'chat-1', chatTitle: 'Release planning', createdAt: 0, updatedAt: 0,
});

function enableArtifacts(enabled: boolean, available = true): void {
  const settings = useSettingsStore();
  settings.setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, artifacts: true });
  settings.setToolsSnapshot({ groups: [{ group: 'artifacts', enabled, available }], tools: [] });
}

const pushList = (rows: readonly ArtifactListRow[]) => createArtifactHandlers().artifactList!({ type: 'artifactList', list: { projectName: 'acme-web', rows } }, {} as never);
const sentTypes = () => hoisted.postMessage.mock.calls.map(([message]) => message.type);
const groupsOf = (items: readonly AtMentionItem[]) => [...new Set(items.map((item) => (item.type === 'artifact' ? 'artifacts' : item.type === 'file' ? 'files' : 'agents')))];
const keyOf = (item: AtMentionItem | undefined) => (item?.type === 'file' ? item.data.relativePath : item?.type === 'artifact' ? item.data.title : item?.type);
const press = (api: ReturnType<typeof useAtMentionAutocomplete>, key: string) => api.handleKeyDown(new KeyboardEvent('keydown', { key }));

describe("the @ picker's artifacts", () => {
  it('lists at most 20 of the listing core pushed that match the query, asking core nothing per keystroke', () => {
    enableArtifacts(true);
    const { api, type, dispatch } = setup();
    pushList([...Array.from({ length: 25 }, (_, index) => artifactRow(index)), { ...artifactRow(99), title: 'Notes' }]);
    type('@rel');
    dispatch({ type: 'customAgents', agents: [] });
    dispatch({ type: 'workspaceFiles', files: [{ relativePath: 'release.ts', isDirectory: false }] });
    const kinds = api.filteredItems.value.map((item) => item.type);
    expect(kinds.filter((kind) => kind === 'artifact')).toHaveLength(20);
    expect(kinds.indexOf('file')).toBe(20);

    type('@note');
    expect(api.filteredItems.value.flatMap((item) => (item.type === 'artifact' ? [item.data.title] : []))).toEqual(['Notes']);
    expect(sentTypes()).toEqual(['requestWorkspaceFiles', 'requestCustomAgents']);
  });

  it('attaches a chosen artifact and takes its @ text out of the composer', async () => {
    enableArtifacts(true);
    const { api, type, inputText } = setup();
    pushList([artifactRow(1)]);
    type('see @rel');
    api.selectItem(0);
    expect(hoisted.postMessage).toHaveBeenLastCalledWith({ type: 'attachArtifact', artifactId: 'chat-1.page-1' });
    expect(api.isOpen.value).toBe(false);
    expect(inputText.value).toBe('see ');
  });

  it('lists no artifact while the setting is off or the chat writes none (a design chat)', () => {
    enableArtifacts(false);
    const { api, type } = setup();
    pushList([artifactRow(1)]);
    type('@rel');
    expect(api.filteredItems.value.some((item) => item.type === 'artifact')).toBe(false);
    enableArtifacts(true, false);
    type('@re');
    expect(api.filteredItems.value.some((item) => item.type === 'artifact')).toBe(false);
  });
});

describe("the @ picker's order", () => {
  it('shows Artifacts, Files, Agents for a bare @, and puts the group of the best match first once the user types', () => {
    enableArtifacts(true);
    const { api, type, dispatch, inputText } = setup();
    pushList([artifactRow(1)]);
    type('@');
    dispatch({ type: 'customAgents', agents: [] });
    dispatch({ type: 'workspaceFiles', files: [{ relativePath: 'src/agent-tools/index.ts', isDirectory: false }] });
    expect(groupsOf(api.filteredItems.value)).toEqual(['artifacts', 'files', 'agents']);

    type('@agent-ex');
    const first = api.filteredItems.value[0];
    expect(first?.type === 'builtin-agent' && first.data.id).toBe('Explore');
    expect(groupsOf(api.filteredItems.value)).toEqual(['agents', 'files']);
    press(api, 'Enter');
    expect(inputText.value).toBe('@agent-Explore ');
  });

  it('keeps the highlighted item when rows arrive late above it', async () => {
    enableArtifacts(true);
    const { api, type, dispatch } = setup();
    type('@');
    dispatch({ type: 'customAgents', agents: [] });
    dispatch({ type: 'workspaceFiles', files: [{ relativePath: 'a.ts', isDirectory: false }, { relativePath: 'b.ts', isDirectory: false }] });
    await nextTick();
    api.selectedIndex.value = 0;
    press(api, 'ArrowDown');
    expect(keyOf(api.filteredItems.value[api.selectedIndex.value])).toBe('b.ts');

    pushList([artifactRow(1), artifactRow(2)]);
    await nextTick();
    expect(keyOf(api.filteredItems.value[0])).toBe('Release page 1');
    expect(keyOf(api.filteredItems.value[api.selectedIndex.value])).toBe('b.ts');
  });
});

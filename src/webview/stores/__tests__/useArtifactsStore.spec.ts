// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { VSCODE_HOST_CAPABILITIES } from '@shared/types/messages';
import { useArtifactsStore } from '@/stores/useArtifactsStore';
import { useSessionStore } from '@/stores/useSessionStore';
import { useSettingsStore } from '@/stores/useSettingsStore';

const LIST = { projectName: 'acme-web', rows: [{ artifactId: 'c.a', title: 'A', chatId: 'c', createdAt: 0, updatedAt: 0 }] };

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('useArtifactsStore', () => {
  it('is enabled only while core sends the artifacts group on and available, which a design chat\'s is not', () => {
    const settings = useSettingsStore();
    settings.setHostCapabilities({ ...VSCODE_HOST_CAPABILITIES, artifacts: true });
    settings.setToolsSnapshot({ groups: [{ group: 'artifacts', enabled: true, available: true }], tools: [] });
    expect(useArtifactsStore().enabled).toBe(true);
    settings.setToolsSnapshot({ groups: [{ group: 'artifacts', enabled: true, available: false }], tools: [] });
    expect(useArtifactsStore().enabled).toBe(false);
  });

  it('drops the previous chat\'s list when the chat changes, until core answers for the new one', () => {
    const sessions = useSessionStore();
    sessions.setSelectedSession('chat-1');
    const store = useArtifactsStore();
    store.setList(LIST);
    sessions.setSelectedSession('chat-1');
    expect(store.list).toBe(LIST);
    sessions.setSelectedSession('chat-2');
    expect(store.list).toBeNull();
    store.setList(LIST);
    expect(store.list).toBe(LIST);
    sessions.setSelectedSession(null);
    expect(store.list).toBeNull();
  });

  // a reset there unmounts the header's panel the user opened before the session started
  it('keeps the list a new chat asked for when that chat\'s own session starts', () => {
    const sessions = useSessionStore();
    const store = useArtifactsStore();
    store.setList(LIST);
    sessions.setSelectedSession('chat-1');
    expect(store.list).toBe(LIST);
  });
});

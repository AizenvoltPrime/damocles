// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import type { ArtifactAccessNote as Note } from '@shared/types/artifacts';
import { i18n } from '@/i18n';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { createArtifactHandlers } from '@/composables/message-handler/handlers/artifact-handlers';
import { useVirtualizedMessages } from '@/composables/useVirtualizedMessages';
import ArtifactAccessNote from '../ArtifactAccessNote.vue';

const note = (over: Partial<Note> = {}): Note => ({ artifactId: 'chat-1.release-dashboard', title: 'Release dashboard', access: { kind: 'model' }, allowed: true, ...over });

const mounted: VueWrapper[] = [];
function show(value: Note, arriving = false): VueWrapper {
  const wrapper = mount(ArtifactAccessNote, { props: { note: value, arriving }, global: { plugins: [i18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

describe('the access note', () => {
  it('says the model calls were allowed from the artifact tab, sliding in only as it arrives', () => {
    const live = show(note(), true).get('[data-testid="artifact-access-note"]');
    expect(live.text()).toBe('Allowed model calls for Release dashboard · from the artifact tab');
    expect(live.classes()).toContain('d-row-arrive');
    expect(show(note()).get('[data-testid="artifact-access-note"]').classes()).not.toContain('d-row-arrive');
  });

  it('says a denial in the same line', () => {
    expect(show(note({ allowed: false })).text()).toBe('Denied model calls for Release dashboard · from the artifact tab');
  });

  it('shows the title as text, its hidden characters escaped', () => {
    const wrapper = show(note({ title: '<b>x</b>\u202Eevil' }));
    expect(wrapper.find('b').exists()).toBe(false);
    expect(wrapper.text()).toBe('Allowed model calls for <b>x</b>\\u{202E}evil · from the artifact tab');
  });

  it('names a forge tool, and an MCP tool with its server, allowed or denied', () => {
    const forge = { kind: 'tool', name: 'ForgeIssues' } as const;
    const mcp = { kind: 'tool', name: 'linear_search_issues', server: 'Linear' } as const;
    expect(show(note({ access: forge })).text()).toBe('Allowed ForgeIssues for Release dashboard · from the artifact tab');
    expect(show(note({ access: forge, allowed: false })).text()).toBe('Denied ForgeIssues for Release dashboard · from the artifact tab');
    expect(show(note({ access: mcp })).text()).toBe('Allowed the MCP tool linear_search_issues (Linear) for Release dashboard · from the artifact tab');
    expect(show(note({ access: mcp, allowed: false })).text()).toBe('Denied the MCP tool linear_search_issues (Linear) for Release dashboard · from the artifact tab');
  });

  it('shows tool and server names as text, their hidden characters escaped', () => {
    const wrapper = show(note({ access: { kind: 'tool', name: '<i>t</i>', server: '<b>s</b>\u202E' } }));
    expect(wrapper.find('i').exists()).toBe(false);
    expect(wrapper.find('b').exists()).toBe(false);
    expect(wrapper.text()).toBe('Allowed the MCP tool <i>t</i> (<b>s</b>\\u{202E}) for Release dashboard · from the artifact tab');
  });

  it('reads in Greek', () => {
    i18n.global.locale.value = 'el';
    expect(show(note()).text()).toBe('Επιτράπηκαν οι κλήσεις μοντέλου για το Release dashboard · από την καρτέλα του τεχνουργήματος');
    expect(show(note({ access: { kind: 'tool', name: 'ForgeIssues' } })).text()).toBe('Επιτράπηκε το ForgeIssues για το Release dashboard · από την καρτέλα του τεχνουργήματος');
    expect(show(note({ access: { kind: 'tool', name: 'search', server: 'docs' }, allowed: false })).text())
      .toBe('Απορρίφθηκε το εργαλείο MCP search (docs) για το Release dashboard · από την καρτέλα του τεχνουργήματος');
  });

  it('adds one transcript row per access entry, a replay after the live post adding none', () => {
    const handlers = createArtifactHandlers();
    const streamingStore = useStreamingStore();
    const ctx = { stores: { streamingStore } } as never;
    const value = note();
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e1', note: value }, ctx);
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e1', note: value, replayed: true }, ctx);

    const none = ref(undefined);
    const rows = useVirtualizedMessages({
      messages: ref(streamingStore.messages), compactMarkers: none, cacheMissNotices: none, compactionAbortedNotices: none, thinkingDroppedNotices: none, streamingMessageId: ref(null),
    }).items.value;
    expect(rows.map((row) => row.type)).toEqual(['artifact-access']);
    expect(rows[0]!.message).toMatchObject({ role: 'assistant', content: '', sdkMessageId: 'e1', artifactAccess: value });
    expect(rows[0]!.message.isReplay).toBeUndefined();
  });

  it('marks a replayed entry as a replay, so it never slides in', () => {
    const handlers = createArtifactHandlers();
    const streamingStore = useStreamingStore();
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e2', note: note(), replayed: true }, { stores: { streamingStore } } as never);
    streamingStore.flushReplayQueue();
    expect(streamingStore.messages[0]!.isReplay).toBe(true);
  });

  it('queues replayed rows with the replay batch, one per entry, and a live post of a queued entry adds none', () => {
    const handlers = createArtifactHandlers();
    const streamingStore = useStreamingStore();
    const ctx = { stores: { streamingStore } } as never;
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e1', note: note(), replayed: true }, ctx);
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e2', note: note(), replayed: true }, ctx);
    expect(streamingStore.messages).toEqual([]);
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e1', note: note(), replayed: true }, ctx);
    handlers.artifactAccess!({ type: 'artifactAccess', entryId: 'e1', note: note() }, ctx);
    streamingStore.flushReplayQueue();
    expect(streamingStore.messages.map((message) => [message.sdkMessageId, message.isReplay])).toEqual([['e1', true], ['e2', true]]);
  });
});

// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { ref } from 'vue';
import type { ArtifactCheckNote, ArtifactCheckPage, ArtifactViolation } from '@shared/artifact-check';
import { i18n } from '@/i18n';
import { useStreamingStore } from '@/stores/useStreamingStore';
import { createArtifactHandlers } from '@/composables/message-handler/handlers/artifact-handlers';
import { useVirtualizedMessages } from '@/composables/useVirtualizedMessages';
import ArtifactCheckNotice from '../ArtifactCheckNotice.vue';

const ERROR = "TypeError: Cannot read properties of undefined (reading 'labels')";
const VIOLATION: ArtifactViolation = { id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#save', '.toolbar > button'] };

function page(over: Partial<ArtifactCheckPage> = {}): ArtifactCheckPage {
  return { artifactId: 'chat-1.release-dashboard', title: 'Release dashboard', errors: [], violations: [], ...over };
}
const note = (pages: ArtifactCheckPage[], over: Partial<ArtifactCheckNote> = {}): ArtifactCheckNote => ({ round: 1, rounds: 2, pages, ...over });

const mounted: VueWrapper[] = [];
function show(value: ArtifactCheckNote, arriving = false): VueWrapper {
  const wrapper = mount(ArtifactCheckNotice, { props: { note: value, arriving }, global: { plugins: [i18n] }, attachTo: document.body });
  mounted.push(wrapper);
  return wrapper;
}
const summary = (wrapper: VueWrapper): string => wrapper.get('[data-testid="artifact-check-summary"]').text();

beforeEach(() => {
  setActivePinia(createPinia());
  i18n.global.locale.value = 'en';
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
});

describe('a failed check', () => {
  it('counts the console errors sent back, with the round, as a status', () => {
    const wrapper = show(note([page({ errors: [ERROR, 'Uncaught Error: no data'] })]));
    const failed = wrapper.get('[data-testid="artifact-check-failed"]');
    expect(failed.attributes('role')).toBe('status');
    expect(summary(wrapper)).toBe('2 console errors sent back to the agent (check 1 of 2)');
    expect(wrapper.find('[data-testid="artifact-check-clean"]').exists()).toBe(false);
  });

  it('says one error in the singular', () => {
    const wrapper = show(note([page({ errors: [ERROR] })], { round: 2 }));
    expect(summary(wrapper)).toBe('1 console error sent back to the agent (check 2 of 2)');
  });

  it('counts accessibility problems beside the errors, and alone', () => {
    expect(summary(show(note([page({ errors: [ERROR, ERROR], violations: [VIOLATION, VIOLATION, VIOLATION] })]))))
      .toBe('2 console errors and 3 accessibility problems sent back to the agent (check 1 of 2)');
    const problemsOnly = show(note([page({ violations: [VIOLATION] })]));
    expect(summary(problemsOnly)).toBe('1 accessibility problem sent back to the agent (check 1 of 2)');
    expect(problemsOnly.get('[data-testid="artifact-check-first"]').text()).toBe('First problem');
  });

  it('shows the first error in mono behind the First error toggle, and the rest behind Show more', async () => {
    const wrapper = show(note([page({ errors: [ERROR, 'Uncaught Error: no data'], violations: [VIOLATION] })]));
    const toggle = wrapper.get('[data-testid="artifact-check-first"]');
    const lines = wrapper.get('[data-testid="artifact-check-lines"]');
    expect(toggle.text()).toBe('First error');
    expect(toggle.attributes('aria-expanded')).toBe('false');
    expect(toggle.attributes('aria-controls')).toBe(lines.attributes('id'));
    expect(lines.isVisible()).toBe(false);

    await toggle.trigger('click');
    expect(toggle.attributes('aria-expanded')).toBe('true');
    expect(lines.isVisible()).toBe(true);
    expect(lines.get('pre').text()).toBe(ERROR);
    expect(lines.get('pre').classes()).toContain('font-mono');

    const more = wrapper.get('[data-testid="artifact-check-more"]');
    const rest = wrapper.get('[data-testid="artifact-check-rest"]');
    expect(more.text()).toBe('Show 2 more');
    expect(more.attributes('aria-controls')).toBe(rest.attributes('id'));
    expect(rest.isVisible()).toBe(false);
    await more.trigger('click');
    expect(rest.isVisible()).toBe(true);
    expect(more.text()).toBe('Show less');
    expect(rest.text()).toContain('Uncaught Error: no data');
    expect(rest.text()).toContain('button-name · Buttons must have discernible text');
    expect(rest.text()).toContain('#save, .toolbar > button');

    await toggle.trigger('click');
    expect(lines.isVisible()).toBe(false);
  });

  it('offers no Show more for a single error', async () => {
    const wrapper = show(note([page({ errors: [ERROR] })]));
    await wrapper.get('[data-testid="artifact-check-first"]').trigger('click');
    expect(wrapper.find('[data-testid="artifact-check-more"]').exists()).toBe(false);
  });

  it('names the page before each line when several pages failed', async () => {
    const wrapper = show(note([page({ errors: [ERROR] }), page({ artifactId: 'chat-1.notes', title: 'Release notes', errors: ['ReferenceError: x is not defined'] })]));
    await wrapper.get('[data-testid="artifact-check-first"]').trigger('click');
    await wrapper.get('[data-testid="artifact-check-more"]').trigger('click');
    expect(wrapper.get('[data-testid="artifact-check-lines"] pre').text()).toBe(`Release dashboard${ERROR}`);
    expect(wrapper.get('[data-testid="artifact-check-rest"]').text()).toBe('Release notes · ReferenceError: x is not defined');
  });

  it('shows page text as text, never as markup, its hidden characters escaped', async () => {
    const wrapper = show(note([page({ title: '<i>T</i>', errors: ['<img src=x onerror=alert(1)>\u202Eevil'] })]));
    await wrapper.get('[data-testid="artifact-check-first"]').trigger('click');
    expect(wrapper.find('img').exists()).toBe(false);
    expect(wrapper.get('[data-testid="artifact-check-lines"] pre').text()).toBe('<img src=x onerror=alert(1)>\\u{202E}evil');
  });

  it('gives a clean page of a failed check its clean line', () => {
    const wrapper = show(note([page({ errors: [ERROR] }), page({ artifactId: 'chat-1.notes', title: 'Release notes' })]));
    expect(wrapper.get('[data-testid="artifact-check-clean"]').text()).toBe('Release notes loaded with no console errors');
  });
});

describe('a clean check', () => {
  it('says each page loaded with no console errors, its check icon scaling in only as it arrives', () => {
    const wrapper = show(note([page()]), true);
    const clean = wrapper.get('[data-testid="artifact-check-clean"]');
    expect(clean.attributes('role')).toBe('status');
    expect(clean.text()).toBe('Release dashboard loaded with no console errors');
    expect(clean.classes()).toContain('d-row-arrive');
    expect(clean.get('svg').classes()).toContain('d-scale-in');
    const replayed = show(note([page()])).get('[data-testid="artifact-check-clean"]');
    expect(replayed.classes()).not.toContain('d-row-arrive');
    expect(replayed.get('svg').classes()).not.toContain('d-scale-in');
    expect(wrapper.find('[data-testid="artifact-check-failed"]').exists()).toBe(false);
  });

  it('says a page that timed out did not finish loading and went back to the agent, never that it was clean', () => {
    const wrapper = show(note([page({ timedOut: true })]));
    expect(wrapper.get('[data-testid="artifact-check-timed-out"]').text()).toBe('Release dashboard did not finish loading in time, sent back to the agent (check 1 of 2)');
    expect(wrapper.find('[data-testid="artifact-check-clean"]').exists()).toBe(false);
  });
});

describe('a skipped check', () => {
  it('says the pages were not checked because no app is attached', () => {
    const wrapper = show(note([page()], { skipped: 'noClient' }));
    expect(wrapper.get('[data-testid="artifact-check-skipped"]').text()).toBe('The pages were not checked for console errors: no Damocles app is attached to load them');
    expect(wrapper.find('[data-testid="artifact-check-clean"]').exists()).toBe(false);
  });
});

describe('the notice in Greek', () => {
  it('counts errors and problems', () => {
    i18n.global.locale.value = 'el';
    const wrapper = show(note([page({ errors: [ERROR, ERROR], violations: [VIOLATION] })]));
    expect(summary(wrapper)).toBe('Επιστράφηκαν στον agent: 2 σφάλματα κονσόλας και 1 πρόβλημα προσβασιμότητας (έλεγχος 1 από 2)');
    expect(wrapper.get('[data-testid="artifact-check-first"]').text()).toBe('Πρώτο σφάλμα');
  });
});

describe('the notice row', () => {
  it('adds one transcript row per check entry, a replay after the live post adding none', () => {
    const handlers = createArtifactHandlers();
    const streamingStore = useStreamingStore();
    const ctx = { stores: { streamingStore } } as never;
    const value = note([page()]);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e1', note: value }, ctx);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e1', note: value, replayed: true }, ctx);

    const none = ref(undefined);
    const rows = useVirtualizedMessages({
      messages: ref(streamingStore.messages), compactMarkers: none, cacheMissNotices: none, compactionAbortedNotices: none, thinkingDroppedNotices: none, streamingMessageId: ref(null),
    }).items.value;
    expect(rows.map((row) => row.type)).toEqual(['artifact-check']);
    expect(rows[0]!.message).toMatchObject({ role: 'assistant', content: '', sdkMessageId: 'e1', artifactCheck: value });
    expect(rows[0]!.message.isReplay).toBeUndefined();
  });

  it('queues replayed rows with the replay batch, one per entry, and a live post of a queued entry adds none', () => {
    const handlers = createArtifactHandlers();
    const streamingStore = useStreamingStore();
    const ctx = { stores: { streamingStore } } as never;
    const value = note([page()]);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e1', note: value, replayed: true }, ctx);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e2', note: value, replayed: true }, ctx);
    expect(streamingStore.messages).toEqual([]);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e1', note: value, replayed: true }, ctx);
    handlers.artifactCheck!({ type: 'artifactCheck', entryId: 'e1', note: value }, ctx);
    streamingStore.flushReplayQueue();
    expect(streamingStore.messages.map((message) => [message.sdkMessageId, message.isReplay])).toEqual([['e1', true], ['e2', true]]);
  });
});

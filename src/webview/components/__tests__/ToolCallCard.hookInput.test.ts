// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { HOOK_INPUT_DETAIL_KEY, type ToolCall } from '@shared/types/session';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import ToolCallCard from '../ToolCallCard.vue';
import DiffView from '../DiffView.vue';
import { convertHistoryTools } from '@/composables/message-handler/utils';
import { i18n } from '@/i18n';

const posted: WebviewToExtensionMessage[] = [];
vi.mock('@/composables/usePlatformBridge', () => ({
  usePlatformBridge: () => ({ postMessage: (message: WebviewToExtensionMessage) => posted.push(message), onMessage: () => () => {}, getState: () => undefined, setState: () => {} }),
}));

/** A call a PreToolUse hook rewrote shows the input that ran, says a hook changed it, and offers the model's own input. */

const NOTE = "A PreToolUse hook changed this call's input. The card shows the input that ran.";

function card(toolCall: ToolCall, source: 'session' | 'subagent' | 'team' = 'session'): VueWrapper {
  return mount(ToolCallCard, {
    props: { toolCall, source },
    global: { plugins: [i18n], stubs: { LiveOutputPane: true, DiffView: true, MarkdownRenderer: true } },
  });
}

const read = (metadata?: Record<string, unknown>): ToolCall => ({
  id: 't-1',
  name: 'Read',
  input: { file_path: '/repo/rewrite-ok.txt' },
  status: 'completed',
  result: 'export type X = 1;',
  ...(metadata ? { metadata } : {}),
});

beforeEach(() => {
  setActivePinia(createPinia());
  posted.length = 0;
});

describe("a call a hook's rewrite ran", () => {
  it.each(['session', 'subagent', 'team'] as const)('shows the input that ran and the note in a %s card, the model\'s input only on expand', async (source) => {
    const wrapper = card(read({ [HOOK_INPUT_DETAIL_KEY]: { file_path: '/repo/src/types.ts' } }), source);

    expect(wrapper.get('[data-testid="tool-card"]').text()).toContain('types.ts');
    expect(wrapper.get('[data-testid="tool-card"]').text()).not.toContain('rewrite-ok.txt');
    expect(wrapper.get('[data-testid="tool-card-hook-input"]').text()).toContain(NOTE);

    await wrapper.get('[data-testid="tool-card-model-input-toggle"]').trigger('click');
    expect(wrapper.get('[data-testid="tool-card-model-input"]').text()).toContain('/repo/rewrite-ok.txt');
  });

  it('shows the same after a reload, from the metadata the result persisted', () => {
    const [restored] = convertHistoryTools([{ id: 't-1', name: 'Read', input: { file_path: '/repo/rewrite-ok.txt' }, result: 'x', metadata: { [HOOK_INPUT_DETAIL_KEY]: { file_path: '/repo/src/types.ts' } } }])!;
    const wrapper = card(restored!);

    expect(wrapper.get('[data-testid="tool-card"]').text()).toContain('types.ts');
    expect(wrapper.find('[data-testid="tool-card-hook-input"]').exists()).toBe(true);
  });

  it("opens, diffs and names the file an Edit ran on, never the model's", async () => {
    const wrapper = card({
      id: 't-2',
      name: 'Edit',
      input: { file_path: '/repo/model.ts', old_string: 'model-old', new_string: 'model-new' },
      status: 'completed',
      metadata: { [HOOK_INPUT_DETAIL_KEY]: { file_path: '/repo/ran.ts', old_string: 'ran-old', new_string: 'ran-new' } },
    });

    const diff = wrapper.getComponent(DiffView);
    expect(diff.props('fileName')).toBe('/repo/ran.ts');
    expect(JSON.stringify(diff.props('diff'))).toContain('ran-new');
    expect(JSON.stringify(diff.props('diff'))).not.toContain('model-new');
    await wrapper.get('button[title="/repo/ran.ts"]').trigger('click');
    expect(posted).toContainEqual({ type: 'openFile', filePath: '/repo/ran.ts', line: 1 });
  });

  it('shows no note on a call no hook rewrote', () => {
    expect(card(read({ lines: 3 })).find('[data-testid="tool-card-hook-input"]').exists()).toBe(false);
  });
});

describe('the note says only what the status its badge shows makes true', () => {
  it.each([
    ['awaiting_approval', "A PreToolUse hook changed this call's input. The card shows the input it runs with."],
    ['blocked', "A PreToolUse hook changed this call's input. The card shows the changed input, which did not run."],
    ['denied', "A PreToolUse hook changed this call's input. The card shows the changed input, which did not run."],
    ['completed', NOTE],
  ] as const)('a %s card', (status, text) => {
    const wrapper = card({ ...read({ [HOOK_INPUT_DETAIL_KEY]: { file_path: '/repo/src/types.ts' } }), status });

    expect(wrapper.get('[data-testid="tool-card-hook-input"] p').text()).toBe(text);
  });
});

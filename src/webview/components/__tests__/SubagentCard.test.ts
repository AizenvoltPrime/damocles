// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import type { SubagentState } from '@shared/types/subagents';
import { HOOK_INPUT_DETAIL_KEY, type ToolCall } from '@shared/types/session';
import SubagentCard from '../SubagentCard.vue';
import ToolCallRouter from '../ToolCallRouter.vue';
import { Badge } from '@/components/ui/badge';
import { useSubagentStore } from '@/stores/useSubagentStore';
import { i18n } from '@/i18n';

/**
 * `agentType` is `input.subagent_type` off the Agent tool, so the model picks it. The card indexes an
 * icon table with it and the badge indexes a translation-key table with it, and both tables are plain
 * objects whose inherited members are truthy.
 */

const PROTOTYPE_KEYS = ['toString', 'constructor', 'valueOf', '__proto__'];

function subagent(agentType: string): SubagentState {
  return {
    id: 'sub-1',
    agentType,
    description: 'do the thing',
    prompt: 'go',
    status: 'running',
    startTime: 0,
    messages: [],
    toolCalls: [],
    messagesSealed: false,
  };
}

function card(agentType: string): VueWrapper {
  return mount(SubagentCard, {
    props: { subagent: subagent(agentType) },
    global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
  });
}

function iconPaths(wrapper: VueWrapper): string[] {
  return wrapper.findAll('svg path').map((p) => p.attributes('d') ?? '');
}

beforeEach(() => setActivePinia(createPinia()));

describe('a subagent typed after an Object.prototype member', () => {
  it.each(PROTOTYPE_KEYS)('renders the card for %s instead of throwing', (agentType) => {
    expect(() => card(agentType)).not.toThrow();
  });

  it.each(PROTOTYPE_KEYS)('gives %s the same fallback icon an unknown agent type gets', (agentType) => {
    expect(iconPaths(card(agentType))).toEqual(iconPaths(card('something-invented')));
  });

  it.each(PROTOTYPE_KEYS)('shows %s as its own raw badge text rather than a translation key', (agentType) => {
    const text = card(agentType).text();

    expect(text).toContain(agentType);
    expect(text).not.toContain('subagentTypes.');
  });

  it('keeps a real agent type working, so the gate rejects only inherited members', () => {
    const wrapper = card('code-reviewer');

    expect(wrapper.text()).toContain('Code Reviewer');
    expect(iconPaths(wrapper)).not.toEqual(iconPaths(card('something-invented')));
  });
});

describe("an Agent call a hook's rewrite changed", () => {
  const LEAD = "A PreToolUse hook changed this call's input. ";

  function routed(status: SubagentState['status'], metadata?: Record<string, unknown>): VueWrapper {
    const toolCall: ToolCall = { id: 'sub-1', name: 'Agent', input: { description: 'model task', prompt: 'model prompt' }, status: 'running', ...(metadata ? { metadata } : {}) };
    return mount(ToolCallRouter, {
      props: { toolCall, toolUseId: 'sub-1', toolName: 'Agent', message: { id: 'a1', role: 'assistant', content: '', timestamp: 1 }, subagents: { 'sub-1': { ...subagent('Explore'), status } } },
      global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
    });
  }

  it.each([
    ['running', 'The card shows the input it runs with.'],
    ['completed', 'The card shows the input that ran.'],
    ['failed', 'The card shows the changed input.'],
  ] as const)("says so on a %s card, by the card's own status, with the model's input on expand", async (status, text) => {
    const wrapper = routed(status, { [HOOK_INPUT_DETAIL_KEY]: { description: 'hook task', prompt: 'hook prompt' } });
    const note = wrapper.get('[data-testid="subagent-card"] [data-testid="tool-card-hook-input"]');

    expect(note.get('p').text()).toBe(LEAD + text);
    await note.get('[data-testid="tool-card-model-input-toggle"]').trigger('click');
    expect(wrapper.get('[data-testid="tool-card-model-input"]').text()).toContain('model prompt');
  });

  it('shows no note on a call no hook rewrote', () => {
    expect(routed('running').find('[data-testid="tool-card-hook-input"]').exists()).toBe(false);
  });
});

describe('a resume card', () => {
  const AGENT = '0a1b2c3d-4e5f-4a0';

  function resumeCard(over: Partial<SubagentState>): VueWrapper {
    const { agentType: _unset, ...rest } = subagent('Explore');
    return mount(SubagentCard, {
      props: { subagent: { ...rest, ...over } },
      global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
    });
  }

  it('shows the Resumed badge once the agent has named itself', () => {
    const text = resumeCard({ agentType: 'Explore', resume: { agentId: AGENT, loaded: true } }).text();

    expect(text).toContain('Resumed');
    expect(text).toContain('do the thing');
  });

  it('shows neither the Resumed badge nor a type badge while it only knows the agent id', () => {
    const wrapper = resumeCard({ resume: { agentId: AGENT, loaded: false } });

    expect(wrapper.text()).toContain('Resuming 0a1b2c3d');
    expect(wrapper.findAllComponents(Badge)).toHaveLength(0);
  });
});

describe('a subagent card’s usage', () => {
  const USAGE = { totalInputTokens: 12, totalOutputTokens: 340, cacheReadTokens: 4800, cacheCreationTokens: 1200, costUsd: 0.37 };

  function mountFromStore(id: string): VueWrapper {
    return mount(SubagentCard, {
      props: { subagent: useSubagentStore().subagents[id]! },
      global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
    });
  }

  it('follows each live usage update, after the tools, duration and model', async () => {
    const store = useSubagentStore();
    store.registerAgentTool('sub-1', { subagent_type: 'Explore', description: 'find' });
    store.updateSubagentModel('sub-1', 'haiku');
    const wrapper = mountFromStore('sub-1');
    expect(wrapper.text()).not.toContain('tokens');

    store.updateSubagentUsage('sub-1', USAGE, false);
    await wrapper.setProps({ subagent: store.subagents['sub-1']! });

    const text = wrapper.text();
    expect(text).toContain('6.4K tokens');
    expect(text).toContain('79% cache');
    expect(text).toContain('~$0.37 est.');
    expect(text.indexOf('haiku')).toBeLessThan(text.indexOf('6.4K tokens'));
  });

  it('shows the same figures after a reload as it did live', () => {
    const store = useSubagentStore();
    store.registerAgentTool('sub-1', { subagent_type: 'Explore', description: 'find' });
    store.updateSubagentUsage('sub-1', USAGE, false);
    const live = mountFromStore('sub-1').get('[data-testid="subagent-stats"]').text();

    setActivePinia(createPinia());
    useSubagentStore().restoreSubagentFromHistory({
      id: 'sub-1',
      name: 'Agent',
      input: { subagent_type: 'Explore', description: 'find' },
      agentUsage: USAGE,
      agentDollarBilled: false,
    });
    const restored = mountFromStore('sub-1').get('[data-testid="subagent-stats"]').text();

    expect(restored).toContain('~$0.37 est.');
    expect(restored.replace(/\d+s/, '')).toBe(live.replace(/\d+s/, ''));
  });

  // A GitHub Copilot account billed by tokens: a charge, which the card still labels an estimate, live and after a reload.
  it('labels an estimated charge an estimate live and after a reload, and drops it when the billing changes', async () => {
    const store = useSubagentStore();
    store.registerAgentTool('sub-1', { subagent_type: 'Explore', description: 'find' });
    store.updateSubagentModel('sub-1', 'github-copilot/claude-haiku-5.5');
    store.updateSubagentUsage('sub-1', USAGE, true, true);
    const wrapper = mountFromStore('sub-1');
    expect(wrapper.text()).toContain('~$0.37 est.');
    expect(wrapper.get('[data-usage="cost"]').attributes('title')).toBe('Estimated at API rates. GitHub bills this account by tokens, at its own rates.');
    store.updateSubagentUsage('sub-1', USAGE);
    expect(store.subagents['sub-1']?.estimatedCharge).toBe(true);
    store.updateSubagentUsage('sub-1', USAGE, true);
    await wrapper.setProps({ subagent: store.subagents['sub-1']! });
    expect(wrapper.text()).toContain('$0.37');
    expect(wrapper.text()).not.toContain('est.');

    setActivePinia(createPinia());
    useSubagentStore().restoreSubagentFromHistory({
      id: 'sub-1',
      name: 'Agent',
      input: { subagent_type: 'Explore', description: 'find' },
      agentUsage: USAGE,
      agentDollarBilled: true,
      agentEstimatedCharge: true,
    });
    expect(mountFromStore('sub-1').get('[data-testid="subagent-stats"]').text()).toContain('~$0.37 est.');
  });

  // A joining view replays a run that has not ended; its clock runs until the live messages end the card.
  it('keeps counting the duration of a running agent a joining view restored', async () => {
    vi.useFakeTimers();
    try {
      useSubagentStore().restoreSubagentFromHistory({
        id: 'sub-1',
        name: 'Agent',
        input: { subagent_type: 'Explore', description: 'find' },
        live: true,
        agentStartTimestamp: Date.now() - 10_000,
      });
      expect(useSubagentStore().subagents['sub-1']?.status).toBe('running');

      const wrapper = mountFromStore('sub-1');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(wrapper.get('[data-testid="subagent-stats"]').text()).toContain('13s');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the subagent card status line', () => {
  it('names the retry while pi waits to re-send a failed call, and the progress summary otherwise', () => {
    const mountWith = (over: Partial<SubagentState>) => mount(SubagentCard, {
      props: { subagent: { ...subagent('Explore'), progressSummary: 'reading files', ...over } },
      global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
    });

    expect(mountWith({ retry: { attempt: 2, maxAttempts: 3 } }).get('[data-testid="subagent-status-line"]').text())
      .toBe(i18n.global.t('status.retrying', { attempt: 2, max: 3 }));
    expect(mountWith({}).get('[data-testid="subagent-status-line"]').text()).toBe('reading files');
  });
});

describe('the subagent card of a run a rejected call ended', () => {
  const mountWith = (over: Partial<SubagentState>) => mount(SubagentCard, {
    props: { subagent: { ...subagent('Explore'), ...over } },
    global: { plugins: [i18n], stubs: { MarkdownRenderer: true } },
  });

  it('says who rejected the call', () => {
    expect(mountWith({ status: 'cancelled', stopReason: 'denied' }).get('[data-testid="subagent-stop-reason"]').text()).toBe('Stopped: you rejected a tool call');
    expect(mountWith({ status: 'cancelled', stopReason: 'hookDenied' }).get('[data-testid="subagent-stop-reason"]').text()).toBe('Stopped: a hook rejected a tool call');
  });

  it('shows no such line for another stop, or once the card runs again', () => {
    expect(mountWith({ status: 'cancelled', stopReason: 'user' }).find('[data-testid="subagent-stop-reason"]').exists()).toBe(false);
    expect(mountWith({ status: 'running', stopReason: 'denied' }).find('[data-testid="subagent-stop-reason"]').exists()).toBe(false);
  });
});

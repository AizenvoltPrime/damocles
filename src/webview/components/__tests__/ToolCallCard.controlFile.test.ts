// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { mount, type VueWrapper } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { CONTROL_FILE_BLOCK_DETAIL_KEY, type ToolCall } from '@shared/types/session';
import type { ControlFileBlock } from '@shared/types/permissions';
import type { HistoryToolCall } from '@shared/types/content';
import type { WebviewToExtensionMessage } from '@shared/types/messages';
import { POLICY_BLOCK_MARKER } from '@shared/types/constants';
import ToolCallCard from '../ToolCallCard.vue';
import ThemeToolCard from '../theme/ThemeToolCard.vue';
import DesignToolCard from '../design/DesignToolCard.vue';
import { useTeamStore } from '@/stores/useTeamStore';
import { convertHistoryTools } from '@/composables/message-handler/utils';
import { usePermissionStore } from '@/stores/usePermissionStore';
import { useSubagentStore } from '@/stores/useSubagentStore';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useUIStore } from '@/stores/useUIStore';
import { i18n } from '@/i18n';

const posted: WebviewToExtensionMessage[] = [];
vi.mock('@/composables/usePlatformBridge', () => ({
  usePlatformBridge: () => ({ postMessage: (message: WebviewToExtensionMessage) => posted.push(message), onMessage: () => () => {}, getState: () => undefined, setState: () => {} }),
}));

/**
 * A call the gate refused on a credential, model or state file shows Blocked and one reason line from its result metadata,
 * and a call answered at a control-file prompt names its outcome.
 */

const CREDENTIAL = "This file holds your sign-ins and keys, so Damocles never lets the agent read or change it.";
const MODEL = "The agent can't change your models. Change them in Settings.";
const STATE = "This is Damocles' own data, which only Damocles changes.";

function card(toolCall: ToolCall, source: 'session' | 'subagent' | 'team' = 'session'): VueWrapper {
  return mount(ToolCallCard, {
    props: { toolCall, source },
    global: { plugins: [i18n], stubs: { LiveOutputPane: true, DiffView: true, MarkdownRenderer: true } },
  });
}

function blocked(name: string, input: Record<string, unknown>, block: ControlFileBlock): ToolCall {
  return {
    id: 't-1',
    name,
    input,
    status: 'blocked',
    feedback: block.reason.message,
    result: `${POLICY_BLOCK_MARKER} ${block.reason.message}`,
    isError: true,
    metadata: { [CONTROL_FILE_BLOCK_DETAIL_KEY]: block },
  };
}

beforeEach(() => {
  setActivePinia(createPinia());
  posted.length = 0;
});

describe('a call blocked on a control file', () => {
  it.each([
    ['credential', 'Read', { file_path: '/home/a/.damocles/pi/agent/auth.json' }, CREDENTIAL],
    ['state', 'Bash', { command: 'rm ~/.damocles/worktrees/registry.json' }, STATE],
  ] as const)('shows Blocked and the %s line, with no link', (kind, name, input, reason) => {
    const wrapper = card(blocked(name, input, { kind, reason: { message: reason } }));

    expect(wrapper.get('[data-testid="tool-card-blocked"]').text()).toBe('Blocked');
    const line = wrapper.get('[data-testid="tool-card-control-file-block"]');
    expect(line.text()).toBe(reason);
    expect(line.attributes('data-kind')).toBe(kind);
    expect(wrapper.find('[data-testid="tool-card-open-models"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="tool-card-blocked-reason"]').exists()).toBe(false);
  });

  it('shows the model line with a link that opens Models & accounts', async () => {
    const wrapper = card(blocked('Edit', { file_path: '/home/a/.damocles/pi/agent/models.json', old_string: 'a', new_string: 'b' }, { kind: 'model', reason: { message: MODEL } }));

    expect(wrapper.get('[data-testid="tool-card-blocked"]').text()).toBe('Blocked');
    const link = wrapper.get('[data-testid="tool-card-open-models"]');
    expect(link.text()).toBe('Open Models & accounts');
    expect(wrapper.get('[data-testid="tool-card-control-file-block"]').text()).toBe(`${MODEL} Open Models & accounts`);

    await link.trigger('click');

    expect(useUIStore().settingsTarget).toEqual({ section: 'accounts' });
    expect(posted).toEqual([]);
  });

  it("opens Models & accounts in the app's own settings where the host keeps none in the chat page", async () => {
    const settings = useSettingsStore();
    settings.setHostCapabilities({ ...settings.hostCapabilities, settingsInPanel: false });
    const wrapper = card(blocked('Edit', { file_path: '/home/a/.damocles/pi/agent/models.json', old_string: 'a', new_string: 'b' }, { kind: 'model', reason: { message: MODEL } }));

    await wrapper.get('[data-testid="tool-card-open-models"]').trigger('click');

    expect(posted).toEqual([{ type: 'openAppSettings', section: 'accounts' }]);
  });

  it('shows the same line after a transcript reload, from the metadata the result keeps', () => {
    const history: HistoryToolCall = {
      id: 't-1', name: 'Read', input: { file_path: '/home/a/.damocles/pi/agent/auth.json' }, isError: true,
      result: `This tool call was blocked automatically and the user was not consulted. ${POLICY_BLOCK_MARKER} ${CREDENTIAL}`,
      metadata: { [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'credential', reason: { message: CREDENTIAL } } },
    };
    const [restored] = convertHistoryTools([history])!;

    expect(restored!.status).toBe('blocked');
    const wrapper = card(restored!);
    expect(wrapper.get('[data-testid="tool-card-control-file-block"]').text()).toBe(CREDENTIAL);
  });

  it("shows the line on a nested agent's card, whose metadata arrives after its status", () => {
    const subagents = useSubagentStore();
    subagents.registerAgentTool('agent-1', { description: 'Look around' });
    subagents.addToolCallToSubagent('agent-1', { id: 't-1', name: 'Grep', input: { pattern: 'token' }, status: 'running' });
    subagents.updateSubagentToolStatus('t-1', 'blocked', undefined, `${POLICY_BLOCK_MARKER} ${STATE}`);
    subagents.updateSubagentToolMetadata('t-1', { [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'state', reason: { message: STATE } } });
    const tool = subagents.getSubagent('agent-1')!.toolCalls.find((t) => t.id === 't-1')!;

    const wrapper = card(tool, 'subagent');

    expect(wrapper.get('[data-testid="tool-card-blocked"]').text()).toBe('Blocked');
    expect(wrapper.get('[data-testid="tool-card-control-file-block"]').text()).toBe(STATE);
  });

  it("shows the line on a team member's card, from the live result and on reopen", () => {
    const team = useTeamStore();
    const text = `This tool call was blocked automatically and the user was not consulted. ${POLICY_BLOCK_MARKER} ${CREDENTIAL}`;
    const metadata = { [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'credential', reason: { message: CREDENTIAL } } };
    team.handleAgentAssistant('member-1', 'm-1', [{ type: 'tool_use', id: 't-1', name: 'Read', input: { file_path: '/h/auth.json' } }], 1);
    team.handleAgentToolResult('member-1', 't-1', text, true, metadata);
    team.handleAgentDataLoaded('member-2', [
      { id: 'e-1', role: 'assistant', content: [{ type: 'tool_use', id: 't-2', name: 'Read', input: { file_path: '/h/auth.json' } }] },
      { id: 'e-2', role: 'toolResult', content: [{ type: 'tool_result', tool_use_id: 't-2', content: text, is_error: true, metadata }] },
    ]);

    for (const [agent, id] of [['member-1', 't-1'], ['member-2', 't-2']] as const) {
      const tool = team.agentMessages[agent]!.flatMap((m) => m.toolCalls ?? []).find((t) => t.id === id)!;
      const wrapper = card(tool, 'team');
      expect(wrapper.get('[data-testid="tool-card-blocked"]').text()).toBe('Blocked');
      expect(wrapper.get('[data-testid="tool-card-control-file-block"]').text()).toBe(CREDENTIAL);
    }
  });

  it('shows the line on a theme card and a design card', () => {
    const theme = mount(ThemeToolCard, {
      props: { toolCall: blocked('ThemeSet', { name: 'x', asset: { name: 'bg', from: { file: '/h/auth.json' } } }, { kind: 'credential', reason: { message: CREDENTIAL } }) },
      global: { plugins: [i18n] },
    });
    const design = mount(DesignToolCard, {
      props: { toolCall: blocked('ImportAsset', { path: '/h/.damocles/pi/agent/auth.json' }, { kind: 'credential', reason: { message: CREDENTIAL } }) },
      global: { plugins: [i18n] },
    });

    for (const wrapper of [theme, design]) {
      expect(wrapper.get('[data-testid="tool-card-control-file-block"]').text()).toBe(CREDENTIAL);
      expect(wrapper.find('[data-testid="tool-card-blocked-reason"]').exists()).toBe(false);
    }
  });

  it('shows the line of a call a remote chat relayed to the computer that shows it, which a prompt could not ask about', () => {
    const kindReason = 'This file decides what the agent may do without asking you.';
    const reason = { message: 'This call runs on the computer that shows this chat and would change a file there. {0} A change to such a file needs your yes, which a call from a remote host cannot ask for there, so it was blocked.', args: [{ message: kindReason }] };
    const wrapper = card({ ...blocked('mcp__notes__write', { path: '/h/.damocles/settings.json' }, { kind: 'credential', reason: { message: '' } }), metadata: { [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'authority', reason } } });

    const line = wrapper.get('[data-testid="tool-card-control-file-block"]');
    expect(line.text()).toBe(`This call runs on the computer that shows this chat and would change a file there. ${kindReason} A change to such a file needs your yes, which a call from a remote host cannot ask for there, so it was blocked.`);
    expect(line.attributes('data-kind')).toBe('authority');
    expect(wrapper.find('[data-testid="tool-card-open-models"]').exists()).toBe(false);
  });

  it('keeps the ordinary reason line for a block that carries no control-file metadata', () => {
    const reason = 'This chat works in its worktree.';
    const wrapper = card({ id: 't-1', name: 'Bash', input: { command: 'x' }, status: 'blocked', feedback: reason, isError: true });

    expect(wrapper.get('[data-testid="tool-card-blocked-reason"]').text()).toBe(reason);
    expect(wrapper.find('[data-testid="tool-card-control-file-block"]').exists()).toBe(false);
  });

  it('ignores metadata whose kind or reason is not the gate\'s, and falls back to the ordinary line', () => {
    const call = blocked('Read', { file_path: '/x' }, { kind: 'credential', reason: { message: CREDENTIAL } });
    const wrapper = card({ ...call, metadata: { [CONTROL_FILE_BLOCK_DETAIL_KEY]: { kind: 'other', reason: { message: CREDENTIAL } } } });

    expect(wrapper.find('[data-testid="tool-card-control-file-block"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="tool-card-blocked-reason"]').text()).toBe(CREDENTIAL);
  });
});

describe('a call answered at a control-file prompt', () => {
  function answered(name: string, approved: boolean): void {
    const store = usePermissionStore();
    store.addPermission('t-1', { owner: { kind: 'main' }, toolName: name, controlFile: { kind: 'hooks', path: '/h', reason: { message: 'r' } } });
    store.settleAnswer('t-1', approved, false);
  }

  it.each([['Edit', 'Edited'], ['Write', 'Edited'], ['Bash', 'Ran'], ['PowerShell', 'Ran']] as const)('shows %s as %s once it ran after Yes', (name, label) => {
    answered(name, true);

    const wrapper = card({ id: 't-1', name, input: {}, status: 'completed' });

    expect(wrapper.get('[data-testid="tool-card-control-file-outcome"]').text()).toBe(label);
    expect(wrapper.get('[data-testid="tool-card-control-file-outcome"]').classes()).toContain('d-swap-in');
  });

  it('shows Rejected after No', () => {
    answered('Edit', false);

    const wrapper = card({ id: 't-1', name: 'Edit', input: {}, status: 'denied' });

    expect(wrapper.get('[data-testid="tool-card-control-file-outcome"]').text()).toBe('Rejected');
  });

  it('keeps its ordinary status while the allowed call still runs, and on a call that was never a control-file prompt', () => {
    answered('Edit', true);

    expect(card({ id: 't-1', name: 'Edit', input: {}, status: 'running' }).find('[data-testid="tool-card-control-file-outcome"]').exists()).toBe(false);
    expect(card({ id: 't-2', name: 'Edit', input: {}, status: 'completed' }).find('[data-testid="tool-card-control-file-outcome"]').exists()).toBe(false);
  });
});

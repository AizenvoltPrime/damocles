// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { defineComponent, nextTick, type PropType } from 'vue';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import { i18n } from '@/i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useCostLabel } from '../useCostLabel';

/**
 * pi derives `costUsd` from the API rate table whatever the session authenticates with, so a
 * subscription session must never render the figure as a charge. A team role can run a different model
 * from the panel, so an agent's own billing flag overrides the panel one.
 */

/** Renders the label and title the way a card does, so a store change has to flow through the template. */
const Probe = defineComponent({
  props: {
    cost: { type: Number, required: true },
    // An object, not a boolean prop, because Vue casts an absent boolean prop to false and that would
    // hide the panel fallback the composable is being tested for.
    agent: { type: Object as PropType<ProbeAgent>, default: () => ({}) },
  },
  setup() {
    return useCostLabel();
  },
  template: '<div :title="costTitle(agent.dollarBilled, agent.estimatedCharge, agent.provider)">{{ costLabel(cost, agent.dollarBilled, agent.estimatedCharge) }}</div>',
});

interface ProbeAgent {
  dollarBilled?: boolean;
  estimatedCharge?: boolean;
  provider?: string;
}

function mountProbe(cost: number, agent: ProbeAgent = {}) {
  return mount(Probe, { props: { cost, agent }, global: { plugins: [i18n] } });
}

beforeEach(() => setActivePinia(createPinia()));

describe('useCostLabel', () => {
  it('renders a bare charge before any account info arrives', () => {
    const wrapper = mountProbe(0.0042);
    expect(wrapper.text()).toBe('$0.0042');
    expect(wrapper.attributes('title')).toBeUndefined();
  });

  it('switches to the estimate form when subscription account info arrives', async () => {
    const wrapper = mountProbe(26.45);
    expect(wrapper.text()).toBe('$26.45');

    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: false });
    await nextTick();

    expect(wrapper.text()).toBe('~$26.45 est.');
    expect(wrapper.attributes('title')).toBe('Estimated at API rates. A subscription is not charged per call.');
  });

  it('renders a bare charge on API-key auth', () => {
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: true });
    const wrapper = mountProbe(26.45);
    expect(wrapper.text()).toBe('$26.45');
    expect(wrapper.attributes('title')).toBeUndefined();
  });

  it('marks an agent an estimate when its own model is not dollar billed inside an API-key panel', () => {
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: true });
    const wrapper = mountProbe(26.45, { dollarBilled: false });
    expect(wrapper.text()).toBe('~$26.45 est.');
    expect(wrapper.attributes('title')).toBe('Estimated at API rates. A subscription is not charged per call.');
  });

  it('charges an agent on a metered model inside a subscription panel', () => {
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: false });
    const wrapper = mountProbe(26.45, { dollarBilled: true });
    expect(wrapper.text()).toBe('$26.45');
    expect(wrapper.attributes('title')).toBeUndefined();
  });

  it('falls back to the panel value when no agent flag is supplied', () => {
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: false });
    const wrapper = mountProbe(26.45);
    expect(wrapper.text()).toBe('~$26.45 est.');
    expect(wrapper.attributes('title')).toBe('Estimated at API rates. A subscription is not charged per call.');
  });

  // GitHub prices a token-billed account's tokens at its own rates: a charge the budget counts, shown as an estimate.
  it('labels a charge priced at the provider\'s own rates an estimate, with its own tooltip', () => {
    useSettingsStore().setAccountInfo({ model: 'github-copilot/claude-sonnet-5', dollarBilled: true, estimatedCharge: true });
    const wrapper = mountProbe(26.45);
    expect(wrapper.text()).toBe('~$26.45 est.');
    expect(wrapper.attributes('title')).toBe('Estimated at API rates. GitHub bills this account by tokens, at its own rates.');
  });

  it('reads an agent\'s estimated charge with its own flag, and a flat agent as a subscription', () => {
    useSettingsStore().setAccountInfo({ model: 'github-copilot/claude-sonnet-5', dollarBilled: true, estimatedCharge: true });
    expect(mountProbe(26.45, { dollarBilled: true }).text()).toBe('$26.45');
    expect(mountProbe(26.45, { dollarBilled: false, estimatedCharge: true }).attributes('title')).toBe('Estimated at API rates. A subscription is not charged per call.');
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: true });
    const agent = mountProbe(26.45, { dollarBilled: true, estimatedCharge: true, provider: 'github-copilot' });
    expect(agent.text()).toBe('~$26.45 est.');
    expect(agent.attributes('title')).toBe('Estimated at API rates. GitHub bills this account by tokens, at its own rates.');
  });

  // estimatedCharge is defined per provider billed by account, so the tooltip names GitHub only for a GitHub Copilot charge.
  it('names the provider of an estimated charge only where it is GitHub Copilot, and none for another or an unknown one', () => {
    const neutral = 'Estimated at API rates. The provider bills this account by tokens, at its own rates.';
    useSettingsStore().setAccountInfo({ model: 'claude-opus-5-5', dollarBilled: true, estimatedCharge: true });
    expect(mountProbe(26.45).attributes('title')).toBe(neutral);
    expect(mountProbe(26.45, { dollarBilled: true, estimatedCharge: true }).attributes('title')).toBe(neutral);
    expect(mountProbe(26.45, { dollarBilled: true, estimatedCharge: true, provider: 'openrouter' }).attributes('title')).toBe(neutral);
  });

  it('names the one provider of a team total\'s estimated charges, and none when they mix', () => {
    const { teamEstimatedProvider } = mountProbe(0).vm as unknown as ReturnType<typeof useCostLabel>;
    const copilot = { costUsd: 1, dollarBilled: true, estimatedCharge: true, model: 'github-copilot/claude-sonnet-5' };
    expect(teamEstimatedProvider([copilot, { costUsd: 2, dollarBilled: true, model: 'claude-opus-5-5' }])).toBe('github-copilot');
    expect(teamEstimatedProvider([copilot, { ...copilot, model: 'other/claude-sonnet-5' }])).toBeUndefined();
    expect(teamEstimatedProvider([{ ...copilot, costUsd: 0 }])).toBeUndefined();
  });

  it('makes a team total an estimate when an agent that spent is an estimated charge', () => {
    const { teamDollarBilled, teamEstimatedCharge } = mountProbe(0).vm as unknown as ReturnType<typeof useCostLabel>;
    const agents = [{ costUsd: 1, dollarBilled: true }, { costUsd: 2, dollarBilled: true, estimatedCharge: true }, { costUsd: 0, dollarBilled: false }];
    expect(teamDollarBilled(agents)).toBe(true);
    expect(teamEstimatedCharge(agents)).toBe(true);
    expect(teamEstimatedCharge([{ costUsd: 1, dollarBilled: true }, { costUsd: 0, dollarBilled: true, estimatedCharge: true }])).toBe(false);
    expect(teamEstimatedCharge([{ costUsd: 0, dollarBilled: true, estimatedCharge: true }])).toBeUndefined();
  });
});

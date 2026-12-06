// @vitest-environment happy-dom
import { describe, it, expect, beforeEach } from 'vitest';
import { mount } from '@vue/test-utils';
import { setActivePinia, createPinia } from 'pinia';
import EmptyState from '../EmptyState.vue';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useDesignStore } from '@/stores/useDesignStore';
import { i18n } from '@/i18n';
import type { DesignChatStateView } from '@shared/types/design';

beforeEach(() => setActivePinia(createPinia()));

describe('EmptyState', () => {
  it('asks what to work on in the chat folder and offers three starting prompts', async () => {
    useSettingsStore().setWorkspaceFolders([{ key: 'k', name: 'acme-api', label: 'acme-api', path: '/w/acme-api' }], 'k', 'k');
    const wrapper = mount(EmptyState, { global: { plugins: [i18n] } });

    expect(wrapper.get('h2').text()).toBe('What should we work on in acme-api?');
    const chips = wrapper.findAll('[data-testid="empty-state-suggestion"]');
    expect(chips.map((chip) => chip.text())).toEqual(['Explain this codebase', 'Find and fix a bug', 'Write tests']);

    await chips[1]!.trigger('click');
    expect(wrapper.emitted('pick')).toEqual([['Find and fix a bug']]);
  });

  it('drops the folder from the question for a chat with no folder', () => {
    const wrapper = mount(EmptyState, { global: { plugins: [i18n] } });

    expect(wrapper.get('h2').text()).toBe('What should we work on?');
  });
});

describe('EmptyState in a design chat', () => {
  const DESIGN: DesignChatStateView = {
    designId: 'sign-in-card-i3014e7e4', title: 'Sign in card', folder: '/home/u/.damocles/designs/chat-1/sign-in-card-i3014e7e4', parentSessionId: 'chat-1',
    parentTitle: 'Login flow', status: 'finished', version: 1, fidelity: 'static', ruleSet: 'full', enabled: true, superseded: false, supersededBy: null, decisions: [],
  };

  it('names the design and its version and offers design prompts, never the coding ones', async () => {
    useSettingsStore().setWorkspaceFolders([{ key: 'k', name: 'acme-api', label: 'acme-api', path: '/w/acme-api' }], 'k', 'k');
    useDesignStore().setState(DESIGN, null);
    const wrapper = mount(EmptyState, { global: { plugins: [i18n] } });

    expect(wrapper.get('h2').text()).toBe('Continue designing Sign in card');
    expect(wrapper.get('p').text()).toBe('Describe a change to v1. Each new version waits for your approval.');
    const chips = wrapper.findAll('[data-testid="empty-state-suggestion"]');
    expect(chips.map((chip) => chip.text())).toEqual(['Summarize this design', 'Review its accessibility', 'Make it responsive']);
    await chips[0]!.trigger('click');
    expect(wrapper.emitted('pick')).toEqual([['Summarize this design']]);
  });

  it('asks for the screens of a design with no version yet', () => {
    useDesignStore().setState({ ...DESIGN, status: 'draft', version: null }, null);
    const wrapper = mount(EmptyState, { global: { plugins: [i18n] } });

    expect(wrapper.get('p').text()).toBe('Describe the screens you want. Each version waits for your approval.');
  });

  it('offers no prompt while the chat cannot send', () => {
    useDesignStore().setState({ ...DESIGN, enabled: false }, null);
    const off = mount(EmptyState, { global: { plugins: [i18n] } });
    expect(off.get('p').text()).toBe('Design mode is off, so this chat cannot send messages.');
    expect(off.findAll('[data-testid="empty-state-suggestion"]')).toHaveLength(0);

    useDesignStore().setState({ ...DESIGN, superseded: true, supersededBy: 'chat-9' }, null);
    const superseded = mount(EmptyState, { global: { plugins: [i18n] } });
    expect(superseded.find('p').exists()).toBe(false);
    expect(superseded.findAll('[data-testid="empty-state-suggestion"]')).toHaveLength(0);
  });
});

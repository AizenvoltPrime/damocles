// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { nextTick, ref } from 'vue';
import { enableAutoUnmount, mount } from '@vue/test-utils';
import BuiltinRoute from '../settings/models/BuiltinRoute.vue';
import type { BuiltinChange } from '../settings/models/builtin-change';
import type { BuiltinProviderModels } from '@shared/user-models';
import { i18n } from '@/i18n';

// A gateway route on a provider whose APIs pi addresses at two paths: the confirmation and the routed card name each address.
enableAutoUnmount(afterEach);

const squash = (value: string | null | undefined): string => (value ?? '').replace(/\s+/g, ' ').trim();
const q = (testId: string): HTMLElement | null => document.body.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const OPENROUTER_APIS: NonNullable<BuiltinProviderModels['apiAddresses']> = [
  { api: 'openai-completions', name: 'OpenAI Chat Completions', baseUrl: 'https://openrouter.ai/api/v1' },
  { api: 'anthropic-messages', name: 'Anthropic Messages', baseUrl: 'https://openrouter.ai/api' },
];

const change: BuiltinChange = { pending: ref(null), send: () => undefined };

function mountRoute(props: { route?: BuiltinProviderModels['route']; apiAddresses?: BuiltinProviderModels['apiAddresses'] }) {
  return mount(BuiltinRoute, {
    attachTo: document.body,
    props: { providerName: 'OpenRouter', credential: { message: 'OpenRouter API key' }, change, ...props },
    global: { plugins: [i18n] },
  });
}

describe('the gateway route of a provider whose APIs live at different paths', () => {
  it('confirms the address each API\'s requests go to through the typed gateway', async () => {
    const wrapper = mountRoute({ apiAddresses: OPENROUTER_APIS });
    expect(squash(wrapper.text())).toContain('OpenRouter serves Anthropic Messages models at https://openrouter.ai/api beside https://openrouter.ai/api/v1');
    await wrapper.find('[data-testid="builtin-gateway-address"]').setValue('https://gw.example.com/openrouter/api/v1');
    await wrapper.find('[data-testid="builtin-route-button"]').trigger('click');
    await flush();
    await nextTick();
    expect(squash(q('builtin-route-confirm-body')?.textContent)).toBe('Every OpenRouter chat request, with your OpenRouter API key, goes to this gateway instead of OpenRouter, at the address for its API. Only continue if you run or trust this gateway.');
    expect([...q('builtin-route-confirm-addresses')!.querySelectorAll('li')].map((item) => squash(item.textContent))).toEqual([
      'OpenAI Chat Completions: https://gw.example.com/openrouter/api/v1',
      'Anthropic Messages: https://gw.example.com/openrouter/api',
    ]);
  });

  it('shows each API\'s address on the routed card, and the one address for a provider of one', async () => {
    const route = { baseUrl: 'https://gw.example.com/v1', hostPort: 'gw.example.com', handWritten: false };
    const wrapper = mountRoute({ route, apiAddresses: OPENROUTER_APIS });
    await flush();
    expect([...wrapper.findAll('[data-testid="builtin-routed-addresses"] li')].map((item) => squash(item.text()))).toEqual([
      'OpenAI Chat Completions: https://gw.example.com/v1',
      'Anthropic Messages: https://gw.example.com',
    ]);
    wrapper.unmount();
    const single = mountRoute({ route });
    await flush();
    expect(single.find('[data-testid="builtin-routed-addresses"]').exists()).toBe(false);
    expect(squash(single.text())).toContain('Chat requests and this provider\'s credential go to https://gw.example.com/v1.');
  });
});

describe('the route section\'s announcements', () => {
  // focus moves to the routed card's title as it enters, which reads it; a live wrapper would read it a second time
  it('wraps the form and the routed card in no live region', () => {
    mountRoute({});
    expect(q('builtin-route')?.getAttribute('aria-live')).toBeNull();
  });
});

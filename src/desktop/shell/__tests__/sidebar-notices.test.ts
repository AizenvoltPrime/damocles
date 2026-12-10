// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { nextTick } from 'vue';
import type { HostUpdate } from '@shared/host-update';
import type { ShellHost } from '../../preload/shell-channels';
import SidebarNotices from '../components/SidebarNotices.vue';
import { OFFLINE_GRACE_MS } from '@shared/host-connection';
import { shownAfter, sidebarNotices, stepped, type RailNotices, type SidebarNotice } from '../components/sidebar-notices';
import { createWslReopens } from '../components/wsl-reopen';
import type { NoticeTone } from '../connection-notice';
import { shellI18n } from '../i18n';
import { fakeShellApi } from './fakes';

// The work column's stepped notices card: one notice at a time, "1 of N" with Previous and Next.

const mounted: VueWrapper[] = [];
beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});
afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const HOST: ShellHost = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'offline', signInNeeded: false };
const UPDATE: HostUpdate = { source: 'otherProtocol', phase: 'offer', serverVersion: '3.7.0', targetVersion: '3.9.0', runningAgents: 2, runningTerminals: 0, terminalsSurvive: false, waitingSince: 0 };
const NONE: RailNotices = { lookSaved: '' };
const WSL = { projectKey: 'site', projectName: 'site', distro: 'Ubuntu-24.04' };


describe('the notices model', () => {
  it('orders the host, a refusal, a reopen, the WSL offer and a saved look, each with its tone', () => {
    const all = sidebarNotices({
      hostTone: 'warning',
      rail: { refusal: { text: 'No.' }, reopening: { name: 'site', distro: 'Ubuntu' }, lookSaved: 'Saved.' },
      wsl: WSL,
    });
    expect(all.map((notice) => [notice.key, notice.tone])).toEqual([['host', 'warning'], ['refusal', 'danger'], ['reopening', 'info'], ['wsl:site', 'info'], ['lookSaved', 'success']]);
    expect(sidebarNotices({ hostTone: undefined, rail: NONE, wsl: undefined })).toEqual([]);
  });

  const list = (names: readonly string[], hostTone: NoticeTone = 'warning'): SidebarNotice[] => sidebarNotices({
    hostTone: names.includes('host') ? hostTone : undefined,
    rail: { lookSaved: names.includes('lookSaved') ? 'Saved.' : '', ...(names.includes('refusal') ? { refusal: { text: 'No.' } } : {}) },
    wsl: names.includes('wsl') ? WSL : undefined,
  });

  it('shows a notice that just arrived, else keeps the one shown, else the one now in its place', () => {
    // a refusal arrives while the WSL offer shows
    expect(shownAfter(list(['host', 'wsl']), 'wsl:site', 1, list(['host', 'refusal', 'wsl']), false)).toBe(1);
    // the host's notice goes: the WSL offer stays shown, one place up
    expect(shownAfter(list(['host', 'wsl']), 'wsl:site', 1, list(['wsl']), false)).toBe(0);
    // the shown one goes: the one now in its place
    expect(shownAfter(list(['host', 'refusal', 'wsl']), 'refusal', 1, list(['host', 'wsl']), false)).toBe(1);
    expect(shownAfter(list(['host', 'wsl']), 'wsl:site', 1, list(['host']), false)).toBe(0);
    expect(shownAfter(list(['host']), 'host', 0, [], false)).toBe(0);
  });

  it('brings a notice whose tone got worse to the front as it would a new one, unless focus is in the card', () => {
    // offline (warning) to failed (danger) while the WSL offer shows
    expect(shownAfter(list(['host', 'wsl']), 'wsl:site', 1, list(['host', 'wsl'], 'danger'), false)).toBe(0);
    expect(shownAfter(list(['host', 'wsl']), 'wsl:site', 1, list(['host', 'wsl'], 'danger'), true)).toBe(1);
    // back again is better, which stays where it is
    expect(shownAfter(list(['host', 'wsl'], 'danger'), 'wsl:site', 1, list(['host', 'wsl'], 'success'), false)).toBe(1);
  });

  it('steps round both ways', () => {
    expect([stepped(0, -1, 3), stepped(2, 1, 3), stepped(1, 1, 3), stepped(0, 1, 0)]).toEqual([2, 0, 2, 0]);
  });
});

describe('the notices card', () => {
  function mountCard(props: { host?: ShellHost | undefined; rail?: RailNotices; wsl?: typeof WSL | undefined } = {}) {
    const api = fakeShellApi();
    const wrapper = mount(SidebarNotices, { props: { api, host: undefined, rail: NONE, wsl: undefined, wslReopens: createWslReopens(api), ...props }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(wrapper);
    return { wrapper, api };
  }
  const FAILED: ShellHost = { ...HOST, connection: 'failed', reconnect: { phase: 'failed', since: Date.now() - OFFLINE_GRACE_MS, code: 'authFailed' } };
  const focused = (wrapper: VueWrapper, id: string): boolean => document.activeElement === wrapper.find(`[data-testid="${id}"]`).element;

  it('adds no host notice, and no "1 of 2", for a drop inside the grace', async () => {
    vi.useFakeTimers();
    const { wrapper } = mountCard({ host: { ...HOST, reconnect: { phase: 'waiting', since: Date.now(), retryAt: Date.now() + 30_000 } }, rail: { lookSaved: 'Saved.' } });
    await nextTick();
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('lookSaved');
    expect(wrapper.find('[data-testid="notice-stepper"]').exists()).toBe(false);
    vi.advanceTimersByTime(OFFLINE_GRACE_MS);
    await nextTick();
    expect(wrapper.get('[data-testid="notice-position"]').text()).toBe('1 of 2');
  });

  it('keeps focus in the card as the notice or stepper holding it goes, else hands it on (WCAG 2.4.3)', async () => {
    const { wrapper } = mountCard({ host: HOST, wsl: WSL });
    await nextTick();
    (wrapper.get('[data-testid="notice-next"]').element as HTMLElement).focus();
    // the stepper goes with the host's notice: focus goes to the notice left, at its first control
    await wrapper.setProps({ host: undefined });
    await flushPromises();
    expect(focused(wrapper, 'wsl-notice-reopen')).toBe(true);
    // a new notice takes the place of the one holding focus: focus goes to its first control
    await wrapper.setProps({ rail: { lookSaved: '', refusal: { text: 'No.', action: { label: 'Open a folder', run: async () => undefined } } } });
    await flushPromises();
    expect(focused(wrapper, 'projects-refusal-action')).toBe(true);
    // the last notice goes with the card: the card hands focus on, never to the page
    await wrapper.setProps({ rail: NONE, wsl: undefined });
    await flushPromises();
    expect(wrapper.emitted('yieldFocus')).toHaveLength(1);
  });

  it('says its position in the tone\'s own text color, its stepper\'s 1.25rem targets gap-1 apart (WCAG 1.4.3, 2.5.8)', async () => {
    const { wrapper } = mountCard({ host: HOST, wsl: WSL });
    await nextTick();
    expect(wrapper.get('[data-testid="notice-position"]').classes().filter((name) => name.startsWith('opacity'))).toEqual([]);
    expect(wrapper.get('[data-testid="notice-stepper"]').classes()).toContain('gap-1');
    expect(wrapper.get('[data-testid="notice-next"]').classes()).toEqual(expect.arrayContaining(['size-5', 'hover:bg-(--tone)/15']));
    expect(wrapper.get('[data-testid="notice-card"]').classes()).toContain('d-tone-warning');
  });

  it('brings a host gone from offline to failed to the front, or only says it while focus is in the card', async () => {
    const { wrapper } = mountCard({ host: HOST, rail: { lookSaved: 'Saved.' } });
    await nextTick();
    await wrapper.get('[data-testid="notice-next"]').trigger('click');
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('lookSaved');
    await wrapper.setProps({ host: FAILED });
    expect(wrapper.get('[data-testid="notice-card"]').attributes()).toMatchObject({ 'data-notice': 'host', 'data-tone': 'danger' });

    const held = mountCard({ host: HOST, rail: { lookSaved: 'Saved.' } }).wrapper;
    await nextTick();
    const next = held.get('[data-testid="notice-next"]');
    (next.element as HTMLElement).focus();
    await next.trigger('click');
    await held.setProps({ host: FAILED });
    expect(held.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('lookSaved');
    expect(held.get('[data-testid="connection-banner-announcement"]').text()).toBe("Couldn't reconnect to prod-1");
  });

  it("says the host's update phases while another notice shows", async () => {
    const { wrapper } = mountCard({ host: { ...HOST, connection: 'connected' }, rail: { lookSaved: 'Saved.' } });
    await wrapper.setProps({ host: { ...HOST, connection: 'connected', update: UPDATE } });
    await wrapper.get('[data-testid="notice-next"]').trigger('click');
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('lookSaved');
    const announcement = wrapper.get('[data-testid="connection-banner-announcement"]');
    expect(announcement.text()).toBe('prod-1 can switch to Damocles 3.9.0');
    await wrapper.setProps({ host: { ...HOST, connection: 'connected', update: { ...UPDATE, phase: 'switching' } } });
    expect(announcement.text()).toBe('Switching prod-1 to Damocles 3.9.0');
  });

  it('draws nothing with no notice, and one notice with no stepper', async () => {
    const { wrapper } = mountCard();
    expect(wrapper.find('[data-testid="notice-card"]').exists()).toBe(false);
    await wrapper.setProps({ rail: { lookSaved: 'Saved the touches for beta.' } });
    const card = wrapper.get('[data-testid="notice-card"]');
    expect(card.attributes()).toMatchObject({ 'data-notice': 'lookSaved', 'data-tone': 'success' });
    expect(card.get('[data-testid="notice-look-saved"]').text()).toBe('Saved the touches for beta.');
    expect(card.find('[data-testid="notice-stepper"]').exists()).toBe(false);
  });

  it('shows one notice of N, which Previous and Next step through round, saying each politely', async () => {
    const { wrapper } = mountCard({ host: HOST, rail: { lookSaved: 'Saved the touches for beta.' }, wsl: WSL });
    await nextTick();
    const card = () => wrapper.get('[data-testid="notice-card"]');
    expect(card().attributes('data-notice')).toBe('host');
    expect(wrapper.get('[data-testid="notice-position"]').text()).toBe('1 of 3');
    const previous = wrapper.get('[data-testid="notice-previous"]');
    const next = wrapper.get('[data-testid="notice-next"]');
    expect([previous.element.tagName, previous.attributes('aria-label'), next.attributes('aria-label')]).toEqual(['BUTTON', 'Previous notice', 'Next notice']);
    const announced = wrapper.get('[data-testid="notice-announcement"]');
    expect([announced.attributes('aria-live'), announced.attributes('role')]).toEqual(['polite', undefined]);

    await next.trigger('click');
    await flushPromises();
    expect(card().attributes('data-notice')).toBe('wsl');
    expect(wrapper.get('[data-testid="notice-position"]').text()).toBe('2 of 3');
    expect(announced.text()).toBe('2 of 3. This folder is in WSL (Ubuntu-24.04). Reopen in WSL to run its tools in Linux at full speed.');
    await next.trigger('click');
    await next.trigger('click');
    await flushPromises();
    expect(card().attributes('data-notice')).toBe('host');
    await previous.trigger('click');
    await flushPromises();
    expect(card().attributes('data-notice')).toBe('lookSaved');
    expect(announced.text()).toBe('3 of 3. Saved the touches for beta.');
    // no notice but a refusal is an alert
    expect(wrapper.findAll('[role="alert"]').map((alert) => [alert.attributes('data-testid'), alert.text()])).toEqual([['notice-alert', '']]);
  });

  it('turns to a refusal as it arrives, said once from an alert region mounted empty, with its action, and back once it goes', async () => {
    const { wrapper, api } = mountCard({ host: HOST });
    await nextTick();
    const alert = wrapper.get('[data-testid="notice-alert"]');
    expect([alert.attributes('role'), alert.text()]).toEqual(['alert', '']);
    const run = vi.fn(async () => undefined);
    await wrapper.setProps({ rail: { lookSaved: '', refusal: { text: 'The order could not be saved. Try again.', code: 'order', action: { label: 'Open a folder', run } } } });
    await flushPromises();
    const refusal = wrapper.get('[data-testid="notice-card"] [data-testid="projects-refusal"]');
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-tone')).toBe('danger');
    expect(refusal.attributes()).toMatchObject({ 'data-code': 'order' });
    expect(refusal.attributes('role')).toBeUndefined();
    expect(alert.text()).toBe('The order could not be saved. Try again.');
    expect(wrapper.get('[data-testid="notice-position"]').text()).toBe('2 of 2');
    await refusal.get('[data-testid="projects-refusal-action"]').trigger('click');
    expect(run).toHaveBeenCalledOnce();

    // stepping back onto the refusal says it once, politely, with its position
    const changes: string[] = [];
    const observer = new MutationObserver(() => changes.push(alert.text()));
    observer.observe(alert.element, { childList: true, characterData: true, subtree: true });
    await wrapper.get('[data-testid="notice-next"]').trigger('click');
    await wrapper.get('[data-testid="notice-next"]').trigger('click');
    await flushPromises();
    observer.disconnect();
    expect(changes).toEqual([]);
    expect(wrapper.get('[data-testid="notice-announcement"]').text()).toBe('2 of 2. The order could not be saved. Try again.');

    await wrapper.setProps({ rail: NONE });
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('host');
    await wrapper.get('[data-testid="connection-banner-action"]').trigger('click');
    expect(api.reconnectHost).toHaveBeenCalledWith('h1');
  });

  it('logs a refusal action main rejected', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { wrapper } = mountCard({ rail: { lookSaved: '', refusal: { text: 'No.', action: { label: 'Open a folder', run: async () => { throw new Error('ipc'); } } } } });
    await wrapper.get('[data-testid="projects-refusal-action"]').trigger('click');
    await flushPromises();
    expect(logged).toHaveBeenCalledWith("[sidebar] the notice's action failed", expect.any(Error));
  });

  it("names the host's pending switch in its update's tone, whose actions reach main, and says a connection change politely though another notice shows", async () => {
    const { wrapper, api } = mountCard({ host: { ...HOST, connection: 'connected', update: UPDATE } });
    await nextTick();
    const card = wrapper.get('[data-testid="notice-card"]');
    expect(card.attributes()).toMatchObject({ 'data-notice': 'host', 'data-tone': 'info' });
    expect(card.get('[data-testid="host-update-banner"]').classes()).not.toContain('border-b');
    await card.get('[data-testid="host-update-now"]').trigger('click');
    expect(api.switchHostNow).toHaveBeenCalledWith('h1');

    const announcement = wrapper.get('[data-testid="connection-banner-announcement"]');
    await wrapper.setProps({ rail: { lookSaved: 'Saved.' } });
    (wrapper.get('[data-testid="notice-next"]').element as HTMLElement).focus();
    await wrapper.setProps({ host: HOST });
    expect(wrapper.get('[data-testid="notice-card"]').attributes('data-notice')).toBe('lookSaved');
    expect(announcement.text()).toBe('prod-1 is offline');
  });

  it('shows no host notice without a host, as while the sidebar is hidden', () => {
    const { wrapper } = mountCard({ host: undefined, rail: NONE });
    expect(wrapper.find('[data-testid="notice-card"]').exists()).toBe(false);
    expect(wrapper.get('[data-testid="connection-banner-announcement"]').text()).toBe('');
  });
});

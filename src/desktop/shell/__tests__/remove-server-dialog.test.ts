// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import type { RemovalInfo } from '../../preload/overlay-channels';
import RemoveServerDialog from '../overlay/components/RemoveServerDialog.vue';
import { loadShellLocale, shellI18n } from '../i18n';

const mounted: VueWrapper[] = [];

beforeEach(() => {
  shellI18n.global.locale.value = 'en';
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  shellI18n.global.locale.value = 'en';
  document.body.innerHTML = '';
});

const info = (sharedKeyHosts: readonly string[], offerRemoveKey = true, sharedKeyHostCount = sharedKeyHosts.length): RemovalInfo => ({ runs: [], offerRemoveKey, offerDisableLinger: false, otherDevices: [], sharedKeyHosts, sharedKeyHostCount });

async function open(shown: RemovalInfo): Promise<{ readonly wrapper: VueWrapper; readonly dialog: HTMLElement }> {
  const wrapper = mount(RemoveServerDialog, { props: { hostName: 'dev-box', info: shown }, global: { plugins: [shellI18n] }, attachTo: document.body });
  mounted.push(wrapper);
  const dialog = await vi.waitFor(() => {
    const found = document.querySelector<HTMLElement>('[data-testid="remove-server-dialog"]');
    expect(found).not.toBeNull();
    return found!;
  });
  await flushPromises();
  return { wrapper, dialog };
}

const note = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="remove-server-shared-key"]');

describe('Remove Damocles server\'s shared-key note (S9)', () => {
  it('names the one other host on the shared key under the ticked key box, and goes while the box is unticked', async () => {
    const { dialog } = await open(info(['build-01']));
    expect(note()?.textContent?.trim()).toBe('build-01 also signs in with the key Damocles used to share between hosts. If it signs in to the same account as dev-box, it asks for a password after this until you set up passwordless login for it again.');
    const box = dialog.querySelector<HTMLElement>('[data-testid="remove-server-key"]')!;
    box.click();
    await flushPromises();
    expect(note()).toBeNull();
    box.click();
    await flushPromises();
    expect(note()).not.toBeNull();
  });

  it('names two hosts in the sentence', async () => {
    await open(info(['build-01', 'gpu-03']));
    expect(note()?.textContent?.trim()).toBe('build-01 and gpu-03 also sign in with the key Damocles used to share between hosts. If they sign in to the same account as dev-box, they ask for a password after this until you set up passwordless login for them again.');
    expect(note()?.querySelector('[role="list"]')).toBeNull();
  });

  it('gives the count from three hosts and lists every one in a named list that scrolls in its own box', async () => {
    const names = Array.from({ length: 32 }, (_, index) => `host-${index}`);
    await open(info(names));
    expect(note()?.textContent).toContain('32 other hosts also sign in with the key Damocles used to share between hosts. Those that sign in to the same account as dev-box ask for a password after this until you set up passwordless login for them again:');
    const list = note()!.querySelector<HTMLElement>('[role="list"]')!;
    expect(list.getAttribute('aria-label')).toBe('Hosts that use the shared key');
    // reachable by keyboard, so it can scroll without a pointer
    expect(list.tabIndex).toBe(0);
    expect(list.className).toContain('overflow-y-auto');
    expect([...list.querySelectorAll('li')].map((item) => item.textContent?.trim())).toEqual(names);
    expect(list.querySelector('li span')?.getAttribute('title')).toBe('host-0');
  });

  it('counts every host on the shared key when main names only some of them, and ends the list with how many more', async () => {
    const names = Array.from({ length: 32 }, (_, index) => `host-${index}`);
    await open(info(names, true, 40));
    expect(note()?.textContent).toContain('40 other hosts also sign in with the key Damocles used to share between hosts.');
    expect([...note()!.querySelectorAll('li')].map((item) => item.textContent?.trim())).toEqual([...names, '8 more']);
  });

  it('describes the key box and Remove server by the warning while it shows', async () => {
    const { dialog } = await open(info(['build-01']));
    const box = dialog.querySelector<HTMLElement>('[data-testid="remove-server-key"]')!;
    const confirm = dialog.querySelector<HTMLElement>('[data-testid="remove-server-confirm"]')!;
    for (const control of [box, confirm]) expect(document.getElementById(control.getAttribute('aria-describedby')!)?.textContent).toContain('build-01 also signs in with the key');
    box.click();
    await flushPromises();
    for (const control of [box, confirm]) expect(control.getAttribute('aria-describedby')).toBeNull();
  });

  it('shows no note when no other host is on the shared key or no key box is offered', async () => {
    await open(info([]));
    expect(note()).toBeNull();
    mounted.splice(0).forEach((wrapper) => wrapper.unmount());
    document.body.innerHTML = '';
    await open(info(['build-01'], false));
    expect(note()).toBeNull();
  });

  it('focuses Cancel first, and Escape answers Cancel', async () => {
    const { wrapper, dialog } = await open(info(['build-01']));
    await vi.waitFor(() => expect(document.activeElement).toBe(dialog.querySelector('[data-testid="remove-server-cancel"]')));
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushPromises();
    expect(wrapper.emitted('choose')).toEqual([[null]]);
  });

  it('says it in Greek', async () => {
    await loadShellLocale('el');
    shellI18n.global.locale.value = 'el';
    await open(info(['build-01', 'gpu-03']));
    expect(note()?.textContent?.trim()).toMatch(/^Τα build-01 και gpu-03 συνδέονται επίσης/);
  });
});

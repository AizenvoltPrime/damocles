// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import type { ShellProject, ShellState } from '../../preload/shell-channels';
import { canonicalHostColor, type HostColor } from '@shared/host-colors';
import TitleBar from '../components/TitleBar.vue';
import ProjectRail from '../components/ProjectRail.vue';
import { createWslReopens } from '../components/wsl-reopen';
import ProjectHeader from '../components/ProjectHeader.vue';
import GitConsentDialog from '../overlay/components/GitConsentDialog.vue';
import { shellI18n } from '../i18n';
import { FakeResizeObserver, PAGE_PROVIDE, STATE, fakeShellApi } from './fakes';

const mounted: VueWrapper[] = [];
const track = (wrapper: VueWrapper): VueWrapper => {
  mounted.push(wrapper);
  return wrapper;
};

beforeEach(() => {
  setActivePinia(createPinia());
  shellI18n.global.locale.value = 'en';
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

const remote = (name: string, color?: HostColor): ShellProject => ({
  key: 'ssh+h1|/srv/api',
  name: 'api',
  fsPath: '/srv/api',
  trusted: true,
  authority: { kind: 'ssh', key: 'ssh+h1', hostId: 'h1', name, ...(color ? { color } : {}) },
  platform: 'linux',
  connection: 'connected',
  trash: false,
  running: 0,
  waiting: 0,
});

const onRemote = (project: ShellProject): ShellState => ({ ...STATE, projects: [...STATE.projects, project], selected: { projectKey: project.key } });

describe('title bar safety stripe', () => {
  it('shows the colored host\'s stripe and its name on the solid fill, and renames it at once', async () => {
    const wrapper = track(mount(TitleBar, { props: { api: fakeShellApi(), state: onRemote(remote('prod-1', 'danger')) }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] } }));
    const stripe = wrapper.get('[data-testid="title-bar-stripe"]');
    expect(stripe.attributes('data-tone')).toBe('danger');
    expect(stripe.classes()).toEqual(expect.arrayContaining(['d-hue-red', 'd-safety']));
    const name = wrapper.get('[data-testid="title-bar-host-name"]');
    expect(name.classes()).toEqual(expect.arrayContaining(['d-hue-red', 'd-safety', 'bg-(--tone)', 'text-(--tone-on)']));
    expect(name.text()).toBe('prod-1');
    await wrapper.setProps({ state: onRemote(remote('prod-eu', 'danger')) });
    expect(wrapper.get('[data-testid="title-bar-host-name"]').text()).toBe('prod-eu');
  });

  it('paints a custom color on the stripe and the chip through d-tone-custom and the color channels', async () => {
    const wrapper = track(mount(TitleBar, { props: { api: fakeShellApi(), state: onRemote(remote('prod-1', canonicalHostColor('#00808099')!)) }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] } }));
    const stripe = wrapper.get<HTMLElement>('[data-testid="title-bar-stripe"]');
    const chip = wrapper.get<HTMLElement>('[data-testid="title-bar-host"]');
    const name = wrapper.get<HTMLElement>('[data-testid="title-bar-host-name"]');
    expect([stripe.attributes('data-tone'), chip.attributes('data-tone')]).toEqual(['custom', 'custom']);
    expect(stripe.classes()).toContain('d-tone-custom');
    expect(name.classes()).toEqual(expect.arrayContaining(['d-tone-custom', 'bg-(--tone)', 'text-(--tone-on)']));
    for (const painted of [stripe, name]) {
      expect(painted.element.style.getPropertyValue('--host-rgb')).toBe('0 128 128');
      expect(painted.element.style.getPropertyValue('--host-alpha')).toBe('0.6');
    }
  });

  // The stripe and the chip are trusted roots, whose opacity is pinned: a fade would hold the old one fully opaque, then swap.
  it('eases a recolor in place, and shows, swaps and removes the stripe and the chip at once, never with a fade', async () => {
    const wrapper = track(mount(TitleBar, { props: { api: fakeShellApi(), state: onRemote(remote('prod-1', 'danger')) }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n], stubs: { transition: false } }, attachTo: document.body }));
    const stripes = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="title-bar-stripe"]')];
    const chips = (): HTMLElement[] => [...document.querySelectorAll<HTMLElement>('[data-testid="title-bar-host"]')];
    const fades = (): boolean => [...stripes(), ...chips()].some((element) => /d-fade|o-fade-out/.test(element.className));
    const first = stripes()[0]!;
    const chip = chips()[0]!;
    expect(fades()).toBe(false);
    expect(first.className).toContain('transition-[background-color] duration-300 ease-out');
    expect(chip.querySelector('[data-testid="title-bar-host-name"]')!.className).toContain('transition-[background-color,color] duration-300 ease-out');
    await wrapper.setProps({ state: onRemote(remote('prod-1', canonicalHostColor('#00808099')!)) });
    expect(stripes()).toEqual([first]);
    expect(chips()).toEqual([chip]);
    expect([first.dataset.tone, chip.dataset.tone]).toEqual(['custom', 'custom']);
    // another host's project: one stripe and one chip, on the new host's tone at once
    const lab: ShellProject = { ...remote('lab', 'info'), key: 'ssh+h2|/srv/api', authority: { kind: 'ssh', key: 'ssh+h2', hostId: 'h2', name: 'lab', color: 'info' } };
    await wrapper.setProps({ state: onRemote(lab) });
    expect(stripes().map((stripe) => stripe.dataset.tone)).toEqual(['info']);
    expect(chips().map((element) => element.dataset.tone)).toEqual(['info']);
    expect(fades()).toBe(false);
    // a host that lost its color keeps its chip and has no stripe
    await wrapper.setProps({ state: onRemote({ ...lab, authority: { kind: 'ssh', key: 'ssh+h2', hostId: 'h2', name: 'lab' } }) });
    expect(stripes()).toEqual([]);
    expect(chips().map((element) => element.dataset.tone)).toEqual([undefined]);
    // a project with no host has neither
    await wrapper.setProps({ state: STATE });
    expect([...stripes(), ...chips()]).toEqual([]);
  });

  it('shows no stripe for a local project or a host without a color; the uncolored host keeps its chip, untinted', async () => {
    const wrapper = track(mount(TitleBar, { props: { api: fakeShellApi(), state: STATE }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] } }));
    expect(wrapper.find('[data-testid="title-bar-stripe"]').exists()).toBe(false);
    expect(wrapper.find('[data-testid="title-bar-host"]').exists()).toBe(false);
    await wrapper.setProps({ state: onRemote(remote('prod-1')) });
    expect(wrapper.find('[data-testid="title-bar-stripe"]').exists()).toBe(false);
    const name = wrapper.get('[data-testid="title-bar-host-name"]');
    expect(name.text()).toBe('prod-1');
    expect(name.classes().some((name) => name.startsWith('d-tone-'))).toBe(false);
  });
});

describe('title bar host chip', () => {
  it('is a button named by the host\'s state that opens its card under itself, and shows it expanded meanwhile', async () => {
    const api = fakeShellApi();
    let closeCard!: () => void;
    vi.mocked(api.showHostCard).mockImplementation(() => new Promise<void>((resolve) => (closeCard = resolve)));
    const latency = { latencyMs: 38, slow: false, history: [38], measurements: 1 };
    const state: ShellState = { ...onRemote(remote('prod-1', 'danger')), hosts: [{ hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', color: 'danger', connection: 'connected', signInNeeded: false, latency }] };
    const wrapper = track(mount(TitleBar, { props: { api, state }, global: { provide: PAGE_PROVIDE, plugins: [shellI18n] }, attachTo: document.body }));
    const chip = wrapper.get<HTMLButtonElement>('button[data-testid="title-bar-host"]');
    expect(chip.attributes('aria-haspopup')).toBe('dialog');
    expect(chip.attributes('aria-expanded')).toBe('false');
    expect(chip.get('[data-testid="host-status-dot"]').attributes('aria-label')).toBe('prod-1 · 38 ms');
    expect(chip.get('[data-testid="title-bar-host-name"]').attributes('aria-hidden')).toBe('true');
    chip.element.getBoundingClientRect = () => ({ left: 120, top: 6, width: 90, height: 28, right: 210, bottom: 34, x: 120, y: 6, toJSON: () => ({}) });
    await chip.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledWith('h1', { x: 120, y: 6, width: 90, height: 28 });
    expect(chip.attributes('aria-expanded')).toBe('true');
    // a second click while the card is up opens no second one
    await chip.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledTimes(1);
    closeCard();
    await flushPromises();
    expect(chip.attributes('aria-expanded')).toBe('false');
  });
});

describe('host details from the rail and the project header', () => {
  const HOST = { hostId: 'h1', kind: 'ssh', authorityKey: 'ssh+h1', name: 'prod-1', connection: 'connected', signInNeeded: false } as const;
  const mountRail = (api: ReturnType<typeof fakeShellApi>, view: 'flat' | 'grouped'): VueWrapper => track(mount(ProjectRail, {
    props: { api, projects: [remote('prod-1')], selectedKey: undefined, hosts: [HOST], view, groups: { order: ['ssh+h1'], collapsed: [] }, platform: 'win32', wslReopens: createWslReopens(api) },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    attachTo: document.body,
  }));
  const mountHeader = (api: ReturnType<typeof fakeShellApi>, project: ShellProject = remote('prod-1')): VueWrapper => track(mount(ProjectHeader, {
    props: { api, project, host: HOST, projectKey: project.key, newChatShortcut: 'Ctrl+N' },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    attachTo: document.body,
  }));
  // the header's badge, or the cap's dot
  const mountTarget = (api: ReturnType<typeof fakeShellApi>, place: 'header' | 'cap'): { wrapper: VueWrapper; selector: string } => (place === 'header'
    ? { wrapper: mountHeader(api), selector: '[data-testid="host-badge"]' }
    : { wrapper: mountRail(api, 'grouped'), selector: '[data-testid="project-group-host-details"]' });

  const RECT = { x: 160, y: 72, width: 64, height: 18 };
  // the element the card should hang from, at RECT, where the row around it is elsewhere
  const placeAt = (element: Element): void => {
    element.getBoundingClientRect = () => ({ left: RECT.x, top: RECT.y, width: RECT.width, height: RECT.height, right: RECT.x + RECT.width, bottom: RECT.y + RECT.height, x: RECT.x, y: RECT.y, toJSON: () => ({}) });
  };

  it('opens the host\'s card under the project header\'s badge, a button named for it', async () => {
    const api = fakeShellApi();
    const badge = mountHeader(api).get('[data-testid="host-badge"]');
    expect([badge.element.tagName, badge.attributes('aria-label')]).toEqual(['BUTTON', 'Details for prod-1']);
    placeAt(badge.element);
    await badge.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledWith('h1', RECT);
  });

  it('makes the header\'s host badge itself the button, a mark that acts, under no rule that resizes its status dot', () => {
    const badge = mountHeader(fakeShellApi()).get('[data-testid="host-badge"]');
    expect([badge.attributes('type'), badge.attributes('data-trusted-mark'), badge.attributes('data-mark-action')]).toEqual(['button', '', '']);
    // shadcn's Button sizes every svg under it, which draws the 10px dot at 16px past the badge's edge
    expect(badge.get('[data-testid="host-status-dot"]').element.closest('[class*="[&_svg]:size-"]')).toBeNull();
  });

  it('opens it from a cap\'s dot without folding the group', async () => {
    const api = fakeShellApi();
    const wrapper = mountRail(api, 'grouped');
    const dot = wrapper.get('[data-testid="project-group-host-details"]');
    placeAt(dot.element);
    await dot.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledWith('h1', RECT);
    expect(api.setProjectGroupCollapsed).not.toHaveBeenCalled();
  });

  it.each(['header', 'cap'] as const)('asks main once for a double click on the %s, and again once the card closed', async (place) => {
    const api = fakeShellApi();
    let closeCard!: () => void;
    vi.mocked(api.showHostCard).mockImplementation(() => new Promise<void>((resolve) => (closeCard = resolve)));
    const { wrapper, selector } = mountTarget(api, place);
    const target = wrapper.get(selector);
    await target.trigger('click');
    await target.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledTimes(1);
    closeCard();
    await flushPromises();
    await target.trigger('click');
    expect(api.showHostCard).toHaveBeenCalledTimes(2);
  });

  it('logs a refused card request rather than leave it unhandled, and opens the next one', async () => {
    const api = fakeShellApi();
    const error = new Error('Malformed host card request');
    vi.mocked(api.showHostCard).mockRejectedValueOnce(error);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const wrapper = mountHeader(api);
    await wrapper.get('[data-testid="host-badge"]').trigger('click');
    await flushPromises();
    expect(logged).toHaveBeenCalledWith('[projects] opening the host card failed', error);
    await wrapper.get('[data-testid="host-badge"]').trigger('click');
    expect(api.showHostCard).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });

  it('shows a host with no saved record as a plain badge, which opens no card', async () => {
    const api = fakeShellApi();
    const loopback: ShellProject = { ...remote('Local daemon'), key: 'loopback|/srv/api', authority: { kind: 'loopback', key: 'loopback', name: 'Local daemon' } };
    const badge = mountHeader(api, loopback).get('[data-testid="host-badge"]');
    expect(badge.element.tagName).toBe('SPAN');
    await badge.trigger('click');
    expect(api.showHostCard).not.toHaveBeenCalled();
  });

  it.each(['flat', 'grouped'] as const)('offers Details for the host in the %s view\'s menu, the keyboard\'s way to the card, hung from the avatar or cap', async (view) => {
    const api = fakeShellApi();
    vi.mocked(api.requestOverlay).mockResolvedValue({ kind: 'menu', itemId: 'hostDetails' });
    const wrapper = mountRail(api, view);
    const target = wrapper.get(view === 'flat' ? '[data-project-key="ssh+h1|/srv/api"]' : '[data-testid="project-group-header"]');
    placeAt(target.element);
    await target.trigger('contextmenu', { clientX: 5, clientY: 5 });
    await flushPromises();
    const menu = vi.mocked(api.requestOverlay).mock.calls[0]![0];
    expect(menu.kind === 'menu' && menu.items.find((item) => item.kind === 'item' && item.id === 'hostDetails')).toMatchObject({ label: 'Details for prod-1', icon: 'server' });
    expect(api.showHostCard).toHaveBeenCalledWith('h1', RECT);
  });
});

describe('host badge tone', () => {
  const mountHeader = (project: ShellProject): VueWrapper => track(mount(ProjectHeader, {
    props: { api: fakeShellApi(), project, projectKey: project.key, newChatShortcut: 'Ctrl+N' },
    global: { provide: PAGE_PROVIDE, plugins: [shellI18n] },
    attachTo: document.body,
  }));

  it('tints the project header\'s host badge with the host\'s tone, and keeps an uncolored host muted', () => {
    expect(mountHeader(remote('prod-1', 'danger')).get('[data-testid="host-badge"]').classes()).toContain('d-hue-red');
    const plain = mountHeader(remote('lab')).get('[data-testid="host-badge"]').classes();
    expect(plain).toContain('d-tone-muted');
    expect(plain.some((name) => name === 'd-hue-red')).toBe(false);
  });
});

describe('git credential consent', () => {
  const request = { kind: 'gitCredentialConsent' as const, hostName: 'prod-1', hostColor: 'danger' as const, credentialHost: 'github.com', targetHelper: false };
  const mountConsent = async (overrides: Partial<typeof request> = {}): Promise<VueWrapper> => {
    const wrapper = track(mount(GitConsentDialog, { props: { request: { ...request, ...overrides } }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await flushPromises();
    return wrapper;
  };
  const dialog = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="git-consent"]')!;

  it('names both hosts, the target in its safety color, and focuses Deny first', async () => {
    await mountConsent();
    expect(dialog().getAttribute('role')).toBe('alertdialog');
    expect(document.getElementById(dialog().getAttribute('aria-labelledby')!)!.textContent?.trim()).toBe('prod-1 wants to use your saved credentials for github.com');
    const host = dialog().querySelector<HTMLElement>('[data-testid="git-consent-host"]')!;
    expect(host.dataset.tone).toBe('danger');
    expect(host.classList.contains('d-hue-red')).toBe(true);
    expect(dialog().textContent).toContain('github.com');
    expect([...dialog().querySelectorAll('button')].map((button) => button.textContent?.trim())).toEqual(['Deny', 'Always for prod-1', 'Allow once']);
    expect(document.activeElement?.textContent?.trim()).toBe('Deny');
    expect(dialog().querySelector('[data-testid="git-consent-helper-warning"]')).toBeNull();
  });

  it('warns when the target has a credential helper of its own', async () => {
    await mountConsent({ targetHelper: true });
    expect(dialog().querySelector('[data-testid="git-consent-helper-warning"]')!.textContent).toContain('prod-1 has a git credential helper of its own, so git will also save this credential on prod-1.');
  });

  it.each([['Allow once', 'once'], ['Always for prod-1', 'always'], ['Deny', 'deny']] as const)('answers %s as %s', async (label, choice) => {
    const wrapper = await mountConsent();
    [...dialog().querySelectorAll<HTMLElement>('button')].find((button) => button.textContent?.trim() === label)!.click();
    expect(wrapper.emitted('answer')).toEqual([[{ kind: 'gitCredentialConsent', choice }]]);
  });

  it('denies on Escape', async () => {
    const wrapper = await mountConsent();
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(wrapper.emitted('answer')).toEqual([[{ kind: 'gitCredentialConsent', choice: 'deny' }]]);
  });
});

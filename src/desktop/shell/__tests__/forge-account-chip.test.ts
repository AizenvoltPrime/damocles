// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import AccountChip from '../forge/AccountChip.vue';
import ContextMenu from '../overlay/components/ContextMenu.vue';
import { checkFailedNotice, chipServers } from '../forge/repo-accounts';
import { applyShellLocale, shellI18n } from '../i18n';
import type { DamoclesShellApi } from '../../preload/shell-channels';
import type { OverlayAnswer, OverlayMenuItem, OverlayRequest } from '../../preload/overlay-channels';
import type { RepoAccountOption, RepoAccountsView, RepoServerAccounts } from '../../../shared/forge/bindings';

const mounted: VueWrapper[] = [];

beforeEach(async () => {
  await applyShellLocale('en');
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  document.body.innerHTML = '';
});

// sample data
const ASTEF: RepoAccountOption = { id: 'indigital|1', login: 'astefanopoulos', name: 'Alexios Stefanopoulos', needsSignIn: false, canPush: true };
const ADMIN: RepoAccountOption = { id: 'indigital|2', login: 'astef-admin', name: 'Admin account', needsSignIn: false, canPush: true };
const ALEXIOS: RepoAccountOption = { id: 'gitlab.com|1', login: 'alexios-s', name: 'Alexios S.', needsSignIn: false, canPush: true };
const WORK: RepoAccountOption = { id: 'gitlab.com|2', login: 'work-alexios', name: 'Alexios at Indigital', needsSignIn: false, canPush: false };

type Settled = Extract<RepoServerAccounts, { account: RepoAccountOption }>;
const INDIGITAL: Settled = { serverId: 'indigital', server: 'gitlab.indigital.gr', kind: 'gitlab', remotes: ['origin'], isPush: true, repoPath: 'grp/damocles', state: 'auto', how: 'onlyAccount', account: ASTEF, accounts: [ASTEF, ADMIN] };
const GITLAB: Settled = { serverId: 'gitlab.com', server: 'gitlab.com', kind: 'gitlab', remotes: ['upstream'], isPush: false, repoPath: 'alexios-s/damocles', state: 'chosen', how: 'bound', account: ALEXIOS, accounts: [ALEXIOS, WORK] };

// a server with no resolved account
const unresolved = ({ account: _account, how: _how, ...server }: Settled, state: Exclude<RepoServerAccounts['state'], Settled['state']>): RepoServerAccounts => ({ ...server, state });

interface Run {
  readonly wrapper: VueWrapper;
  readonly requests: OverlayRequest[];
  readonly forge: { chooseAccount: ReturnType<typeof vi.fn>; openAccounts: ReturnType<typeof vi.fn> };
}

function mountChip(servers: readonly RepoServerAccounts[], options: { answer?: OverlayAnswer; saved?: boolean } = {}): Run {
  const requests: OverlayRequest[] = [];
  const forge = {
    repoAccounts: vi.fn(),
    chooseAccount: vi.fn(async () => options.saved ?? true),
    openAccounts: vi.fn(async () => undefined),
    onChanged: vi.fn(() => () => undefined),
  };
  const api = {
    forge,
    requestOverlay: vi.fn(async (request: OverlayRequest) => {
      requests.push(request);
      return options.answer ?? { kind: 'dismissed' };
    }),
  } as unknown as DamoclesShellApi;
  const view: RepoAccountsView = { projectKey: 'C:/work/damocles', project: 'damocles', servers };
  const wrapper = mount(AccountChip, {
    props: { api, repoId: 'repo-1', view, servers },
    global: { plugins: [shellI18n] },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  return { wrapper, requests, forge };
}

const chip = (): HTMLElement => document.querySelector<HTMLElement>('[data-testid="forge-account-chip"]')!;
// happy-dom runs no container query: a part that folds below 22rem of sidebar is data-fold="wide", its stand-in "short"
const FOLDS_AWAY = '@max-[22rem]/sb:hidden';
const parts = (): HTMLElement[] => [...document.querySelector('[data-testid="forge-account-chip-label"]')!.children] as HTMLElement[];
const words = (shown: (part: HTMLElement) => boolean): string => parts().filter(shown).map((part) => part.textContent!.trim()).filter(Boolean).join(' ');
// the label's parts, which the flex gap sets apart on screen, in a wide sidebar and below 22rem
const label = (): string => words((part) => part.dataset['fold'] !== 'short');
const narrowLabel = (): string => words((part) => part.dataset['fold'] !== 'wide');
const host = (): string | undefined => document.querySelector<HTMLElement>('[data-testid="forge-account-chip-host"]')?.dataset['host'];
type Item = Extract<OverlayMenuItem, { kind: 'item' }>;
const menuOf = (run: Run): Extract<OverlayRequest, { kind: 'menu' }> => run.requests[0] as Extract<OverlayRequest, { kind: 'menu' }>;

describe('AccountChip', () => {
  it('names every server and its repository in the contract words, shows the push server\'s avatar with its host glyph, the login and +N', () => {
    mountChip([INDIGITAL, GITLAB]);
    expect(chip().getAttribute('aria-label')).toBe('Accounts: astefanopoulos on gitlab.indigital.gr, chosen automatically, grp/damocles; alexios-s on gitlab.com, chosen by you, alexios-s/damocles');
    expect(chip().getAttribute('title')).toBe('astefanopoulos on gitlab.indigital.gr, chosen automatically, grp/damocles\nalexios-s on gitlab.com, chosen by you, alexios-s/damocles');
    expect(chip().getAttribute('aria-haspopup')).toBe('menu');
    expect(label()).toBe('A astefanopoulos +1');
    expect(host()).toBe('gitlab');
    expect(chip().querySelector('[data-forge-mark="gitlab"]')).not.toBeNull();
  });

  it('folds the login and +N below 22rem of sidebar, leaving the avatar, while its name and title keep them', () => {
    mountChip([INDIGITAL, GITLAB]);
    expect(narrowLabel()).toBe('A');
    for (const part of parts().filter((each) => each.dataset['fold'] === 'wide')) expect(part.className).toContain(FOLDS_AWAY);
    expect(chip().getAttribute('aria-label')).toContain('astefanopoulos on gitlab.indigital.gr');
    expect(chip().className).toContain('shrink-0');
  });

  it('shows Choose account in the warning tone when nothing resolved, which keeps its first word below 22rem', () => {
    mountChip([unresolved(GITLAB, 'choose')]);
    expect(label()).toBe('Choose account');
    expect(narrowLabel()).toBe('Choose');
    expect(parts().find((part) => part.dataset['fold'] === 'short')!.className).toContain('@max-[22rem]/sb:inline');
    expect(host()).toBe('gitlab');
    expect(chip().className).toContain('--d-warning');
    expect(chip().getAttribute('aria-label')).toBe('Accounts: gitlab.com, no account chosen, alexios-s/damocles');
  });

  it('shows Sign in again in the warning tone, which keeps Sign in below 22rem', () => {
    mountChip([{ ...INDIGITAL, state: 'signInAgain', account: { ...ADMIN, needsSignIn: true } }]);
    expect(label()).toBe('A astef-admin Sign in again');
    expect(narrowLabel()).toBe('A Sign in');
    // below 22rem a glyph, not color alone, tells it from the muted Sign in of a server with no account
    const again = chip().querySelector<HTMLElement>('[data-testid="forge-account-chip-again"]')!;
    expect(again.dataset['fold']).toBe('short');
    expect(again.getAttribute('class')).toContain('@max-[22rem]/sb:inline');
    expect(chip().className).toContain('--d-warning');
    expect(chip().getAttribute('aria-label')).toBe('Accounts: astef-admin on gitlab.indigital.gr, sign in again, grp/damocles');
  });

  it("shows Git's own credentials as the host glyph and a key", () => {
    mountChip([{ ...unresolved(INDIGITAL, 'ownCredentials'), kind: 'github' }]);
    expect(label()).toBe('');
    expect(host()).toBe('github');
    expect(chip().querySelector('[data-testid="forge-account-chip-key"]')).not.toBeNull();
    expect(chip().getAttribute('aria-label')).toBe("Accounts: gitlab.indigital.gr, Git's own credentials, grp/damocles");
  });

  it('shows a muted Sign in for a server with no account, named for the sign-in', () => {
    mountChip([{ ...unresolved(GITLAB, 'signIn'), server: 'github.com', serverId: 'github.com', kind: 'github', accounts: [] }]);
    expect(label()).toBe('Sign in');
    expect(host()).toBe('github');
    expect(chip().querySelector('[data-testid="forge-account-chip-again"]')).toBeNull();
    expect(chip().className).not.toContain('--d-warning');
    expect(chip().getAttribute('aria-label')).toBe('Sign in to github.com, alexios-s/damocles');
    expect(chip().getAttribute('title')).toBe("No github.com account. Git's own credentials answer.\nalexios-s/damocles");
  });

  it('opens one submenu per server when there are several, with radio items, avatars and hints', async () => {
    const run = mountChip([INDIGITAL, GITLAB]);
    chip().click();
    await flushPromises();
    const menu = menuOf(run);
    expect(menu.label).toBe('Accounts for damocles');
    expect(menu.caption).toBe('damocles · 2 servers');
    const submenus = menu.items.filter((item) => item.kind === 'submenu');
    expect(submenus.map((item) => item.label)).toEqual(['gitlab.indigital.gr', 'gitlab.com']);
    const indigital = submenus[0]!;
    expect(indigital.kind === 'submenu' && indigital.hint).toBe('astefanopoulos · chosen automatically');
    const radios = (indigital.kind === 'submenu' ? indigital.items : []).filter((item): item is Item => item.kind === 'item');
    expect(radios.map((item) => [item.label, item.checked, item.radio])).toEqual([
      ['astefanopoulos', true, true],
      ['astef-admin', false, true],
      ["Use Git's own credentials", false, true],
      ['Sign in to gitlab.indigital.gr…', undefined, undefined],
    ]);
    expect(radios[0]!.hint).toBe('Chosen automatically · can push');
    expect(radios[0]!.avatar).toEqual({ login: 'astefanopoulos' });
    const leaves = menu.items.filter((item): item is Item => item.kind === 'item').map((item) => item.label);
    expect(leaves).toEqual(['Sign in…', 'Open Git hosting settings']);
  });

  it('binds the picked account and announces it politely', async () => {
    const run = mountChip([INDIGITAL, GITLAB], { answer: { kind: 'menu', itemId: 'pick:0:1' } });
    chip().click();
    await flushPromises();
    expect(run.forge.chooseAccount).toHaveBeenCalledWith('repo-1', 'indigital', ADMIN.id);
    expect(run.wrapper.emitted('announce')).toEqual([['damocles now uses astef-admin on gitlab.indigital.gr.', false]]);
  });

  it("binds Git's own credentials as null, and alerts when main does not save", async () => {
    const run = mountChip([GITLAB], { answer: { kind: 'menu', itemId: 'own:0' }, saved: false });
    chip().click();
    await flushPromises();
    expect(run.forge.chooseAccount).toHaveBeenCalledWith('repo-1', 'gitlab.com', null);
    expect(run.wrapper.emitted('announce')).toEqual([['Damocles could not save this choice. Try again.', true]]);
  });

  it('opens Settings › Models & accounts › Git hosting at the server with its sign-in panel for Sign in to <server>…', async () => {
    const run = mountChip([GITLAB], { answer: { kind: 'menu', itemId: 'signIn:0' } });
    chip().click();
    await flushPromises();
    const menu = menuOf(run);
    expect(menu.caption).toBe('damocles · gitlab.com');
    expect(menu.items.filter((item): item is Item => item.kind === 'item').map((item) => item.label)).toEqual(['alexios-s', 'work-alexios', "Use Git's own credentials", 'Sign in to gitlab.com…', 'Open Git hosting settings']);
    expect(run.forge.openAccounts).toHaveBeenCalledWith({ serverId: 'gitlab.com', signIn: true });
  });

  it("leads the Sign in chip's menu with signing in, then Git's own credentials that hides the chip, then the settings", async () => {
    const run = mountChip([{ ...unresolved(GITLAB, 'signIn'), server: 'github.com', serverId: 'github.com', kind: 'github', accounts: [] }]);
    chip().click();
    await flushPromises();
    expect(menuOf(run).items.map((item) => (item.kind === 'separator' ? '-' : `${item.label}${item.kind === 'item' && item.hint ? ` (${item.hint})` : ''}`))).toEqual([
      'Sign in to github.com…',
      "Use Git's own credentials (Hides this for the project)",
      '-',
      'Open Git hosting settings',
    ]);
  });

  it('opens its menu from the keyboard with ArrowDown', async () => {
    const run = mountChip([GITLAB]);
    chip().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await flushPromises();
    expect(run.requests).toHaveLength(1);
  });

  it('words the check-failure notice by what push uses meanwhile, and shows none for Git\'s own credentials or an account that must sign in again', () => {
    const t = shellI18n.global.t as (key: string, values: Record<string, unknown>) => string;
    expect(checkFailedNotice({ ...GITLAB, checkFailed: true }, t)).toBe('Damocles could not reach gitlab.com to check your accounts. Push still uses the account you chose.');
    expect(checkFailedNotice({ ...INDIGITAL, checkFailed: true }, t)).toBe('Damocles could not reach gitlab.indigital.gr to check your accounts. Push still uses astefanopoulos.');
    expect(checkFailedNotice({ ...unresolved(GITLAB, 'choose'), checkFailed: true }, t)).toBe('Damocles could not reach gitlab.com to check which of your accounts can push here.');
    expect(checkFailedNotice({ ...unresolved(GITLAB, 'ownCredentials'), checkFailed: true }, t)).toBeUndefined();
    expect(checkFailedNotice({ ...INDIGITAL, how: 'access', state: 'signInAgain', account: { ...ASTEF, needsSignIn: true }, checkFailed: true }, t)).toBeUndefined();
    expect(checkFailedNotice(GITLAB, t)).toBeUndefined();
  });

  it("shows no chip for a project whose only server was sent to Git's own credentials without an account there", () => {
    expect(chipServers({ projectKey: 'k', project: 'website', servers: [{ ...unresolved(GITLAB, 'ownCredentials'), accounts: [] }] })).toEqual([]);
    expect(chipServers({ projectKey: 'k', project: 'p', servers: [] })).toEqual([]);
    expect(chipServers(null)).toEqual([]);
    expect(chipServers({ projectKey: 'k', project: 'p', servers: [INDIGITAL] })).toHaveLength(1);
  });

  it("leaves out a server sent to Git's own credentials without an account there, while the project's other servers show", () => {
    const hidden: RepoServerAccounts = { ...unresolved(GITLAB, 'ownCredentials'), server: 'github.com', serverId: 'github.com', kind: 'github', accounts: [] };
    const servers = chipServers({ projectKey: 'k', project: 'damocles', servers: [hidden, INDIGITAL, GITLAB] });
    expect(servers.map((server) => server.serverId)).toEqual(['indigital', 'gitlab.com']);
    mountChip(servers);
    expect(chip().getAttribute('aria-label')).not.toContain('github.com');
    expect(label()).toBe('A astefanopoulos +1');
  });

  it('says SSO required or not approved by the organization for an account its organization refused', async () => {
    const { canPush: _astefPush, ...astef } = ASTEF;
    const { canPush: _adminPush, ...admin } = ADMIN;
    const run = mountChip([{ ...unresolved(INDIGITAL, 'choose'), accounts: [{ ...astef, ssoRequired: true }, { ...admin, appNotApproved: true }] }]);
    chip().click();
    await flushPromises();
    const accounts = menuOf(run).items.filter((item): item is Item => item.kind === 'item' && item.avatar !== undefined);
    expect(accounts.map((item) => item.hint)).toEqual(['Alexios Stefanopoulos · SSO required', 'Admin account · not approved by the organization']);
  });

  it('lines every label up in its menu: an icon sits in a slot of the avatar\'s size beside the account rows', async () => {
    const run = mountChip([GITLAB]);
    chip().click();
    await flushPromises();
    const menu = mount(ContextMenu, { props: { request: menuOf(run) }, global: { plugins: [shellI18n] }, attachTo: document.body });
    const leads = menu.findAll('[data-menu-item]').map((row) => row.element.firstElementChild!);
    expect(leads).toHaveLength(5);
    expect(leads.filter((lead) => lead.hasAttribute('data-menu-icon'))).toHaveLength(3);
    // ForgeAvatar's item size: every leading slot is as wide, so every label starts at the same edge
    expect(leads.map((lead) => lead.classList.contains('size-5'))).toEqual([true, true, true, true, true]);
    menu.unmount();
    const plain = mount(ContextMenu, { props: { request: { kind: 'menu', label: 'Plain', anchor: { x: 0, y: 0, width: 0, height: 0 }, items: [{ kind: 'item', id: 'a', label: 'With icon', icon: 'settings' }, { kind: 'item', id: 'b', label: 'Without' }] } }, global: { plugins: [shellI18n] }, attachTo: document.body });
    mounted.push(plain);
    expect(plain.findAll('[data-menu-icon]').map((slot) => slot.classes())).toEqual([
      expect.arrayContaining(['size-3.25']),
      expect.arrayContaining(['size-3.25']),
    ]);
  });
});

describe('AccountChip: a state change', () => {
  it('swaps the label to the new state', async () => {
    const run = mountChip([unresolved(GITLAB, 'choose')]);
    expect(label()).toBe('Choose account');
    const signIn = [{ ...unresolved(GITLAB, 'signIn'), accounts: [] }];
    await run.wrapper.setProps({ servers: signIn, view: { projectKey: 'C:/work/damocles', project: 'damocles', servers: signIn } });
    await vi.waitFor(() => expect(label()).toBe('Sign in'));
  });
});

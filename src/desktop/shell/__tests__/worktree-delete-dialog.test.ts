// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createPinia } from 'pinia';
import type { OverlayAnswer, WorktreeDialogRequest } from '../../preload/overlay-channels';
import OverlayApp from '../overlay/OverlayApp.vue';
import WorktreeDialog from '../overlay/components/WorktreeDialog.vue';
import { createOverlaySettingsBridge } from '../overlay/settings/overlay-bridge';
import { applyShellLocale, shellI18n } from '../i18n';
import { FakeResizeObserver, fakeOverlayApi, type FakeOverlayApi } from './fakes';

const mounted: VueWrapper[] = [];

beforeEach(async () => {
  await applyShellLocale('en');
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })));
});

afterEach(() => {
  for (const wrapper of mounted.splice(0)) wrapper.unmount();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

// happy-dom computes no transition durations, so Vue ends an enter or leave on the second animation frame after it starts.
async function frames(): Promise<void> {
  for (let i = 0; i < 2; i++) {
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await flushPromises();
  }
}

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const get = (selector: string): HTMLElement => {
  const element = q(selector);
  if (!element) throw new Error(`no element matches ${selector}`);
  return element;
};
const click = async (selector: string): Promise<void> => {
  get(selector).click();
  await frames();
};
const lastAnswer = (api: FakeOverlayApi): OverlayAnswer | undefined => (vi.mocked(api.answer).mock.calls.at(-1)?.[1] as OverlayAnswer | undefined);

const DELETE: Extract<WorktreeDialogRequest, { dialog: 'delete' }> = {
  kind: 'worktreeDialog',
  dialog: 'delete',
  path: '/w/.damocles/worktrees/alpha/a1b2c3d4',
  branch: 'damocles/fix-login',
  uncommitted: [],
  submoduleChanges: [],
  unmergedCommits: [],
  deleteBranchDefault: true,
  deleteBranchLocked: false,
  chats: ['Fix login', '', 'Write tests'],
  moreChats: 2,
  artifactCount: 3,
  busy: false,
};

async function ask(request: WorktreeDialogRequest): Promise<{ wrapper: VueWrapper; api: FakeOverlayApi }> {
  const api = fakeOverlayApi();
  const wrapper = mount(OverlayApp, {
    props: { api, settingsBridge: createOverlaySettingsBridge(api) },
    global: { plugins: [shellI18n, createPinia()], stubs: { transition: false, 'transition-group': false } },
    attachTo: document.body,
  });
  mounted.push(wrapper);
  api.request('d1', request);
  await flushPromises();
  await wrapper.vm.$nextTick();
  await frames();
  return { wrapper, api };
}

async function answered(wrapper: VueWrapper, api: FakeOverlayApi): Promise<OverlayAnswer | undefined> {
  await flushPromises();
  await wrapper.vm.$nextTick();
  await frames();
  return lastAnswer(api);
}

const checked = (selector: string): string | null => get(selector).getAttribute('aria-checked');

describe('Delete worktree with its chats', () => {
  it('names the worktree, lists its chats with "and N more", and keeps them unless the user picks otherwise', async () => {
    const { wrapper, api } = await ask(DELETE);
    const dialog = get('[role="alertdialog"]');
    expect(dialog.textContent).toContain('Delete worktree damocles/fix-login?');
    expect(get('[data-testid="worktree-dialog-chats-choice"] legend').textContent?.trim()).toBe('Its 5 chats');
    expect(checked('[data-testid="worktree-dialog-keep-chats"]')).toBe('true');
    expect(checked('[data-testid="worktree-dialog-delete-chats"]')).toBe('false');
    expect(get('[data-testid="worktree-dialog-delete-artifacts"]').hasAttribute('disabled')).toBe(true);
    expect(dialog.textContent).toContain('Also delete their 3 artifacts');
    const titles = [...document.querySelectorAll('[data-testid="worktree-dialog-chats"] li')].map((row) => row.textContent?.trim());
    expect(titles).toEqual(['Fix login', 'New chat', 'Write tests', 'and 2 more']);
    expect(q('[data-testid="worktree-dialog-busy"]')).toBeNull();
    await click('[data-testid="worktree-dialog-delete"]');
    expect(await answered(wrapper, api)).toEqual({ kind: 'worktreeDialog', dialog: 'delete', choice: 'delete', deleteBranch: true, deleteChats: false, deleteArtifacts: false });
  });

  it('deletes the chats once picked, and their artifacts only when also ticked', async () => {
    const { wrapper, api } = await ask(DELETE);
    await click('[data-testid="worktree-dialog-delete-chats"]');
    expect(checked('[data-testid="worktree-dialog-delete-chats"]')).toBe('true');
    expect(get('[data-testid="worktree-dialog-delete-artifacts"]').hasAttribute('disabled')).toBe(false);
    expect(checked('[data-testid="worktree-dialog-delete-artifacts"]')).toBe('false');
    await click('[data-testid="worktree-dialog-delete-artifacts"]');
    await click('[data-testid="worktree-dialog-delete"]');
    expect(await answered(wrapper, api)).toEqual({ kind: 'worktreeDialog', dialog: 'delete', choice: 'delete', deleteBranch: true, deleteChats: true, deleteArtifacts: true });

    const again = await ask(DELETE);
    await click('[data-testid="worktree-dialog-delete-chats"]');
    await click('[data-testid="worktree-dialog-delete"]');
    expect(await answered(again.wrapper, again.api)).toEqual({ kind: 'worktreeDialog', dialog: 'delete', choice: 'delete', deleteBranch: true, deleteChats: true, deleteArtifacts: false });
  });

  it('drops the artifacts tick when the user goes back to Keep, so Delete starts unticked again, and a cancel deletes no chat', async () => {
    const { wrapper, api } = await ask(DELETE);
    await click('[data-testid="worktree-dialog-delete-chats"]');
    await click('[data-testid="worktree-dialog-delete-artifacts"]');
    await click('[data-testid="worktree-dialog-keep-chats"]');
    expect(get('[data-testid="worktree-dialog-delete-artifacts"]').hasAttribute('disabled')).toBe(true);
    expect(checked('[data-testid="worktree-dialog-delete-artifacts"]')).toBe('false');
    await click('[data-testid="worktree-dialog-delete-chats"]');
    expect(checked('[data-testid="worktree-dialog-delete-artifacts"]')).toBe('false');
    await click('[data-testid="worktree-dialog-keep-chats"]');
    await click('[data-testid="worktree-dialog-delete"]');
    expect(await answered(wrapper, api)).toMatchObject({ deleteChats: false, deleteArtifacts: false });

    const cancelled = await ask(DELETE);
    await click('[data-testid="worktree-dialog-delete-chats"]');
    await click('[data-testid="worktree-dialog-cancel"]');
    expect(await answered(cancelled.wrapper, cancelled.api)).toEqual({ kind: 'worktreeDialog', dialog: 'delete', choice: 'cancel', deleteBranch: true, deleteChats: false, deleteArtifacts: false });
  });

  it('names each chats choice by its title and describes it by its detail, in a group named by its legend', async () => {
    await ask(DELETE);
    const group = get('[data-testid="worktree-dialog-chats-choice"] [role="radiogroup"]');
    expect(document.getElementById(group.getAttribute('aria-labelledby') ?? '')?.textContent?.trim()).toBe('Its 5 chats');
    const text = (ids: string | null): string | undefined => document.getElementById(ids ?? '')?.textContent?.trim();
    const keep = get('[data-testid="worktree-dialog-keep-chats"]');
    expect(text(keep.getAttribute('aria-labelledby'))).toBe('Keep its chats as read-only history');
    expect(text(keep.getAttribute('aria-describedby'))).toBe('They move under Project folder, marked “Worktree deleted”.');
    const remove = get('[data-testid="worktree-dialog-delete-chats"]');
    expect(text(remove.getAttribute('aria-labelledby'))).toBe('Delete its chats too');
  });

  // the busy flag is a snapshot from when the dialog opened, and Delete refuses at its hold if a chat still works
  it('warns while a chat of it worked when the dialog opened, and has no artifacts box without artifacts', async () => {
    await ask({ ...DELETE, busy: true, artifactCount: 0, chats: ['Fix login'], moreChats: 0 });
    expect(get('[data-testid="worktree-dialog-busy"]').textContent?.trim()).toBe('A chat in it was running or waiting on you when this opened. If one still is when you delete, the worktree is not deleted.');
    expect(get('[data-testid="worktree-dialog-delete"]').hasAttribute('disabled')).toBe(false);
    expect(get('[data-testid="worktree-dialog-chats-choice"] legend').textContent?.trim()).toBe('Its chat');
    expect(q('[data-testid="worktree-dialog-delete-artifacts"]')).toBeNull();
    expect(q('[data-testid="worktree-dialog-more-chats"]')).toBeNull();
  });

  it('offers no choice and no list for a worktree with no chats', async () => {
    const { wrapper, api } = await ask({ ...DELETE, chats: [], moreChats: 0, artifactCount: 0 });
    expect(q('[data-testid="worktree-dialog-chats-choice"]')).toBeNull();
    expect(q('[data-testid="worktree-dialog-chats"]')).toBeNull();
    expect(q('fieldset')).toBeNull();
    await click('[data-testid="worktree-dialog-delete"]');
    expect(await answered(wrapper, api)).toEqual({ kind: 'worktreeDialog', dialog: 'delete', choice: 'delete', deleteBranch: true, deleteChats: false, deleteArtifacts: false });
  });

  // main sends a merged branch with no unmerged commits and its branch ticked (worktree-controller.test.ts)
  it('says how a merged branch landed, and shows the commits and the branch tick as main sends them, keeping the chats', async () => {
    const unmerged = await ask({ ...DELETE, unmergedCommits: [{ hash: 'b'.repeat(40), subject: 'Fix the login' }], deleteBranchDefault: false });
    expect(q('[data-testid="worktree-dialog-merged"]')).toBeNull();
    expect(get('[data-testid="worktree-dialog-commits"]').textContent).toContain('Fix the login');
    expect(checked('[data-testid="worktree-dialog-delete-branch"]')).toBe('false');
    unmerged.wrapper.unmount();
    mounted.splice(mounted.indexOf(unmerged.wrapper), 1);
    document.body.innerHTML = '';
    const cases = [
      [{ into: 'main', via: 'merge' }, 'Merged into main'],
      [{ into: 'main', via: 'pullRequest', change: { kind: 'pullRequest', number: 12 } }, 'Merged into main through #12'],
      [{ into: 'main', via: 'pullRequest', change: { kind: 'mergeRequest', number: 7 } }, 'Merged into main through !7'],
      [{ into: 'main', via: 'squash' }, 'Merged into main (squash)'],
      [{ into: 'main', via: 'rebase' }, 'Merged into main (rebase)'],
    ] as const;
    for (const [merged, text] of cases) {
      const { wrapper } = await ask({ ...DELETE, merged, unmergedCommits: [], deleteBranchDefault: true });
      expect(get('[data-testid="worktree-dialog-merged"]').textContent?.trim()).toBe(text);
      expect(get('[data-testid="worktree-dialog-merged"]').dataset['via']).toBe(merged.via);
      expect(q('[data-testid="worktree-dialog-commits"]')).toBeNull();
      expect(checked('[data-testid="worktree-dialog-delete-branch"]')).toBe('true');
      expect(checked('[data-testid="worktree-dialog-keep-chats"]')).toBe('true');
      wrapper.unmount();
      mounted.splice(mounted.indexOf(wrapper), 1);
      document.body.innerHTML = '';
    }
  });

  it('reads in Greek', async () => {
    await applyShellLocale('el');
    const api = fakeOverlayApi();
    mounted.push(mount(WorktreeDialog, { props: { api, request: DELETE }, global: { plugins: [shellI18n] }, attachTo: document.body }));
    await frames();
    const dialog = get('[role="alertdialog"]');
    expect(dialog.textContent).toContain('Διαγραφή του worktree damocles/fix-login;');
    expect(dialog.textContent).toContain('Διατήρηση των συνομιλιών του ως ιστορικό μόνο για ανάγνωση');
    expect(dialog.textContent).toContain('και 2 ακόμη');
  });
});

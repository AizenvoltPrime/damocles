<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { KeyRound, RotateCw } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import ForgeAvatar from '@/components/settings/forge/ForgeAvatar.vue';
import GithubMark from '@/components/icons/GithubMark.vue';
import GitlabMark from '@/components/icons/GitlabMark.vue';
import type { RepoAccountOption, RepoAccountsView, RepoServerAccounts } from '@shared/forge/bindings';
import type { DamoclesShellApi } from '../../preload/shell-channels';
import type { OverlayMenuItem, OverlayRect } from '../../preload/overlay-channels';

/**
 * Source Control's account button at the end of the branch row: the push server's account avatar with its host's glyph, then
 * the login, "+N" for the project's other servers, and a menu that binds an account per server. Its words fold as the sidebar
 * narrows (the `sb` container); its accessible name and title name every server and its repository whole.
 */
const props = defineProps<{
  api: DamoclesShellApi;
  repoId: string;
  view: RepoAccountsView;
  servers: readonly RepoServerAccounts[];
}>();
// polite: an account change; alert: a choice main did not save
const emit = defineEmits<{ announce: [text: string, alert: boolean] }>();
const { t } = useI18n();

const first = computed(() => props.servers[0]!);
const extra = computed(() => props.servers.length - 1);
const warn = computed(() => first.value.state === 'choose' || first.value.state === 'signInAgain');
const signInOnly = computed(() => props.servers.length === 1 && first.value.state === 'signIn');

const settled = (server: RepoServerAccounts): server is Extract<RepoServerAccounts, { account: RepoAccountOption }> =>
  server.state === 'auto' || server.state === 'chosen' || server.state === 'signInAgain';
const firstAccount = computed(() => (settled(first.value) ? first.value.account : undefined));

// each server's summary with its repository, as the title and accessible name read it
function summary(server: RepoServerAccounts): string {
  const said = settled(server)
    ? t(`forge.summary.${server.state}`, { login: server.account.login, server: server.server })
    : t(`forge.summary.${server.state}`, { server: server.server });
  return t('forge.chip.withRepo', { summary: said, repo: server.repoPath });
}

const ariaLabel = computed(() => (signInOnly.value
  ? t('forge.chip.signInAria', { server: first.value.server, repo: first.value.repoPath })
  : t('forge.chip.aria', { summary: props.servers.map(summary).join('; ') })));
const title = computed(() => (signInOnly.value
  ? `${t('forge.chip.signInTitle', { server: first.value.server })}\n${first.value.repoPath}`
  : props.servers.map(summary).join('\n')));
// keys the label's swap: a change of the shown account or its state replays t-swap-box
const labelKey = computed(() => `${first.value.serverId}:${first.value.state}:${firstAccount.value?.id ?? ''}:${extra.value}`);
// An amber state keeps its first word longest: below 22rem of sidebar "Choose account" reads "Choose", and "Sign in again" a glyph
// and "Sign in", which the glyph keeps apart from a server with no account.
const warnWords = computed(() => {
  if (first.value.state === 'choose') return { long: t('forge.chip.choose'), short: t('forge.chip.chooseShort') };
  if (first.value.state === 'signInAgain') return { long: t('forge.chip.signInAgain'), short: t('forge.chip.signInAgainShort') };
  return undefined;
});

const menuOpen = ref(false);
const root = ref<InstanceType<typeof Button> | null>(null);

function rectOf(): OverlayRect {
  const element = (root.value?.$el ?? null) as HTMLElement | null;
  const rect = element?.getBoundingClientRect();
  return rect ? { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height } : { x: 0, y: 0, width: 0, height: 0 };
}

function accessHint(account: RepoAccountOption): string | undefined {
  if (account.canPush === true) return t('forge.hint.canPush');
  if (account.canPush === false) return t('forge.hint.cannotPush');
  if (account.ssoRequired) return t('forge.hint.ssoRequired');
  if (account.appNotApproved) return t('forge.hint.notApproved');
  return undefined;
}

function accountHint(server: RepoServerAccounts, account: RepoAccountOption): string | undefined {
  const parts: string[] = [];
  if (account.needsSignIn) parts.push(t('forge.hint.signInAgain'));
  else if (server.state === 'auto' && server.account.id === account.id) parts.push(t('forge.hint.auto'));
  else if (account.name) parts.push(account.name);
  const access = accessHint(account);
  if (access !== undefined) parts.push(access);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function serverHint(server: RepoServerAccounts): string {
  if (settled(server)) return t(`forge.serverHint.${server.state}`, { login: server.account.login });
  return t(`forge.serverHint.${server.state}`);
}

// Item ids carry indices into the servers the menu was built from; main checks they name an item it offered.
function serverItems(server: RepoServerAccounts, index: number): OverlayMenuItem[] {
  const bound = settled(server) ? server.account.id : undefined;
  const hint = accountHint.bind(null, server);
  const signIn: OverlayMenuItem = { kind: 'item', id: `signIn:${index}`, label: t('forge.menu.signInTo', { server: server.server }), icon: 'plus' };
  // no account on the server: signing in leads, and Git's own credentials takes the server off the project's chip
  if (server.state === 'signIn') {
    return [signIn, { kind: 'item', id: `own:${index}`, label: t('forge.menu.ownCredentials'), icon: 'key-round', hint: t('forge.menu.ownCredentialsHides') }];
  }
  return [
    ...server.accounts.map((account, at): OverlayMenuItem => ({
      kind: 'item',
      id: `pick:${index}:${at}`,
      label: account.login,
      avatar: { login: account.login, ...(account.avatarKey !== undefined ? { key: account.avatarKey } : {}) },
      ...(hint(account) !== undefined ? { hint: hint(account)! } : {}),
      checked: account.id === bound,
      radio: true,
    })),
    { kind: 'item', id: `own:${index}`, label: t('forge.menu.ownCredentials'), icon: 'key-round', checked: server.state === 'ownCredentials', radio: true },
    { kind: 'separator' },
    signIn,
  ];
}

function menuItems(servers: readonly RepoServerAccounts[]): OverlayMenuItem[] {
  const settings: OverlayMenuItem = { kind: 'item', id: 'settings', label: t('forge.menu.settings'), icon: 'settings' };
  const only = servers.length === 1 ? servers[0]! : undefined;
  if (only) return [...serverItems(only, 0), ...(only.state === 'signIn' ? [{ kind: 'separator' } as const] : []), settings];
  return [
    ...servers.map((server, index): OverlayMenuItem => ({
      kind: 'submenu',
      id: `server:${index}`,
      label: server.server,
      icon: server.kind === 'github' ? 'github' : 'gitlab',
      hint: serverHint(server),
      items: serverItems(server, index),
    })),
    { kind: 'separator' },
    { kind: 'item', id: 'signIn', label: t('forge.menu.signIn'), icon: 'plus' },
    settings,
  ];
}

async function choose(server: RepoServerAccounts, account: RepoAccountOption | null): Promise<void> {
  const project = props.view.project;
  let saved: boolean;
  try {
    saved = await props.api.forge.chooseAccount(props.repoId, server.serverId, account?.id ?? null);
  } catch {
    saved = false;
  }
  if (!saved) emit('announce', t('forge.announce.saveFailed'), true);
  else if (account) emit('announce', t('forge.announce.account', { project, login: account.login, server: server.server }), false);
  else emit('announce', t('forge.announce.ownCredentials', { project, server: server.server }), false);
}

async function openMenu(): Promise<void> {
  if (menuOpen.value) return;
  const servers = props.servers;
  const project = props.view.project;
  menuOpen.value = true;
  let answer;
  try {
    answer = await props.api.requestOverlay({
      kind: 'menu',
      label: t('forge.menu.label', { project }),
      caption: servers.length === 1 ? t('forge.menu.caption', { project, server: servers[0]!.server }) : t('forge.menu.captionMany', { project, n: servers.length }),
      anchor: rectOf(),
      items: menuItems(servers),
    });
  } finally {
    menuOpen.value = false;
  }
  if (answer.kind !== 'menu') return;
  const [action, serverAt, accountAt] = answer.itemId.split(':');
  const server = serverAt === undefined ? undefined : servers[Number(serverAt)];
  if (action === 'settings' || (action === 'signIn' && !server)) await props.api.forge.openAccounts({});
  else if (action === 'signIn' && server) await props.api.forge.openAccounts({ serverId: server.serverId, signIn: true });
  else if (action === 'own' && server) await choose(server, null);
  else if (action === 'pick' && server && accountAt !== undefined) {
    const account = server.accounts[Number(accountAt)];
    if (account) await choose(server, account);
  }
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ContextMenu' && !(event.key === 'F10' && event.shiftKey)) return;
  event.preventDefault();
  void openMenu();
}

defineExpose({ openMenu });

const TONE = computed(() => {
  if (warn.value) return 'bg-[color-mix(in_srgb,var(--d-warning-fill)_14%,transparent)] text-(--d-warning-text) hover:bg-[color-mix(in_srgb,var(--d-warning-fill)_22%,transparent)] hover:text-(--d-warning-text) aria-expanded:bg-[color-mix(in_srgb,var(--d-warning-fill)_22%,transparent)]';
  return 'bg-transparent text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text) aria-expanded:bg-(--d-hover)';
});
</script>

<template>
  <Button
    ref="root"
    type="button"
    variant="ghost"
    data-testid="forge-account-chip"
    :data-state="first.state"
    aria-haspopup="menu"
    :aria-expanded="menuOpen"
    :aria-label="ariaLabel"
    :title="title"
    class="d-press flex h-7 shrink-0 gap-1 rounded-7 ps-1.25 pe-1.5 py-0 text-11 font-normal whitespace-nowrap focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3"
    :class="TONE"
    @click.stop="openMenu"
    @keydown="onKeydown"
    @contextmenu.prevent.stop="openMenu"
  >
    <!-- t-swap-box keeps the flex line laid out while the label swaps, which t-swap's inline-block would undo -->
    <Transition
      name="t-swap-box"
      mode="out-in"
    >
      <span
        :key="labelKey"
        aria-hidden="true"
        data-testid="forge-account-chip-label"
        class="flex items-center gap-1"
      >
        <span
          v-if="firstAccount"
          class="relative inline-flex shrink-0"
        >
          <ForgeAvatar
            :login="firstAccount.login"
            :avatar-key="firstAccount.avatarKey"
            size="chip"
          />
          <span
            data-testid="forge-account-chip-host"
            :data-host="first.kind"
            class="absolute -end-0.75 -bottom-0.75 grid size-2.75 place-items-center rounded-full bg-(--d-pane-sidebar) text-(--d-muted) [&_svg]:size-2!"
          >
            <component :is="first.kind === 'github' ? GithubMark : GitlabMark" />
          </span>
        </span>
        <span
          v-else
          data-testid="forge-account-chip-host"
          :data-host="first.kind"
          class="inline-flex shrink-0"
        >
          <component :is="first.kind === 'github' ? GithubMark : GitlabMark" />
        </span>
        <KeyRound
          v-if="first.state === 'ownCredentials'"
          data-testid="forge-account-chip-key"
          class="shrink-0"
        />
        <span
          v-if="firstAccount"
          dir="ltr"
          data-fold="wide"
          class="max-w-28 min-w-0 truncate font-mono @max-[22rem]/sb:hidden"
        >{{ firstAccount.login }}</span>
        <template v-if="warnWords">
          <span
            data-fold="wide"
            class="@max-[22rem]/sb:hidden"
          >{{ warnWords.long }}</span>
          <RotateCw
            v-if="first.state === 'signInAgain'"
            data-fold="short"
            data-testid="forge-account-chip-again"
            class="hidden shrink-0 @max-[22rem]/sb:inline"
          />
          <span
            data-fold="short"
            class="hidden @max-[22rem]/sb:inline"
          >{{ warnWords.short }}</span>
        </template>
        <span v-else-if="first.state === 'signIn'">{{ t('forge.chip.signIn') }}</span>
        <span
          v-if="extra > 0"
          data-fold="wide"
          class="font-mono text-(--d-faint-text) @max-[22rem]/sb:hidden"
        >+{{ extra }}</span>
      </span>
    </Transition>
  </Button>
</template>

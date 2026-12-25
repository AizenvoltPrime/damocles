<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle, Lock, OctagonAlert, ShieldAlert } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import TrustedCheckingNote from '@/components/TrustedCheckingNote.vue';
import { useTrustedVisibility } from '@/composables/useTrustedVisibility';
import type { PrivateHomeAction, ShellHost, ShellPrivateHome, ShellState } from '../../preload/shell-channels';
import type { FolderRepairEvidence } from '../../preload/overlay-channels';
import { isolated, withoutIsolates } from '@shared/bidi-isolate';
import { endProcessesCommand, privateFolderCommands } from '../../../shared/repair-commands';
import { repairSecretItems, secretsAndConfigs } from '../repair-items';
import { folderFix, folderReason } from '../repair-reason';
import CommandBox from './CommandBox.vue';
import { PathText } from './path-text';
import RepairSecretList from './RepairSecretList.vue';
import RepairWorktreeList from './RepairWorktreeList.vue';

// The banner about this computer's ~/.damocles (D6): what the launch check found, the repair and its result, all from main's
// state. Trusted UI, so a theme never hides it. hosts: the hosts that still trust a key Damocles no longer has.
const props = defineProps<{ state: ShellPrivateHome; platform: ShellState['platform']; hosts: readonly Pick<ShellHost, 'hostId' | 'name'>[] }>();
// replace: main opens the key replacement on every marked host it holds; the banner stays until Close. appeared: what it says as it
// comes, for the page to announce, since a live region that comes with its text is not read; empty once it says something else or goes
const emit = defineEmits<{ act: [action: PrivateHomeAction]; replace: []; appeared: [text: string] }>();
const { t, locale } = useI18n();

type Tone = 'warning' | 'accent' | 'success' | 'danger';
const FACES: Readonly<Record<ShellPrivateHome['phase'], { readonly tone: Tone; readonly icon: typeof Lock }>> = {
  read: { tone: 'warning', icon: ShieldAlert },
  write: { tone: 'warning', icon: ShieldAlert },
  pending: { tone: 'warning', icon: ShieldAlert },
  readRunning: { tone: 'accent', icon: LoaderCircle },
  writeRunning: { tone: 'accent', icon: LoaderCircle },
  checking: { tone: 'accent', icon: LoaderCircle },
  readDone: { tone: 'success', icon: Lock },
  writeDone: { tone: 'success', icon: Lock },
  repaired: { tone: 'success', icon: Lock },
  readFailed: { tone: 'danger', icon: OctagonAlert },
  writeFailed: { tone: 'danger', icon: OctagonAlert },
};
const TONE_CLASS: Readonly<Record<Tone, string>> = { warning: 'd-tone-warning', accent: 'd-tone-accent', success: 'd-tone-success', danger: 'd-tone-danger' };
const LEAD_CLASS: Readonly<Record<Tone, string>> = { warning: '', accent: '', success: 'text-(--d-success-text)', danger: 'text-(--d-danger-text)' };
const face = computed(() => FACES[props.state.phase]);

const list = (items: readonly string[]): string => new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(items);
const spaced = (value: string | number | undefined): string[] => String(value ?? '').split(' ').filter((part) => part !== '');
// ? is a live record that names no host
const machines = (value: string | number | undefined): string[] => spaced(value).map((host) => (host === '?' ? t('local.private.reason.anotherMachine') : host));

// every sentence marks its paths, which PathText sets in the mono face, left to right
const folderPath = computed(() => isolated(props.state.folder));
// the old folder is out of the way, but other accounts may still reach the fresh one
const freshOpen = computed(() => props.state.phase === 'writeFailed' && props.state.failure.code === 'freshOpen');
// what lifts a cause no change of the folder's permissions does
const fix = computed(() => ((props.state.phase === 'readFailed' || props.state.phase === 'writeFailed') && props.state.failure.code === 'notMadePrivate' ? folderFix(props.state.failure.params, t) : undefined));
// Windows shows no command: only the repair's own pass closes the folder there (repair-commands.ts privateFolderCommands)
const runCommands = computed(() => ` ${fix.value ?? t(props.platform === 'win32' ? 'local.private.tryAgainCloses' : 'local.private.runThis')}`);

// The failure's reason inside its sentence, which ends with its own full stop.
const reason = computed(() => {
  const { state } = props;
  if (state.phase !== 'readFailed' && state.phase !== 'writeFailed') return '';
  const { code, params } = state.failure;
  switch (code) {
    case 'stillRunning': {
      const pids = spaced(params['pids']);
      return t('local.private.reason.stillRunning', pids.length, { named: { pids: pids.join(', ') } });
    }
    case 'otherMachines': {
      const hosts = machines(params['hosts']);
      return t('local.private.reason.otherMachines', hosts.length, { named: { hosts: list(hosts) } });
    }
    case 'daemonRunning':
    case 'installInProgress':
      return t(`local.private.reason.${code}`);
    case 'deleteFailed':
      return t('local.private.reason.deleteFailed', { installFolder: isolated(String(params['installFolder'] ?? '')) });
    case 'stageFailed':
      return t(`local.private.reason.${(['exit', 'killed', 'runKey', 'userName'] as const).find((known) => known === params['code']) ?? 'protocol'}`, { exitCode: String(params['exitCode'] ?? '') });
    case 'notDeleted':
    case 'notMadePrivate':
    case 'quarantineFailed':
    case 'freshOpen':
    case 'threw':
      return folderReason(params, t);
  }
  return '';
});

// The lead sentence, which names the region, and what follows it.
const lead = computed((): { readonly text: string; readonly rest?: string } => {
  const { state } = props;
  const folder = folderPath.value;
  switch (state.phase) {
    case 'read':
      return { text: t('local.private.read', { folder }) };
    case 'write':
      return { text: t('local.private.write', { folder }), rest: t('local.private.writeRest') };
    case 'pending':
      return state.hosts.length === 0
        ? { text: t('local.private.pending', { folder }), rest: ` ${t('local.private.pendingRest')}` }
        : { text: t('local.private.pendingHosts', state.hosts.length, { named: { folder, hosts: list(state.hosts) } }), rest: ` ${t('local.private.pendingHostsRest', { hosts: list(state.hosts) })}` };
    case 'readRunning':
      return { text: t('local.private.readRunning', { folder }) };
    case 'writeRunning':
      return { text: t('local.private.writeRunning') };
    case 'checking':
      return { text: t('local.private.checking', { folder }) };
    case 'readDone':
      return { text: t('local.private.readDone', { folder }), ...(state.exposed.length === 0 ? { rest: ` ${t('local.private.readNothing')}` } : {}) };
    case 'repaired':
      return { text: t('local.private.repaired', { folder }) };
    case 'writeDone':
      return { text: t('local.private.writeDone', { folder }) };
    case 'readFailed':
      if (state.failure.code === 'notDeleted') return { text: t('local.private.notDeleted', { folder }), rest: ` ${t('local.private.notDeletedRest')}` };
      return { text: t('local.private.readFailed', { folder, reason: reason.value }), rest: runCommands.value };
    case 'writeFailed':
      // Try again here only looks again, so on Windows, where no command closes it, the next launch's check offers Make private
      if (freshOpen.value) return { text: t('local.private.freshOpen', { folder }), rest: props.platform === 'win32' ? ` ${t('local.private.freshOpenRestart')}` : runCommands.value };
      return { text: t('local.private.writeFailed', { reason: reason.value }), rest: ` ${t(state.quarantine === undefined ? 'local.private.nothingMoved' : 'local.private.movedAnyway')}` };
  }
  return { text: '' };
});

// What the user can do about a failed start fresh, after what did not move: the stage made the folder private before it failed
// on another machine or the move.
const hint = computed(() => {
  const { state } = props;
  if (state.phase !== 'writeFailed') return undefined;
  const { code, params } = state.failure;
  // another account may still change its permissions (Windows): no text says the folder is private
  const held = state.heldOpen === true && state.quarantine === undefined;
  if (code === 'stillRunning') return held ? `${t('local.private.heldOpen')} ${t('local.private.endThem', spaced(params['pids']).length)}` : t('local.private.endThem', spaced(params['pids']).length);
  if (fix.value !== undefined) return fix.value;
  const now = t(held ? 'local.private.heldOpen' : 'local.private.nowPrivate');
  if (code === 'otherMachines') return `${now} ${t('local.private.stopThere', { hosts: list(machines(params['hosts'])) })}`;
  if (code !== 'quarantineFailed') return held ? now : undefined;
  return props.platform === 'win32' ? `${now} ${t('local.private.blocked')}` : now;
});

// What the user runs themselves: the folder's permissions as the stage would have set them, or the end of a server that stayed.
const commands = computed((): string[] => {
  const { state } = props;
  if (state.phase === 'writeFailed' && state.failure.code === 'stillRunning') return [endProcessesCommand(state.failure.params['os'], spaced(state.failure.params['pids']), true)];
  if (state.phase === 'readFailed' ? state.failure.code === 'notDeleted' : !freshOpen.value) return [];
  return privateFolderCommands(state.folder, props.platform, state.phase === 'readFailed' ? state.failure.params['cause'] : undefined);
});

const evidence = computed((): { readonly of: FolderRepairEvidence; readonly past: boolean } | undefined => {
  const { state } = props;
  if (state.phase === 'read' || state.phase === 'write') return state.evidence && { of: state.evidence, past: false };
  return state.phase === 'writeDone' && state.evidence ? { of: state.evidence, past: true } : undefined;
});
const who = computed(() => {
  const of = evidence.value?.of;
  if (!of) return '';
  return t(`local.private.who.${of.whoKind === 'everyone' ? 'everyone' : `${of.whoKind}${of.acl === 1 ? 'Acl' : ''}`}`, { account: of.whoName });
});

const moved = computed(() => (props.state.phase === 'writeDone' || props.state.phase === 'writeFailed' ? props.state : undefined));
// another account may still change the old folder's permissions (Windows), so no text calls that folder private
const oldHeldOpen = computed(() => (moved.value?.quarantine !== undefined && moved.value.heldOpen ? t('local.private.oldHeldOpen') : undefined));
const exposed = computed(() => secretsAndConfigs('exposed' in props.state ? props.state.exposed ?? [] : []));
const left = computed(() => secretsAndConfigs(moved.value?.left ?? []));
// the hosts below the lists are those of the SSH keys the repair deleted or moved
const trusting = computed(() => ([...exposed.value.secrets, ...left.value.secrets].some((item) => item.secret === 'sshKey') ? props.hosts : []));
const sshKeyNext = computed(() => t(trusting.value.length > 0 ? 'local.private.nextSshKey' : 'local.private.nextSshKeyNoHost'));
const deletedItems = computed(() => repairSecretItems(exposed.value.secrets, 'next', '~/.damocles', '', t, sshKeyNext.value));
const configItems = computed(() => repairSecretItems(exposed.value.configs, 'next', '~/.damocles', '', t));
const leftItems = computed(() => repairSecretItems(left.value.secrets, 'revokeNext', '.damocles', '', t, sshKeyNext.value));
const leftConfigItems = computed(() => repairSecretItems(left.value.configs, 'revokeNext', '.damocles', '', t));

// what the repair could not delete, whose next step is the same as once it is, except that no host is marked for a key still there
const keptItems = computed(() => ('kept' in props.state ? repairSecretItems(props.state.kept ?? [], 'next', '~/.damocles', '', t, t('local.private.keptSshKey')) : []));

type Choice = { readonly action: PrivateHomeAction; readonly label: string; readonly testId: string };
const choices = computed((): readonly Choice[] => {
  const notNow: Choice = { action: 'dismiss', label: t('local.private.notNow'), testId: 'local-private-not-now' };
  switch (props.state.phase) {
    case 'read':
      return [{ action: 'makePrivate', label: t('local.private.makePrivate'), testId: 'local-private-make' }, notNow];
    case 'write':
    case 'pending':
      return [{ action: 'startFresh', label: t('local.private.startFresh'), testId: 'local-private-fresh' }, notNow];
    case 'readFailed':
    case 'writeFailed':
      return [{ action: 'tryAgain', label: t('local.private.tryAgain'), testId: 'local-private-try-again' }, notNow];
    case 'readDone':
    case 'writeDone':
    case 'repaired':
      return [{ action: 'dismiss', label: t('local.private.close'), testId: 'local-private-close' }];
    case 'checking':
      return [notNow];
    default:
      return [];
  }
});

const words = computed(() => {
  const { state } = props;
  const { folder } = state;
  const counted = (key: string, count: number): string[] => (count > 0 ? [t(`local.private.said.${key}`, count, { named: { count } })] : []);
  if (state.phase === 'readRunning' || state.phase === 'checking') return t(`local.private.said.${state.phase}`, { folder });
  if (state.phase === 'writeRunning') return t('local.private.said.writeRunning');
  const result = state.phase === 'readDone' ? [...counted('deleted', deletedItems.value.length), ...counted('configRead', configItems.value.length)] : [];
  return withoutIsolates([
    `${lead.value.text}${state.phase === 'readFailed' || freshOpen.value ? '' : lead.value.rest ?? ''}`,
    ...(oldHeldOpen.value !== undefined ? [oldHeldOpen.value] : []),
    ...result,
    ...counted(moved.value ? 'trustOld' : 'trustDeleted', trusting.value.length),
  ].join(' '));
});
// Said once per change of the words, politely; the page announces the first.
const said = ref('');
onMounted(() => emit('appeared', words.value));
watch(words, (now) => {
  said.value = now;
  emit('appeared', '');
});
onBeforeUnmount(() => emit('appeared', ''));

const banner = ref<HTMLElement | null>(null);
const { isVisible, explain } = useTrustedVisibility(banner, true, { request: () => props.state.phase });

// The button that had focus goes with its state, so focus moves to the new state's first button, or to the banner while a repair
// runs; focus the user put elsewhere stays there.
watch(() => props.state.phase, async () => {
  const held = banner.value?.contains(document.activeElement) === true;
  await nextTick();
  if (held) (banner.value?.querySelector<HTMLElement>('[data-home-actions] button') ?? banner.value)?.focus({ preventScroll: true });
}, { flush: 'pre' });
</script>

<template>
  <div
    ref="banner"
    role="region"
    aria-labelledby="local-private-title"
    tabindex="-1"
    data-trusted
    :data-phase="state.phase"
    class="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-(--d-border2) bg-(--d-card) py-2 ps-4 pe-3 text-12 text-(--d-text) focus-visible:-outline-offset-2"
    data-testid="local-private-banner"
  >
    <span
      class="flex size-6.5 flex-none items-center justify-center self-start rounded-8 bg-(--tone)/15"
      :class="TONE_CLASS[face.tone]"
      aria-hidden="true"
    >
      <component
        :is="face.icon"
        class="size-4"
        :class="face.icon === LoaderCircle ? 'd-spinning' : ''"
      />
    </span>
    <!-- A result scrolls inside its own bounded box, so the banner fits the window whole at every text size. -->
    <div class="relative min-w-0 flex-[1_1_16rem]">
      <div class="flex max-h-[45vh] flex-col items-stretch gap-1.5 overflow-y-auto text-pretty wrap-anywhere">
        <p>
          <strong
            id="local-private-title"
            class="font-semibold"
            :class="LEAD_CLASS[face.tone]"
          ><PathText :text="lead.text" /></strong><span
            v-if="lead.rest"
            class="text-(--d-muted)"
          ><PathText :text="lead.rest" /></span>
        </p>
        <p
          v-if="hint"
          data-testid="local-private-hint"
          class="text-(--d-muted)"
        >
          <PathText :text="hint" />
        </p>
        <i18n-t
          v-if="evidence"
          :keypath="`local.private.evidence.${evidence.of.access}${evidence.past ? 'Past' : ''}`"
          scope="global"
          tag="p"
          data-testid="local-private-evidence"
          class="text-(--d-muted)"
        >
          <template #entry>
            <span
              dir="ltr"
              class="font-mono text-11 text-(--d-text)"
            >{{ evidence.of.entry }}</span>
          </template>
          <template #who>
            {{ who }}
          </template>
        </i18n-t>
        <CommandBox
          v-for="command in commands"
          :key="command"
          :command="command"
        />
        <template v-if="moved?.quarantine">
          <p>{{ t(oldHeldOpen ? 'remote.repair.quarantineHeld' : 'remote.repair.quarantine') }}</p>
          <CommandBox
            :command="moved.quarantine"
            kind="path"
          />
          <p
            v-if="oldHeldOpen"
            data-testid="local-private-held-open"
            class="text-(--d-warning-text)"
          >
            {{ oldHeldOpen }}
          </p>
        </template>
        <RepairSecretList
          v-if="keptItems.length > 0"
          data-testid="local-private-kept"
          tabindex="0"
          heading-id="local-private-kept-heading"
          :heading="t('local.private.keptHeading')"
          :items="keptItems"
        />
        <RepairSecretList
          v-if="leftItems.length > 0"
          data-testid="local-private-revoke"
          tabindex="0"
          heading-id="local-private-revoke-heading"
          :heading="t('remote.repair.revoke')"
          :items="leftItems"
        />
        <RepairSecretList
          v-if="leftConfigItems.length > 0"
          data-testid="local-private-moved-configs"
          tabindex="0"
          heading-id="local-private-moved-configs-heading"
          :heading="t('remote.repair.configMoved')"
          :items="leftConfigItems"
        />
        <RepairSecretList
          v-if="deletedItems.length > 0"
          data-testid="local-private-secrets"
          tabindex="0"
          heading-id="local-private-secrets-heading"
          :heading="t('remote.repair.deleted')"
          :items="deletedItems"
        />
        <RepairSecretList
          v-if="configItems.length > 0"
          data-testid="local-private-configs"
          tabindex="0"
          heading-id="local-private-configs-heading"
          :heading="t('remote.repair.configRead')"
          :items="configItems"
        />
        <RepairWorktreeList
          v-if="moved?.worktrees || moved?.moreWorktrees"
          heading-id="local-private-worktrees-heading"
          :worktrees="moved.worktrees ?? []"
          :more="moved.moreWorktrees ?? 0"
        />
        <template v-if="trusting.length > 0">
          <p
            id="local-private-hosts-heading"
            class="font-semibold"
          >
            {{ t(moved ? 'local.private.hostsTrustOld' : 'local.private.hostsTrustDeleted', trusting.length) }}
          </p>
          <ul
            role="list"
            aria-labelledby="local-private-hosts-heading"
            tabindex="0"
            data-testid="local-private-hosts"
            class="grid max-h-39 auto-rows-[1.5rem] grid-cols-[repeat(auto-fill,minmax(min(100%,6.5rem),1fr))] gap-x-2 overflow-y-auto overscroll-contain rounded-7 border border-(--d-border) bg-(--d-bg)/40 px-2.5 py-1.5"
          >
            <li
              v-for="host in trusting"
              :key="host.hostId"
              :title="host.name"
              class="truncate font-mono text-11 leading-6"
            >
              {{ host.name }}
            </li>
          </ul>
        </template>
      </div>
      <TrustedCheckingNote
        cover
        :shown="explain"
        :text="t('themes.checkingVisible')"
      />
    </div>
    <!-- With hosts to fix, the actions follow the host list they act on. -->
    <div
      v-if="choices.length > 0"
      data-home-actions
      class="flex flex-wrap gap-1.5"
      :class="trusting.length > 0 ? 'basis-full ps-9.5' : ''"
      role="group"
      aria-labelledby="local-private-title"
      :aria-disabled="!isVisible || undefined"
    >
      <Button
        v-if="trusting.length > 0"
        type="button"
        size="sm"
        class="h-7 rounded-8 px-3 text-12 font-semibold"
        data-testid="local-private-replace-keys"
        @click="emit('replace')"
      >
        {{ t('remote.marked.replace', trusting.length, { named: { count: trusting.length } }) }}
      </Button>
      <Button
        v-for="choice in choices"
        :key="choice.testId"
        type="button"
        :variant="choice.action === 'dismiss' ? 'outline' : 'default'"
        size="sm"
        class="h-7 rounded-8 px-3 text-12"
        :class="choice.action === 'dismiss' ? 'border-(--d-border2) bg-transparent' : 'font-semibold'"
        :data-testid="choice.testId"
        @click="emit('act', choice.action)"
      >
        {{ choice.label }}
      </Button>
    </div>
    <p
      class="sr-only"
      aria-live="polite"
      data-testid="local-private-said"
    >
      {{ said }}
    </p>
  </div>
</template>

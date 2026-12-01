<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useId, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { onKeyStroke, unrefElement, useWindowSize } from '@vueuse/core';
import {
  AppWindow,
  Blocks,
  ChevronLeft,
  CopyPlus,
  ExternalLink,
  FileJson,
  FolderCog,
  KeyRound,
  MessageSquare,
  Mic,
  Search,
  Settings,
  Users,
  X,
} from 'lucide-vue-next';
import type { SettingsSectionId, SettingsTarget } from '@shared/settings-sections';
import type { SettingsFileScope } from '@shared/types/messages';
import { useOverlayDialog } from '@/composables/useOverlayDialog';
import { remPx } from '@/composables/useRemPx';
import { isMac } from '@/composables/usePlatformKey';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { useEditorStore } from '@/stores/useEditorStore';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MENU_CONTENT, MENU_ITEM } from '@/components/chat-header/menuStyles';
import SettingsNav from './SettingsNav.vue';
import SettingsPage from './SettingsPage.vue';
import SettingButton from './controls/SettingButton.vue';
import SettingsLeaveDialog from './SettingsLeaveDialog.vue';
import { createSettingsLeave, provideSettingsLeave, type SettingsLeaveGuard } from './leave-guard';
import { normalizeQuery, SETTINGS_ROWS, type HostSettings, type SettingsRowMeta, type SettingsScopeView, type SettingsSectionMeta } from './settings-rows';
import { provideSettingsBanner, provideSettingsBusy, provideSettingsChatHost, provideSettingsFiles, provideSettingsMachineHost, provideSettingsTarget, type SettingsBanner, type SettingsMachineHost } from './settings-view';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import './settings.css';

/** A settings file the footer offers; label replaces the scope's own name. */
export interface SettingsFooterFile {
  readonly scope: SettingsFileScope;
  readonly label?: string;
}

/** How the footer reaches the full settings: the host's own Settings UI, or the chat's settings.json editor (every file unless files names them; an empty files offers none). */
export type SettingsFooter = { readonly kind: 'hostSettings' } | { readonly kind: 'settingsFiles'; readonly files?: readonly SettingsFooterFile[] };

const props = defineProps<{
  host: HostSettings;
  footer: SettingsFooter;
  /** The scrim blurs what is behind it only where the modal shares that document (VS Code); desktop only dims. */
  backdrop: 'blur' | 'dim';
  /** Where to open; a new object while the modal shows goes there. */
  target?: SettingsTarget | undefined;
  /**
   * Names the settings the page shows: a new value remounts it, dropping anything typed into it, and asks for the state
   * again. The desktop changes it only when a re-attach shows other settings.
   */
  pageKey?: string | undefined;
  /** The desktop view's attachment: a new one asks for the state again and keeps the page mounted. */
  attachment?: number | undefined;
  /** The desktop scope tab: only the rows it lists show, and nothing while it loads. */
  scopeView?: SettingsScopeView | undefined;
  /** The attached chat's host when it is a remote chat. */
  chatHost?: string | undefined;
  /** The host whose machine scope the shown tab edits (a remote chat's host tab). */
  machineHost?: SettingsMachineHost | undefined;
  /** The shown tab's settings cannot be changed now: the page stays, inert, under the away slot's banner. */
  busy?: boolean | undefined;
  /** A section that shows the busy state itself (a host tab's Models & accounts offers Connect): its page stays usable. */
  awaySection?: SettingsSectionId | undefined;
}>();

const emit = defineEmits<{
  /** After the exit animation, or at once under reduced motion; unmount the modal on it. */
  (e: 'closed'): void;
  (e: 'openHostSettings'): void;
  (e: 'editSettingsFile', scope: SettingsFileScope): void;
}>();

const { t } = useI18n();
const settingsStore = useSettingsStore();
const editorStore = useEditorStore();
const { voiceControlsAvailable } = storeToRefs(settingsStore);
const { postMessage } = usePlatformBridge();

const SHARED_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: 'chat', label: 'settingsModal.sectionsMeta.chat.label', subtitle: 'settingsModal.sectionsMeta.chat.subtitle', icon: MessageSquare },
  { id: 'defaults', label: 'settingsModal.sectionsMeta.defaults.label', subtitle: 'settingsModal.sectionsMeta.defaults.subtitle', icon: CopyPlus },
  { id: 'accounts', label: 'settingsModal.sectionsMeta.accounts.label', subtitle: 'settingsModal.sectionsMeta.accounts.subtitle', icon: KeyRound },
  { id: 'teams', label: 'settingsModal.sectionsMeta.teams.label', subtitle: 'settingsModal.sectionsMeta.teams.subtitle', icon: Users },
  { id: 'workspace', label: 'settingsModal.sectionsMeta.workspace.label', subtitle: 'settingsModal.sectionsMeta.workspace.subtitle', icon: FolderCog },
  { id: 'application', label: 'settingsModal.sectionsMeta.application.label', subtitle: 'settingsModal.sectionsMeta.application.subtitle', icon: AppWindow },
  { id: 'integrations', label: 'settingsModal.sectionsMeta.integrations.label', subtitle: 'settingsModal.sectionsMeta.integrations.subtitle', icon: Blocks },
  { id: 'voice', label: 'settingsModal.sectionsMeta.voice.label', subtitle: 'settingsModal.sectionsMeta.voice.subtitle', icon: Mic },
];

const sections = computed<readonly SettingsSectionMeta[]>(() => [
  ...SHARED_SECTIONS.filter((section) => (section.id !== 'voice' || voiceControlsAvailable.value) && props.scopeView?.hidden?.has(section.id) !== true),
  ...props.host.sections,
]);

const rows = computed<ReadonlyMap<string, SettingsRowMeta>>(() => {
  const all = [...SETTINGS_ROWS, ...props.host.sections.flatMap((section) => section.rows), ...props.host.rows.flatMap((entry) => entry.rows)];
  return new Map(all.map((row) => [row.id, row]));
});

// A row in a hidden section (Voice without a voice path) shows nothing, so its keys' file values are listed instead.
const rowKeys = computed<ReadonlySet<string>>(() => new Set([...rows.value.values()]
  .filter((row) => sections.value.some((section) => section.id === row.section))
  .flatMap((row) => row.keys ?? [])));
provideSettingsFiles({ rowKeys, open: (scope) => emit('editSettingsFile', scope) });

const { width: windowWidth } = useWindowSize();
const narrow = computed(() => windowWidth.value < remPx(45));
const active = ref<SettingsSectionId>(props.target?.section ?? 'chat');
// The list layout opens on the nav unless the caller asked for a section.
const narrowPage = ref<'nav' | 'section'>(props.target?.section ? 'section' : 'nav');
const request = shallowRef<SettingsTarget | null>(props.target ?? null);
provideSettingsTarget(request);
provideSettingsChatHost(() => props.chatHost);
provideSettingsMachineHost(() => props.machineHost);
provideSettingsBusy(() => props.busy === true);
const typed = ref('');
const query = computed(() => normalizeQuery(typed.value));
const matches = ref(0);

const activeMeta = computed(() => sections.value.find((section) => section.id === active.value) ?? sections.value[0]!);
const pageSections = computed(() => (query.value ? sections.value : [activeMeta.value]));
// The section shown, undefined while a search lists every section.
const shownSection = computed(() => (query.value ? undefined : activeMeta.value.id));
const contentBusy = computed(() => props.busy === true && (props.awaySection === undefined || shownSection.value !== props.awaySection));
const contentKey = computed(() => `${active.value}\0${props.pageKey ?? ''}`);
const showNav = computed(() => !narrow.value || narrowPage.value === 'nav');
const showMain = computed(() => !narrow.value || narrowPage.value === 'section' || query.value !== '');
const panelId = useId();

const leaving = ref(false);
const { zIndex, isTop, root } = useOverlayDialog(() => (typed.value !== '' ? clearSearch() : close()));

// A page's unsaved work is asked about before any way out of the page: a close, another section, a search, the narrow
// list, main's target, and the host's scope tabs through confirmLeave.
const asked = shallowRef<SettingsLeaveGuard | null>(null);
const leaveSaving = ref(false);
let answerLeave: ((ok: boolean) => void) | null = null;
const leave = createSettingsLeave(
  (guard) => new Promise<boolean>((resolve) => {
    asked.value = guard;
    answerLeave = resolve;
  }),
  // a page its own save leaves (a saved form returns to its list) answers through that save
  (guard) => {
    if (asked.value === guard && !leaveSaving.value) answerAsked(false);
  },
);
provideSettingsLeave(leave);

function answerAsked(ok: boolean): void {
  asked.value = null;
  leaveSaving.value = false;
  answerLeave?.(ok);
  answerLeave = null;
}

async function saveAndLeave(): Promise<void> {
  const guard = asked.value;
  if (!guard || leaveSaving.value) return;
  leaveSaving.value = true;
  const saved = await guard.save();
  // Keep editing during the save has answered already
  if (asked.value === guard) answerAsked(saved);
}

function discardAndLeave(): void {
  asked.value?.discard();
  answerAsked(true);
}

const searchInput = shallowRef<HTMLInputElement | null>(null);

// A search replaces the page, so its first character waits for the page's answer.
const search = computed({
  get: () => typed.value,
  set(next: string) {
    if (query.value !== '' || normalizeQuery(next) === '') {
      typed.value = next;
      return;
    }
    leave.leaveThen(() => (typed.value = next));
    if (typed.value !== next && searchInput.value) searchInput.value.value = typed.value;
  },
});

function clearSearch(): void {
  typed.value = '';
}

// A section's sub-page is navigation like the section itself: it ends with its section, its scope tab and a search.
const subPage = shallowRef<{ readonly section: SettingsSectionId; readonly id: string }>();
const shownSubPage = computed(() => (query.value === '' && subPage.value?.section === activeMeta.value.id ? subPage.value.id : undefined));

function goTo(section: SettingsSectionId): void {
  typed.value = '';
  active.value = section;
  narrowPage.value = 'section';
  subPage.value = undefined;
}

function openSubPage(section: SettingsSectionId, id: string | undefined): void {
  goTo(section);
  if (id !== undefined) subPage.value = { section, id };
}

watch(query, (now) => {
  if (now !== '') subPage.value = undefined;
});
watch(() => props.pageKey, () => (subPage.value = undefined));

// The user's own choice drops the request, so returning to Accounts does not expand its row again.
function select(section: SettingsSectionId): void {
  leave.leaveThen(() => {
    request.value = null;
    goTo(section);
  });
}

watch(() => props.target, (next) => {
  if (!next) return;
  leave.leaveThen(() => {
    request.value = next;
    if (next.section) goTo(next.section);
  });
});

function back(): void {
  leave.leaveThen(() => {
    narrowPage.value = 'nav';
    void nextTick(() => root.value?.querySelector<HTMLElement>(`[data-testid="settings-nav-${activeMeta.value.id}"]`)?.focus());
  });
}

const scrim = shallowRef<HTMLElement | null>(null);
const EXIT = { duration: 160, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' } as const;

function close(): void {
  if (!leaving.value) leave.leaveThen(() => void exit());
}

// The exit's `finished` is the end signal: a CSS transition that never starts fires no transitionend, and the overlay would never answer main.
async function exit(): Promise<void> {
  if (leaving.value) return;
  leaving.value = true;
  const panel = root.value;
  if (prefersReducedMotion() || !panel) {
    emit('closed');
    return;
  }
  scrim.value?.animate([{ opacity: 1 }, { opacity: 0 }], EXIT);
  // A cancelled animation rejects `finished` with an AbortError; the exit has ended all the same.
  await panel.animate([{ opacity: 1, transform: 'none' }, { opacity: 0, transform: 'scale(.98)' }], EXIT).finished.catch(() => undefined);
  emit('closed');
}

onKeyStroke((event) => event.key.toLowerCase() === 'f' && (isMac ? event.metaKey : event.ctrlKey) && !event.altKey && !event.shiftKey, (event) => {
  if (!isTop.value) return;
  event.preventDefault();
  const toSearch = (): void => {
    narrowPage.value = 'nav';
    void nextTick(() => {
      searchInput.value?.focus();
      searchInput.value?.select();
    });
  };
  // the narrow nav replaces the page
  if (narrow.value) leave.leaveThen(toSearch);
  else toSearch();
}, { target: document });

const banner = shallowRef<SettingsBanner | null>(null);
provideSettingsBanner({
  show: (next) => (banner.value = next),
  dismiss: () => (banner.value = null),
});

const heading = computed(() => (query.value
  ? { title: t('settingsModal.searchResults'), subtitle: t('settingsModal.matching', { n: matches.value }, matches.value) }
  : { title: t(activeMeta.value.label), subtitle: t(activeMeta.value.subtitle) }));

// Editing settings.json: the three files, offered where the host can edit them in the chat.
const FILE_SCOPES: readonly SettingsFooterFile[] = [{ scope: 'user' }, { scope: 'project' }, { scope: 'local' }];
const footerFiles = computed(() => (props.footer.kind === 'settingsFiles' ? props.footer.files ?? FILE_SCOPES : []));
function fileUnavailable(scope: SettingsFileScope): string | null {
  const availability = editorStore.settingsFileAvailability?.[scope];
  if (availability === undefined || availability.available) return null;
  return availability.reason === 'noProject' ? t('settings.jsonFiles.noProject') : t('settings.jsonFiles.untrusted');
}

// The one request a settings view sends; its sections render what core answers and the changes it pushes after.
watch([() => props.pageKey, () => props.attachment], () => postMessage({ type: 'requestSettingsState' }), { immediate: true });

watch(narrow, (isNarrow) => {
  if (!isNarrow) narrowPage.value = 'section';
});

const main = shallowRef<HTMLElement | null>(null);
const content = shallowRef<HTMLElement | null>(null);
const footerTrigger = shallowRef<InstanceType<typeof DropdownMenuTrigger> | null>(null);
const footerOpen = ref(false);

/** Focuses the selected tab of the scope slot, else the dialog. */
function focusScopeTab(): void {
  (main.value?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? root.value)?.focus();
}

// Runs before the content turns inert and the footer's trigger disabled, which would drop the focus on them to the body. A
// layer opened from the page (the footer's menu, closeWhenSettingsBusy) closes with it, and its focus trap lets go only once
// that close rendered.
watch(() => props.busy === true, (busy) => {
  if (!busy) return;
  footerOpen.value = false;
  const focused = document.activeElement;
  if (focused === null || focused === document.body || content.value?.contains(focused) || unrefElement(footerTrigger)?.contains(focused)) focusScopeTab();
  else if (!root.value?.contains(focused)) void nextTick(focusScopeTab);
}, { flush: 'pre' });

defineExpose({ close, focusScopeTab, confirmLeave: leave.confirm, leaveThen: leave.leaveThen, dirty: leave.dirty });
</script>

<template>
  <div
    class="sm-root"
    :class="{ 'sm-leaving': leaving, 'sm-narrow': narrow }"
    :style="{ zIndex }"
  >
    <div
      ref="scrim"
      class="sm-scrim"
      :class="{ 'sm-scrim-blur': backdrop === 'blur' }"
      aria-hidden="true"
      data-testid="settings-scrim"
      @click="close"
    />
    <div
      ref="root"
      class="sm-panel"
      role="dialog"
      aria-modal="true"
      :aria-label="t('settingsModal.title')"
      tabindex="-1"
      data-testid="settings-modal"
      :data-leaving="leaving ? '' : undefined"
    >
      <aside
        v-if="showNav"
        class="sm-nav"
        :class="{ 'sm-nav-compact': narrow && showMain }"
      >
        <div class="sm-brand">
          <Settings
            class="size-4"
            aria-hidden="true"
          />
          <span class="flex-1">{{ t('settingsModal.title') }}</span>
          <button
            v-if="narrow"
            type="button"
            class="sm-icon-button"
            :aria-label="t('settingsModal.close')"
            :title="t('settingsModal.close')"
            @click="close"
          >
            <X
              class="size-4"
              aria-hidden="true"
            />
          </button>
        </div>
        <!-- the narrow section list shows no page, so the away slot sits here; the margins cancel the nav's padding and the slot's own top margin -->
        <div
          v-if="!showMain && $slots.away"
          class="-mx-2.5 -mt-3.5 mb-3.5"
        >
          <slot name="away" />
        </div>
        <div class="sm-search">
          <Search
            class="size-3.25"
            aria-hidden="true"
          />
          <input
            ref="searchInput"
            v-model="search"
            type="search"
            spellcheck="false"
            autocomplete="off"
            data-testid="settings-search"
            :placeholder="t('settingsModal.search')"
            :aria-label="t('settingsModal.search')"
            :aria-controls="panelId"
          >
          <button
            v-if="typed"
            type="button"
            class="sm-search-clear"
            :aria-label="t('settingsModal.clearSearch')"
            @click="clearSearch"
          >
            <X
              class="size-3"
              aria-hidden="true"
            />
          </button>
        </div>
        <SettingsNav
          v-if="!narrow || !query"
          :sections="sections"
          :active="activeMeta.id"
          :searching="query !== ''"
          :list="narrow"
          :panel-id="panelId"
          @select="select"
        />
        <span
          v-if="!narrow"
          class="flex-1"
        />
        <template v-if="!narrow || !query">
          <DropdownMenu
            v-if="footer.kind === 'settingsFiles' && footerFiles.length > 0"
            v-model:open="footerOpen"
          >
            <DropdownMenuTrigger
              ref="footerTrigger"
              class="sm-footer-link w-full"
              data-testid="settings-footer"
              :disabled="busy === true"
            >
              <FileJson
                class="size-3.25"
                aria-hidden="true"
              />
              {{ t('settingsModal.editSettingsJson') }}
            </DropdownMenuTrigger>
            <DropdownMenuContent
              side="top"
              align="start"
              :class="['w-(--reka-dropdown-menu-trigger-width)', MENU_CONTENT]"
            >
              <!-- An unavailable scope dims only its label, so its reason keeps its token's contrast (palette-contrast.test.ts). -->
              <DropdownMenuItem
                v-for="{ scope, label } in footerFiles"
                :key="scope"
                :class="[MENU_ITEM, 'data-disabled:opacity-100']"
                :disabled="fileUnavailable(scope) !== null"
                :data-testid="`settings-edit-json-${scope}`"
                @select="emit('editSettingsFile', scope)"
              >
                <span class="sm-option-text">
                  <span :class="fileUnavailable(scope) !== null && 'opacity-50'">{{ label ?? t(`settings.jsonFiles.edit.${scope}`) }}</span>
                  <span
                    v-if="fileUnavailable(scope)"
                    class="sm-option-hint"
                  >{{ fileUnavailable(scope) }}</span>
                </span>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <button
            v-else-if="footer.kind === 'hostSettings'"
            type="button"
            class="sm-footer-link w-full"
            data-testid="settings-footer"
            @click="emit('openHostSettings')"
          >
            <ExternalLink
              class="size-3.25"
              aria-hidden="true"
            />
            {{ t('settings.openVsCodeSettings') }}
          </button>
        </template>
      </aside>

      <!-- /settings queries measure this column: rows stack below 28rem, field pairs share a line from 45rem, card grids take 2 columns from 34rem and 3 from 48rem.
           Its layout containment makes it the containing block of a position: fixed descendant, so dialogs portal out. -->
      <section
        v-if="showMain"
        :id="panelId"
        ref="main"
        class="sm-main @container/settings"
        :class="{ 'sm-page-in': narrow }"
        role="tabpanel"
      >
        <!-- the desktop's scope tabs for a remote chat (User, its host, Project) -->
        <slot name="scope" />
        <header class="sm-header">
          <button
            v-if="narrow && !query"
            type="button"
            class="sm-icon-button"
            :aria-label="t('settingsModal.back')"
            :title="t('settingsModal.back')"
            @click="back"
          >
            <ChevronLeft
              class="size-4"
              aria-hidden="true"
            />
          </button>
          <div
            :key="heading.title"
            class="sm-heading"
          >
            <h2 class="sm-title">
              {{ heading.title }}
            </h2>
            <div class="sm-subtitle">
              {{ heading.subtitle }}
            </div>
          </div>
          <button
            type="button"
            class="sm-icon-button"
            :aria-label="t('settingsModal.close')"
            :title="t('settingsModal.close')"
            @click="close"
          >
            <X
              class="size-4"
              aria-hidden="true"
            />
          </button>
        </header>
        <!-- why the page is busy, and its live regions: outside the busy, inert content, so its actions stay usable -->
        <slot
          name="away"
          :section="shownSection"
        />
        <!-- the dim sits on a wrapper, so a new page's cross-fade ends at it rather than snapping to it -->
        <div
          ref="content"
          class="d-dim-transition flex min-h-0 flex-1 flex-col"
          :class="contentBusy && 'opacity-(--d-opacity-disabled)'"
          :inert="contentBusy || undefined"
          :aria-busy="contentBusy || undefined"
          data-testid="settings-content"
        >
          <div
            :key="contentKey"
            class="sm-content"
            :class="$slots.scope && 'sm-content-swap'"
          >
            <div class="sm-content-body">
              <slot
                name="scopeBanner"
                :section="query ? undefined : activeMeta.id"
              />
              <div
                v-if="banner"
                class="sm-banner"
                role="status"
                :data-testid="banner.testId"
              >
                <span class="sm-banner-text">{{ banner.text }}</span>
                <SettingButton
                  v-for="action in banner.actions"
                  :key="action.label"
                  :variant="action.primary ? 'primary' : 'default'"
                  @click="action.run"
                >
                  {{ action.label }}
                </SettingButton>
              </div>
              <SettingsPage
                :sections="pageSections"
                :query="query"
                :typed="typed"
                :host="host"
                :rows="rows"
                :scope-view="scopeView"
                :sub-page="shownSubPage"
                @matches="(count) => (matches = count)"
                @sub-page="openSubPage"
              />
            </div>
          </div>
        </div>
      </section>
    </div>
    <SettingsLeaveDialog
      :guard="asked"
      :saving="leaveSaving"
      @save="saveAndLeave"
      @discard="discardAndLeave"
      @keep="answerAsked(false)"
    />
  </div>
</template>

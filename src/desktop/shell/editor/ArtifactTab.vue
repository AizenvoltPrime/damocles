<script lang="ts">
// The tab ids whose imported notice the live region spoke, for the shell page's life.
const spokenNotices = new Set<string>();
</script>

<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, useId, watch, type Component } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronDown, ChevronRight, CircleAlert, CircleDot, Code, Ellipsis, ExternalLink, FileX, LayoutGrid, LoaderCircle, MessageSquare, Package, Plug, RotateCw, Server, Shield, Sparkles, Terminal, Upload, Wrench, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { remPx } from '@/composables/useRemPx';
import { cn } from '@/lib/utils';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import { visibleText } from '@shared/visible-text';
import { ARTIFACT_ALLOW_PROTECTION_MS, type ArtifactActionRequest, type DamoclesShellApi, type ShellArtifact, type ShellEditorTab } from '../../preload/shell-channels';
import type { OverlayIcon, OverlayMenuItem, OverlayRect } from '../../preload/overlay-channels';
import { watchContentBounds } from '../content-bounds';
import { TOOLBAR_BUTTON } from './design-toolbar';
import { toolbarLayout, type ToolbarAction } from './artifact-toolbar';
import { fileSize } from './file-size';
import { EDITOR_STORE } from './editor-store';
import PageStandIn from './PageStandIn.vue';

type Action = ArtifactActionRequest['action'];
type AccessAnswer = 'allowAccess' | 'denyAccess';
type Click = Exclude<Action, AccessAnswer>;

// hostTitle: the host chat's title, which is the selected chat's; absent while no chat is selected
const props = defineProps<{ api: DamoclesShellApi; tab: ShellEditorTab & { artifact: ShellArtifact }; hostTitle?: string | undefined }>();
const { t, locale } = useI18n();

const artifact = computed(() => props.tab.artifact);
const title = computed(() => visibleText(props.tab.title));
const host = computed(() => visibleText(artifact.value.hostName ?? ''));

// Absent while main does not know the saved state's size, or the chat's server keeps no saved state.
const stateSize = computed(() => (artifact.value.stateBytes === undefined ? undefined : fileSize(artifact.value.stateBytes, locale.value)));
// The size rolls the way it moved: up as it grows, down as it shrinks.
const stateGrew = ref(true);
watch(() => artifact.value.stateBytes, (next, previous) => {
  if (next !== undefined && previous !== undefined) stateGrew.value = next >= previous;
});

const root = ref<HTMLElement | null>(null);
const stage = ref<HTMLElement | null>(null);
const moreButton = ref<{ $el: HTMLElement } | null>(null);
const versionButton = ref<{ $el: HTMLElement } | null>(null);

// The tab's own width in rem decides the toolbar's layout: the overflow lands in More, an overlay menu outside the tab.
const widthRem = ref<number | undefined>(undefined);

// label: the icon button's name; menuLabel: its More item's label, when it differs
interface TabAction extends ToolbarAction {
  readonly id: Click;
  readonly label: string;
  readonly menuLabel?: string;
  readonly title: string;
  readonly icon: Component;
  readonly menuIcon: OverlayIcon;
  readonly disabled?: boolean;
}
const removed = computed(() => artifact.value.status === 'removed');
const actions = computed<TabAction[]>(() => [
  { id: 'editSource', overflows: false, label: t('editor.artifact.editSource'), title: t('editor.artifact.editSourceTitle'), icon: Code, menuIcon: 'code', disabled: artifact.value.path === undefined || removed.value },
  { id: 'reload', overflows: false, label: t('editor.artifact.reload'), title: t('editor.artifact.reloadTitle'), icon: RotateCw, menuIcon: 'rotate-cw' },
  { id: 'openInBrowser', overflows: true, label: t('editor.artifact.openInBrowser'), title: t('editor.artifact.openInBrowserTitle'), icon: ExternalLink, menuIcon: 'arrow-up-right', disabled: removed.value },
  { id: 'export', overflows: true, label: t('editor.artifact.export'), menuLabel: t('editor.artifact.exportMenu'), title: t('editor.artifact.exportTitle'), icon: Upload, menuIcon: 'arrow-up-from-line', disabled: removed.value },
]);
const layout = computed(() => toolbarLayout(actions.value, widthRem.value));

// A request in flight keeps its button focusable (aria-disabled) and refuses a second click.
const pending = ref<ReadonlySet<Action>>(new Set());
// Whole turns of the Reload glyph, one per click; a growing angle, so each click turns it forward again.
const turns = ref(0);

async function send(request: ArtifactActionRequest): Promise<void> {
  const { action } = request;
  if (pending.value.has(action)) return;
  if (action === 'reload' && !prefersReducedMotion()) turns.value += 1;
  pending.value = new Set([...pending.value, action]);
  try {
    await props.api.artifactAction(request);
  } catch (error) {
    // Main toasts a failure the user should see.
    console.error(`[artifact] main refused ${action}`, error);
  } finally {
    pending.value = new Set([...pending.value].filter((other) => other !== action));
  }
}
const run = (action: Click): Promise<void> => send({ tabId: props.tab.id, action });
const busy = (action: Action): true | undefined => (pending.value.has(action) ? true : undefined);

function returnFocus(): void {
  (versionButton.value ?? moreButton.value)?.$el.focus();
}

// Main's publish closes a bar; one that held focus hands it to the toolbar, read before the patch removes it.
function returnFocusOnClose(shown: () => boolean, holders: () => readonly (HTMLElement | null)[]): void {
  watch(shown, (open) => {
    if (!open && holders().some((holder) => holder?.contains(document.activeElement) === true)) void nextTick(returnFocus);
  });
}

// Errors the open page threw after its first load, until main clears them; a new id is a new set.
const pageErrors = computed(() => {
  const errors = artifact.value.pageErrors;
  return errors !== undefined && errors.lines.length > 0 ? errors : undefined;
});
const errorBar = ref<HTMLElement | null>(null);
const consoleLines = ref<HTMLElement | null>(null);
const consoleOpen = ref(false);
const consoleId = useId();
watch(() => pageErrors.value === undefined, (closed) => {
  if (closed) consoleOpen.value = false;
});
returnFocusOnClose(() => pageErrors.value !== undefined, () => [errorBar.value, consoleLines.value]);

// Main hides the page's view while the access ask is open; focus starts on Deny and returns to the toolbar after the answer.
const accessAsk = computed(() => artifact.value.accessAsk);
const askBar = ref<HTMLElement | null>(null);
const denyButton = ref<{ $el: HTMLElement } | null>(null);
const askTitleId = useId();
const askDetailId = useId();
// The ask shown now is the clicked bar's, since a leaving bar is inert; main answers only the ask askId names.
function answer(action: AccessAnswer): void {
  const askId = accessAsk.value?.id;
  if (askId !== undefined) void send({ tabId: props.tab.id, action, askId });
}
function leaveInert(element: Element): void {
  (element as HTMLElement).inert = true;
}
// Allow ignores a click or key this soon after an ask shows, so the page's own double click cannot accept it; main checks it too.
let askShownAt = 0;
function allowAccess(): void {
  if (performance.now() - askShownAt >= ARTIFACT_ALLOW_PROTECTION_MS) answer('allowAccess');
}
watch(() => accessAsk.value?.id, async (id) => {
  if (id !== undefined) askShownAt = performance.now();
  const hadFocus = askBar.value?.contains(document.activeElement) === true;
  await nextTick();
  if (id !== undefined) denyButton.value?.$el.focus();
  else if (hadFocus) returnFocus();
}, { immediate: true });
// Main hands focus to the editor as it hides the focused page (F6 too); with an ask open it lands on Deny, not the tab strip.
const store = inject(EDITOR_STORE, null);
if (store) {
  watch(store.focusRequest, () => {
    if (accessAsk.value !== undefined && store.takeFocus(props.tab.id)) void nextTick(() => denyButton.value?.$el.focus());
  });
}

// Shown until main records Got it for this artifact.
const importedNotice = computed(() => artifact.value.importedNotice === true);
const noticeBar = ref<HTMLElement | null>(null);
returnFocusOnClose(() => importedNotice.value, () => [noticeBar.value]);
const noticeDetail = computed(() => (props.hostTitle === undefined ? t('editor.artifact.importedNoticeDetailNoChat') : t('editor.artifact.importedNoticeDetail', { chat: props.hostTitle })));
// The notice is a note, found by reading order. Its text goes into the tab's live region once per tab id (the tab remounts on
// every switch), after mount, since a region speaks only what changes in it.
const noticeSpoken = ref('');
watch(importedNotice, async (shown) => {
  if (!shown) {
    noticeSpoken.value = '';
    return;
  }
  if (spokenNotices.has(props.tab.id)) return;
  spokenNotices.add(props.tab.id);
  await nextTick();
  noticeSpoken.value = `${t('editor.artifact.importedNotice')} ${noticeDetail.value}`;
}, { immediate: true });

const FORGE_HOSTS = { github: 'GitHub', gitlab: 'GitLab' } as const;
// The bar's headline and detail for each kind of access; tool and server names stay text.
const askText = computed(() => {
  const ask = accessAsk.value;
  if (ask === undefined) return undefined;
  const often = t(ask.everyCall ? 'editor.artifact.accessAskEveryCall' : 'editor.artifact.accessAskOnce');
  if (ask.forge !== undefined) {
    return {
      icon: CircleDot,
      title: t('editor.artifact.accessAskForge', { what: t(`editor.artifact.forgeReads.${ask.forge}.${ask.access.name}`), tool: visibleText(ask.access.name) }),
      detail: `${t('editor.artifact.accessAskForgeDetail', { host: FORGE_HOSTS[ask.forge] })} ${often}`,
    };
  }
  if (ask.access.kind === 'model') {
    return {
      icon: Sparkles,
      title: t('editor.artifact.accessAskModel'),
      detail: props.hostTitle === undefined ? t('editor.artifact.accessAskModelDetailNoChat') : t('editor.artifact.accessAskModelDetail', { chat: props.hostTitle }),
    };
  }
  return {
    icon: Plug,
    title: t('editor.artifact.accessAskMcp', { tool: visibleText(ask.access.name), server: visibleText(ask.access.server) }),
    detail: `${t('editor.artifact.accessAskMcpDetail')} ${often}`,
  };
});

const grantCount = computed(() => artifact.value.grants?.length ?? 0);
const accessList = computed(() => {
  const names = (artifact.value.grants ?? []).map((access) => {
    if (access.kind === 'model') return t('editor.artifact.accessModel');
    const tool = visibleText(access.name);
    return access.server === undefined ? tool : t('editor.artifact.accessMcpTool', { tool, server: visibleText(access.server) });
  });
  return names.length === 0 ? undefined : t('editor.artifact.accessAllowed', { list: new Intl.ListFormat(locale.value, { style: 'short', type: 'unit' }).format(names) });
});

function closeTab(): void {
  void props.api.editorTab({ action: 'close', tabId: props.tab.id });
}

function rectOf(element: Element | undefined): OverlayRect {
  const rect = element?.getBoundingClientRect();
  return rect ? { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height } : { x: 0, y: 0, width: 0, height: 0 };
}

// More is an overlay menu, since the page's native view covers any menu drawn in the shell; the toolbar's More button or the
// status line's access list opens it.
const menuOpener = ref<'more' | 'access' | undefined>(undefined);
const MENU_ACTIONS: readonly Click[] = ['copyPath', 'showGallery', 'attach', 'resetAccess'];
async function openMore(opener: 'more' | 'access'): Promise<void> {
  if (menuOpener.value !== undefined) return;
  // the answer names an item of this list, whatever the layout became while the menu was open
  const overflow = layout.value.overflow;
  const items: OverlayMenuItem[] = [
    ...overflow.map((action): OverlayMenuItem => ({ kind: 'item', id: action.id, label: action.menuLabel ?? action.label, icon: action.menuIcon, ...(action.disabled ? { disabled: true } : {}) })),
    ...(overflow.length > 0 ? [{ kind: 'separator' } as const] : []),
    { kind: 'item', id: 'copyPath', label: t('editor.artifact.copyPath'), icon: 'copy', ...(artifact.value.path === undefined ? { disabled: true } : {}) },
    { kind: 'item', id: 'showGallery', label: t('editor.artifact.showInGallery'), icon: 'layout-grid' },
    { kind: 'item', id: 'attach', label: t('editor.artifact.attach'), icon: 'paperclip', ...(removed.value ? { disabled: true } : {}) },
    { kind: 'separator' },
    {
      kind: 'item',
      id: 'clearState',
      label: t('editor.artifact.clearState'),
      icon: 'eraser',
      ...(stateSize.value === undefined ? {} : { shortcut: stateSize.value }),
      ...(artifact.value.stateBytes ? {} : { disabled: true }),
    },
    {
      kind: 'item',
      id: 'resetAccess',
      label: t('editor.artifact.resetAccess'),
      icon: 'shield-off',
      ...(grantCount.value > 0 ? { shortcut: t('editor.artifact.accessAllowedCount', { n: grantCount.value }, grantCount.value) } : { disabled: true }),
    },
    { kind: 'separator' },
    { kind: 'item', id: 'delete', label: t('editor.artifact.delete'), icon: 'trash-2', danger: true, ...(removed.value ? { disabled: true } : {}) },
  ];
  menuOpener.value = opener;
  let answer;
  try {
    answer = await props.api.requestOverlay({ kind: 'menu', label: t('editor.artifact.more'), anchor: rectOf(moreButton.value?.$el), items });
  } finally {
    menuOpener.value = undefined;
  }
  if (answer.kind !== 'menu') return;
  if (answer.itemId === 'clearState') return clearState();
  if (answer.itemId === 'delete') return deleteArtifact();
  const chosen = MENU_ACTIONS.find((action) => action === answer.itemId) ?? overflow.find((action) => action.id === answer.itemId)?.id;
  if (chosen !== undefined) await run(chosen);
}

// The version history is an overlay popover for the same reason; main's shell keeps focus on the pill for its return.
const historyOpen = ref(false);
async function openHistory(): Promise<void> {
  if (historyOpen.value) return;
  historyOpen.value = true;
  try {
    await props.api.requestOverlay({ kind: 'artifactHistory', tabId: props.tab.id, anchor: rectOf(versionButton.value?.$el) });
  } finally {
    historyOpen.value = false;
  }
}

// Main deletes without asking, so the user confirms here first.
async function deleteArtifact(): Promise<void> {
  const answer = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('editor.artifact.deleteTitle', { title: title.value }),
    message: t('editor.artifact.deleteMessage'),
    confirmLabel: t('editor.artifact.deleteConfirm'),
    cancelLabel: t('editor.artifact.cancel'),
    danger: true,
  });
  if (answer.kind === 'confirm' && answer.confirmed) await run('delete');
}

// Main clears without asking, so the user confirms here first.
async function clearState(): Promise<void> {
  const answer = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('editor.artifact.clearStateTitle', { title: title.value }),
    message: t('editor.artifact.clearStateMessage'),
    confirmLabel: t('editor.artifact.clearStateConfirm'),
    cancelLabel: t('editor.artifact.cancel'),
    danger: true,
  });
  if (answer.kind === 'confirm' && answer.confirmed) await run('clearState');
}

// Reconnecting and an open access ask: the view's last frame, fetched once per frame id, since no editor-state publish carries it.
const lastFrame = ref<string | null>(null);
const framed = computed(() => artifact.value.status === 'reconnecting' || accessAsk.value !== undefined);
const lastFrameId = computed(() => (framed.value ? artifact.value.lastFrameId : undefined));
watch(lastFrameId, (id) => {
  lastFrame.value = null;
  if (id === undefined) return;
  props.api.artifactLastFrame(props.tab.id).then((frame) => {
    if (lastFrameId.value === id) lastFrame.value = frame;
  }, (error: unknown) => console.error('[artifact] the last frame did not load', error));
}, { immediate: true });

let stopBounds: (() => void) | undefined;
let rootObserver: ResizeObserver | undefined;
onMounted(() => {
  if (root.value) {
    rootObserver = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width !== undefined && width > 0) widthRem.value = width / remPx(1);
    });
    rootObserver.observe(root.value);
  }
  const element = stage.value;
  if (!element) return;
  // Main shows the page over the stage only while it is ready; a hidden editor pane (display: none) measures empty.
  const neighbours = [...document.querySelectorAll<HTMLElement>('[data-testid="title-bar"], [data-testid="layout-grid"], [data-testid^="grid-pane-"]')];
  stopBounds = watchContentBounds(element, neighbours, (bounds) => {
    props.api.reportArtifactBounds(bounds.width > 0 && bounds.height > 0 ? { tabId: props.tab.id, ...bounds, radius: 0 } : null);
  });
});
onBeforeUnmount(() => {
  rootObserver?.disconnect();
  stopBounds?.();
  props.api.reportArtifactBounds(null);
});

const STATUS_BUTTON = 'd-press h-8 gap-1.5 rounded-9 px-3.5 text-12.5 focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.5';
const OUTLINE_BUTTON = cn(STATUS_BUTTON, 'border-(--d-border2) bg-transparent text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text)');
// A button of the bars over the page: the design's medium button.
const BAR_BUTTON = cn(TOOLBAR_BUTTON, 'h-7 px-2.5');
const STATE_ICON = 'd-state-icon flex size-10 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-faint-text)';
</script>

<template>
  <div
    ref="root"
    data-testid="artifact-tab"
    :data-status="artifact.status"
    role="group"
    :aria-label="t('editor.artifact.label')"
    class="@container/artifact absolute inset-0 flex flex-col"
  >
    <div
      role="group"
      :aria-label="t('editor.artifact.toolbar')"
      data-testid="artifact-toolbar"
      class="flex min-h-8 shrink-0 items-center gap-1 border-b border-(--d-border) bg-(--d-panel) py-0.75 ps-2 pe-2"
    >
      <!-- The tab strip shows the title; the heading keeps it for screen readers' heading navigation. -->
      <h1
        data-testid="artifact-title"
        class="sr-only"
      >
        {{ title }}
      </h1>
      <Button
        v-if="hostTitle !== undefined"
        variant="ghost"
        data-testid="artifact-chat-crumb"
        class="d-press h-6 max-w-80 min-w-0 flex-[0_1_auto] gap-1.25 rounded-5 px-1.25 text-12 font-normal text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3.25"
        :aria-label="t('editor.artifact.hostChat', { title: hostTitle })"
        :title="t('editor.artifact.hostChatTitle', { title: hostTitle })"
        :aria-disabled="busy('focusHost')"
        @click="run('focusHost')"
      >
        <MessageSquare aria-hidden="true" />
        <span
          aria-hidden="true"
          class="min-w-0 truncate"
        >{{ hostTitle }}</span>
      </Button>
      <ChevronRight
        v-if="hostTitle !== undefined && artifact.version !== undefined"
        data-testid="artifact-crumb-separator"
        aria-hidden="true"
        class="size-3 flex-none text-(--d-faint-text)"
      />
      <Button
        v-if="artifact.version !== undefined"
        ref="versionButton"
        variant="ghost"
        data-testid="artifact-version"
        :class="cn(TOOLBAR_BUTTON, 'h-5.5 flex-none gap-0.75 rounded-full px-2 font-mono text-11 aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text) [&_svg]:size-3')"
        :aria-label="t('editor.artifact.version', { n: artifact.version })"
        aria-haspopup="dialog"
        :aria-expanded="historyOpen"
        @click="openHistory"
      >
        <Transition
          name="t-swap"
          mode="out-in"
        >
          <span
            :key="artifact.version"
            data-testid="artifact-version-number"
            class="tabular-nums"
          >v{{ artifact.version }}</span>
        </Transition>
        <ChevronDown aria-hidden="true" />
      </Button>
      <span
        v-if="artifact.imported"
        data-testid="artifact-imported"
        :title="t('editor.artifact.importedTitle')"
        class="d-badge-pop d-tone-info ms-1 inline-flex h-4.5 flex-none items-center gap-1 rounded-full bg-(--tone)/16 px-1.75 text-10.5 font-medium"
      >
        <Package
          aria-hidden="true"
          class="size-2.75"
        />{{ t('editor.artifact.imported') }}
      </span>
      <span class="flex-1" />
      <Button
        v-for="action in layout.inline"
        :key="action.id"
        variant="ghost"
        :data-testid="`artifact-${action.id}`"
        :class="cn(TOOLBAR_BUTTON, 'w-6.5 px-0')"
        :aria-label="action.label"
        :title="action.title"
        :aria-disabled="busy(action.id) ?? (action.disabled || undefined)"
        :aria-busy="busy(action.id)"
        @click="action.disabled || run(action.id)"
      >
        <component
          :is="action.icon"
          aria-hidden="true"
          :class="action.id === 'reload' && 'transition-transform duration-500 ease-(--ease-spring)'"
          :style="action.id === 'reload' ? { transform: `rotate(${turns * 360}deg)` } : undefined"
        />
      </Button>
      <Button
        ref="moreButton"
        variant="ghost"
        data-testid="artifact-more"
        :class="cn(TOOLBAR_BUTTON, 'w-6.5 px-0 aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text)')"
        :aria-label="t('editor.artifact.more')"
        :title="t('editor.artifact.more')"
        aria-haspopup="menu"
        :aria-expanded="menuOpener === 'more'"
        @click="openMore('more')"
      >
        <Ellipsis aria-hidden="true" />
      </Button>
    </div>

    <Transition
      name="t-strip"
      @before-leave="leaveInert"
    >
      <div
        v-if="accessAsk && askText"
        :key="accessAsk.id"
        ref="askBar"
        role="alertdialog"
        :aria-labelledby="askTitleId"
        :aria-describedby="askDetailId"
        data-testid="artifact-access-ask"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-warning-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_10%,var(--d-bg))] py-2 ps-3.5 pe-2.5 text-12 text-(--d-text)"
      >
        <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-2.5">
          <component
            :is="askText.icon"
            aria-hidden="true"
            class="size-3.5 flex-none text-(--d-warning-text)"
          />
          <p class="m-0 min-w-0 wrap-anywhere">
            <strong
              :id="askTitleId"
              class="font-semibold"
            >{{ askText.title }}</strong> <span
              :id="askDetailId"
              class="text-(--d-muted)"
            >{{ askText.detail }}</span>
          </p>
        </div>
        <div class="ms-auto flex items-center gap-1.5">
          <Button
            ref="denyButton"
            variant="ghost"
            data-testid="artifact-access-deny"
            :class="cn(BAR_BUTTON, 'border border-(--d-border2) text-(--d-text)')"
            :aria-disabled="busy('denyAccess')"
            :aria-busy="busy('denyAccess')"
            @click="answer('denyAccess')"
          >
            {{ t('editor.artifact.deny') }}
          </Button>
          <Button
            variant="ghost"
            data-testid="artifact-access-allow"
            :class="cn(BAR_BUTTON, 'bg-(--d-accent-fill) font-semibold text-(--d-on-accent) hover:bg-(--d-accent-fill) hover:text-(--d-on-accent) hover:brightness-110 aria-disabled:hover:bg-(--d-accent-fill) aria-disabled:hover:text-(--d-on-accent)')"
            :aria-disabled="busy('allowAccess')"
            :aria-busy="busy('allowAccess')"
            @click="allowAccess"
          >
            {{ t('editor.artifact.allow') }}
          </Button>
        </div>
      </div>
    </Transition>
    <Transition name="t-strip">
      <div
        v-if="pageErrors"
        ref="errorBar"
        role="alert"
        data-testid="artifact-errors"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-danger-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_10%,var(--d-bg))] py-2 ps-3.5 pe-2.5 text-12 text-(--d-text)"
      >
        <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-2.5">
          <CircleAlert
            aria-hidden="true"
            class="size-3.5 flex-none text-(--d-danger-text)"
          />
          <p class="m-0 flex min-w-0 flex-col gap-0.5">
            <strong class="font-semibold">{{ t('editor.artifact.errors', { n: pageErrors.lines.length }, pageErrors.lines.length) }}</strong>
            <code
              dir="ltr"
              data-testid="artifact-errors-first"
              class="max-w-full self-start truncate rounded-sm bg-(--d-hover) px-1 font-mono text-11 text-(--d-text)"
              :title="visibleText(pageErrors.lines[0] ?? '')"
            >{{ visibleText(pageErrors.lines[0] ?? '') }}</code>
          </p>
        </div>
        <div class="ms-auto flex items-center gap-1.5">
          <Button
            variant="ghost"
            data-testid="artifact-errors-console"
            :class="cn(TOOLBAR_BUTTON, 'h-7 px-2.5 aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text)')"
            :aria-expanded="consoleOpen"
            :aria-controls="consoleId"
            @click="consoleOpen = !consoleOpen"
          >
            <Terminal aria-hidden="true" />{{ consoleOpen ? t('editor.artifact.hideConsole') : t('editor.artifact.showConsole') }}
          </Button>
          <Button
            variant="ghost"
            data-testid="artifact-errors-fix"
            :class="cn(TOOLBAR_BUTTON, 'd-tone-danger h-7 bg-(--tone)/15 px-2.5 font-semibold text-(--d-danger-text) hover:bg-(--tone)/24 hover:text-(--d-danger-text) aria-disabled:hover:bg-(--tone)/15 aria-disabled:hover:text-(--d-danger-text)')"
            :aria-disabled="busy('fixWithAgent')"
            :aria-busy="busy('fixWithAgent')"
            @click="run('fixWithAgent')"
          >
            <Wrench aria-hidden="true" />{{ t('editor.artifact.fixWithAgent') }}
          </Button>
          <Button
            variant="ghost"
            data-testid="artifact-errors-dismiss"
            :class="cn(TOOLBAR_BUTTON, 'w-6.5 px-0')"
            :aria-label="t('editor.artifact.dismissErrors')"
            :title="t('editor.artifact.dismissErrors')"
            @click="run('dismissErrors')"
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
    </Transition>
    <Transition name="t-strip">
      <pre
        v-show="pageErrors && consoleOpen"
        :id="consoleId"
        ref="consoleLines"
        dir="ltr"
        tabindex="0"
        role="region"
        :aria-label="t('editor.artifact.console')"
        data-testid="artifact-console"
        class="m-0 max-h-32 shrink-0 overflow-auto border-b border-(--d-border) bg-(--d-code) px-3.5 py-2 font-mono text-11/relaxed whitespace-pre-wrap break-all text-(--d-danger-text) focus-visible:outline-1 focus-visible:-outline-offset-1 focus-visible:outline-(--d-accent-fill)"
      ><span
        v-for="(line, index) in pageErrors?.lines ?? []"
        :key="index"
        class="block"
      ><span aria-hidden="true">✕ </span>{{ visibleText(line) }}</span></pre>
    </Transition>
    <Transition name="t-strip">
      <div
        v-if="importedNotice"
        ref="noticeBar"
        role="note"
        data-testid="artifact-imported-notice"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-info-fill)_35%,transparent)] bg-[color-mix(in_srgb,var(--d-info-fill)_9%,var(--d-bg))] py-2 ps-3.5 pe-2.5 text-12 text-(--d-text)"
      >
        <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-2.5">
          <Package
            aria-hidden="true"
            class="size-3.5 flex-none text-(--d-info-text)"
          />
          <p class="m-0 min-w-0">
            <strong class="font-semibold">{{ t('editor.artifact.importedNotice') }}</strong> <span class="text-(--d-muted)">{{ noticeDetail }}</span>
          </p>
        </div>
        <Button
          variant="ghost"
          data-testid="artifact-imported-notice-dismiss"
          :class="cn(BAR_BUTTON, 'ms-auto')"
          @click="run('dismissImportedNotice')"
        >
          {{ t('editor.artifact.gotIt') }}
        </Button>
      </div>
    </Transition>

    <!-- Main lays the page's view over exactly this element while the page is ready; the states below show only while it does not. -->
    <div
      ref="stage"
      data-testid="artifact-stage"
      class="relative min-h-0 flex-1 bg-(--d-bg)"
    >
      <PageStandIn
        :api="api"
        :tab-id="tab.id"
        :shows="artifact.status === 'ready' && !accessAsk"
      />
      <!-- The dim sits on the wrapper, since d-fade-in's fill holds the image's own opacity at 1. -->
      <div
        v-if="framed && lastFrame"
        data-testid="artifact-last-frame"
        class="absolute inset-0 opacity-(--d-opacity-disabled)"
      >
        <img
          :src="lastFrame"
          alt=""
          class="d-fade-in size-full object-cover object-top-left saturate-60"
        >
      </div>
      <!-- One live region for the tab's life, since screen readers skip a region inserted with its text. -->
      <div
        role="status"
        data-testid="artifact-status"
        class="pointer-events-none absolute inset-0"
      >
        <span class="sr-only">{{ noticeSpoken }}</span>
        <Transition
          name="t-fade"
          mode="out-in"
        >
          <div
            v-if="artifact.status !== 'ready'"
            :key="artifact.status"
            data-testid="artifact-status-card"
            :data-status="artifact.status"
            class="pointer-events-auto absolute inset-0 flex flex-col items-center justify-center gap-2.5 p-6 text-center"
          >
            <div
              v-if="artifact.status === 'reconnecting'"
              class="flex max-w-96 flex-col items-center gap-1.5 rounded-xl border border-(--d-border) bg-[color-mix(in_srgb,var(--d-panel)_92%,transparent)] px-4 py-3 shadow-(--d-shadow)"
            >
              <span :class="STATE_ICON">
                <LoaderCircle
                  aria-hidden="true"
                  class="d-spinning size-5"
                />
              </span>
              <h2 class="m-0 text-13.5 font-semibold text-(--d-text)">
                {{ t('editor.artifact.reconnectingTitle', { host }) }}
              </h2>
              <p class="m-0 max-w-88 text-12.5 text-pretty text-(--d-muted)">
                {{ t('editor.artifact.reconnectingBody', { host }) }}
              </p>
            </div>
            <template v-else-if="artifact.status === 'loading'">
              <span :class="STATE_ICON">
                <LoaderCircle
                  aria-hidden="true"
                  class="d-spinning size-5"
                />
              </span>
              <h2 class="m-0 text-13.5 font-semibold text-(--d-text)">
                {{ t('editor.artifact.loading', { title }) }}
              </h2>
              <p
                v-if="artifact.path"
                dir="ltr"
                data-testid="artifact-path"
                class="m-0 max-w-full truncate font-mono text-11 text-(--d-faint-text)"
                :title="visibleText(artifact.path)"
              >
                {{ visibleText(artifact.path) }}
              </p>
            </template>
            <template v-else-if="artifact.status === 'removed'">
              <span :class="STATE_ICON">
                <FileX
                  aria-hidden="true"
                  class="size-5"
                />
              </span>
              <h2 class="m-0 text-13.5 font-semibold text-(--d-text)">
                {{ t('editor.artifact.removedTitle') }}
              </h2>
              <p class="m-0 max-w-88 text-12.5 text-pretty text-(--d-muted)">
                {{ artifact.hostName === undefined ? t('editor.artifact.removedBody', { title }) : t('editor.artifact.removedBodyRemote', { title, host }) }}
              </p>
              <div class="flex flex-wrap justify-center gap-2">
                <Button
                  variant="outline"
                  data-testid="artifact-close-tab"
                  :class="OUTLINE_BUTTON"
                  @click="closeTab"
                >
                  {{ t('editor.artifact.closeTab') }}
                </Button>
                <Button
                  variant="ghost"
                  data-testid="artifact-show-gallery"
                  :class="cn(STATUS_BUTTON, 'bg-(--d-info-fill)/15 text-(--d-info-text) hover:bg-(--d-info-fill)/25 hover:text-(--d-info-text)')"
                  :aria-disabled="busy('showGallery')"
                  :aria-busy="busy('showGallery')"
                  @click="run('showGallery')"
                >
                  <LayoutGrid aria-hidden="true" />{{ t('editor.artifact.showGallery') }}
                </Button>
              </div>
            </template>
            <template v-else-if="artifact.status === 'updateServer'">
              <span :class="STATE_ICON">
                <Server
                  aria-hidden="true"
                  class="size-5 text-(--d-warning-text)"
                />
              </span>
              <h2 class="m-0 text-13.5 font-semibold text-(--d-text)">
                {{ t('editor.artifact.updateServerTitle', { host }) }}
              </h2>
              <p class="m-0 max-w-88 text-12.5 text-pretty text-(--d-muted)">
                {{ t('editor.artifact.updateServerBody', { host }) }}
              </p>
              <Button
                data-testid="artifact-update-server"
                :class="cn(STATUS_BUTTON, 'bg-(--d-accent-fill) font-semibold text-(--d-on-accent) hover:bg-(--d-accent-fill) hover:brightness-110')"
                :aria-disabled="busy('updateServer')"
                :aria-busy="busy('updateServer')"
                @click="run('updateServer')"
              >
                {{ t('editor.artifact.updateServer') }}
              </Button>
            </template>
            <template v-else>
              <span :class="STATE_ICON">
                <CircleAlert
                  aria-hidden="true"
                  class="size-5 text-(--d-warning-text)"
                />
              </span>
              <h2 class="m-0 text-13.5 font-semibold text-(--d-text)">
                {{ t('editor.artifact.stoppedTitle') }}
              </h2>
              <p class="m-0 max-w-88 text-12.5 text-pretty text-(--d-muted)">
                {{ t('editor.artifact.stoppedBody') }}
              </p>
              <Button
                variant="outline"
                data-testid="artifact-stopped-reload"
                :class="OUTLINE_BUTTON"
                :aria-disabled="busy('reload')"
                :aria-busy="busy('reload')"
                @click="run('reload')"
              >
                <RotateCw aria-hidden="true" />{{ t('editor.artifact.reload') }}
              </Button>
            </template>
          </div>
        </Transition>
      </div>
    </div>

    <div
      data-testid="artifact-statusline"
      class="flex h-6 shrink-0 items-center gap-3 overflow-hidden border-t border-(--d-border) bg-(--d-panel) px-3 text-11 whitespace-nowrap text-(--d-faint-text)"
    >
      <span class="inline-flex items-center gap-1.25">
        <span
          aria-hidden="true"
          class="size-1.5 rounded-full bg-(--d-success-fill) shadow-[0_0_0.375rem_var(--d-success-fill)]"
        />{{ t('editor.artifact.sandboxed') }}
      </span>
      <!-- Hidden below OVERFLOW_BELOW_REM (artifact-toolbar.ts), the width where the toolbar's overflow moves into More. -->
      <i18n-t
        v-if="stateSize !== undefined"
        keypath="editor.artifact.savedState"
        scope="global"
        tag="span"
        data-testid="artifact-state-size"
        class="@max-[28rem]/artifact:hidden"
      >
        <template #size>
          <Transition
            :name="stateGrew ? 't-swap' : 't-swap-down'"
            mode="out-in"
          >
            <span
              :key="stateSize"
              data-testid="artifact-state-size-value"
              class="tabular-nums"
            >{{ stateSize }}</span>
          </Transition>
        </template>
      </i18n-t>
      <span
        v-if="artifact.stateUpdateServer"
        data-testid="artifact-state-update"
        class="inline-flex min-w-0 items-center gap-1.5"
      >
        <span
          class="min-w-0 truncate"
          :title="t('editor.artifact.stateUpdateServer', { host })"
        >{{ t('editor.artifact.stateUpdateServer', { host }) }}</span>
        <Button
          variant="ghost"
          data-testid="artifact-state-update-server"
          class="d-press h-5 flex-none rounded-6 px-1.5 text-11 font-medium text-(--d-accent-text) hover:bg-(--d-hover) hover:text-(--d-accent-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled)"
          :aria-disabled="busy('updateServer')"
          :aria-busy="busy('updateServer')"
          @click="run('updateServer')"
        >
          {{ t('editor.artifact.updateServer') }}
        </Button>
      </span>
      <Button
        v-if="accessList !== undefined"
        variant="ghost"
        data-testid="artifact-access-list"
        class="d-press -mx-1 h-5 gap-1.25 rounded-6 px-1 text-11 font-normal text-(--d-faint-text) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 @max-[28rem]/artifact:hidden [&_svg]:size-3"
        aria-haspopup="menu"
        :aria-expanded="menuOpener === 'access'"
        @click="openMore('access')"
      >
        <Shield aria-hidden="true" />{{ accessList }}
      </Button>
    </div>
  </div>
</template>

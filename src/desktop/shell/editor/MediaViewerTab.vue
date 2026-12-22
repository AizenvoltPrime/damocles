<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, FileWarning, FileX2, FolderSearch, LoaderCircle, RotateCw } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { ContentBounds, DamoclesShellApi, ShellEditorTab, ShellMediaViewer } from '../../preload/shell-channels';
import { watchContentBounds } from '../content-bounds';
import { tabFileName } from './editor-place';
import { fileSize } from './file-size';
import OfflinePlaceholder from './OfflinePlaceholder.vue';
import PageStandIn from './PageStandIn.vue';

const props = defineProps<{ api: DamoclesShellApi; tab: ShellEditorTab & { viewer: ShellMediaViewer } }>();
const { t, locale } = useI18n();

const viewer = computed(() => props.tab.viewer);
const name = computed(() => tabFileName(props.tab));
const stage = ref<HTMLElement | null>(null);
const card = ref<HTMLElement | null>(null);
const remoteHost = computed(() => viewer.value.status === 'offline' || viewer.value.status === 'oldServer');

// Extensions that never carry a picture; the others say video until the stream shows there is none.
const AUDIO_EXTENSIONS: ReadonlySet<string> = new Set(['mp3', 'm4a', 'aac', 'wav', 'oga', 'opus', 'flac']);
const audioLike = computed(() => viewer.value.media === 'audio'
  || (viewer.value.media === undefined && AUDIO_EXTENSIONS.has(name.value.split('.').at(-1)?.toLowerCase() ?? '')));

const statusText = computed(() => {
  switch (viewer.value.status) {
    case 'loading': return audioLike.value ? t('editor.media.loadingAudio') : t('editor.media.loadingVideo');
    case 'unsupported': return t('editor.media.unsupported');
    case 'readError': return t('editor.loadFailed', { name: name.value });
    default: return '';
  }
});

const twoDigits = computed(() => new Intl.NumberFormat(locale.value, { minimumIntegerDigits: 2, useGrouping: false }));
function clock(durationMs: number): string {
  const seconds = Math.floor(durationMs / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((part) => twoDigits.value.format(part)).join(':');
}

// "1920 × 1080 · 00:02:21 · 50.7 MB"; audio has no size; a length the stream does not know (0) is left out.
const meta = computed(() => {
  const { status, media, width, height, durationMs, sizeBytes } = viewer.value;
  if (status !== 'ready' || media === undefined) return undefined;
  const plain = new Intl.NumberFormat(locale.value, { useGrouping: false });
  const parts = [
    ...(media === 'video' && width !== undefined && height !== undefined ? [t('editor.media.dimensions', { width: plain.format(width), height: plain.format(height) })] : []),
    ...(durationMs !== undefined && durationMs > 0 ? [clock(durationMs)] : []),
    ...(sizeBytes !== undefined ? [fileSize(sizeBytes, locale.value)] : []),
  ];
  return parts.length === 0 ? undefined : parts.join(' · ');
});

// A reload in flight keeps its button focusable (aria-disabled) and refuses a second click.
const reloading = ref(false);
async function reload(): Promise<void> {
  if (reloading.value) return;
  reloading.value = true;
  try {
    await props.api.viewerAction({ tabId: props.tab.id, action: 'reload' });
  } catch (error) {
    // Main toasts a failure the user should see.
    console.error('[media viewer] main refused reload', error);
  } finally {
    reloading.value = false;
  }
}

const diskStrip = ref<HTMLElement | null>(null);
const statusCard = ref<HTMLElement | null>(null);
const placeholder = ref<InstanceType<typeof OfflinePlaceholder> | null>(null);

function focusView(): void {
  stage.value?.querySelector<HTMLElement>('[data-testid="page-stand-in"]')?.focus();
}

// Focus on what is about to leave goes to the view's stop rather than to nowhere; these run before the render that removes it.
function keepFocusFrom(leaving: Element | null | undefined): void {
  if (leaving?.contains(document.activeElement)) focusView();
}
watch(() => viewer.value.disk, () => keepFocusFrom(diskStrip.value));
watch(() => viewer.value.status, () => keepFocusFrom(statusCard.value));
// The view's stop comes back with the card, after the render that removes the placeholder.
watch(remoteHost, (now) => {
  if (now || !(placeholder.value?.$el as Element | undefined)?.contains(document.activeElement)) return;
  void nextTick(focusView);
});

// The card's corner radius inside its border, in CSS px, which main rounds the view's corners to.
function cardInnerRadius(): number {
  const element = card.value;
  if (!element) return 0;
  const style = getComputedStyle(element);
  return Math.max(0, (Number.parseFloat(style.borderTopLeftRadius) || 0) - (Number.parseFloat(style.borderTopWidth) || 0));
}

// Main covers the stage with the view only while the file plays and the stage has room; otherwise the shell's state shows,
// and a hidden editor pane (display: none) measures empty.
let lastBounds: ContentBounds | undefined;
function report(): void {
  const bounds = lastBounds;
  const shown = bounds !== undefined && bounds.width > 0 && bounds.height > 0 && viewer.value.status === 'ready';
  props.api.reportViewerBounds(shown ? { tabId: props.tab.id, ...bounds, radius: cardInnerRadius() } : null);
}

let stopBounds: (() => void) | undefined;
let watched: HTMLElement | null | undefined;
function watchStage(element: HTMLElement | null): void {
  if (element === watched) return;
  watched = element;
  stopBounds?.();
  stopBounds = undefined;
  lastBounds = undefined;
  if (!element) {
    report();
    return;
  }
  const neighbours = [...document.querySelectorAll<HTMLElement>('[data-testid="title-bar"], [data-testid="layout-grid"], [data-testid^="grid-pane-"]')];
  stopBounds = watchContentBounds(element, neighbours, (bounds) => {
    lastBounds = bounds;
    report();
  });
}
// The card leaves while the host is offline or too old, and comes back with a new stage.
watch(stage, watchStage, { flush: 'post' });
watch(() => viewer.value.status, report);
onMounted(() => watchStage(stage.value));
onBeforeUnmount(() => {
  stopBounds?.();
  props.api.reportViewerBounds(null);
});

// The basis is the message's readable measure: with less room beside it, the button wraps below.
const STRIP_MESSAGE = 'flex min-w-0 flex-[1_1_18rem] items-center gap-3';
const STRIP_BUTTON = 'd-press h-6.5 shrink-0 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-2.5 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.25';
const CARD_BUTTON = 'd-press h-7 gap-1.5 rounded-7 border-(--d-border2) bg-(--d-card) px-3 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.5';
</script>

<template>
  <div
    data-testid="media-viewer-tab"
    class="absolute inset-0 flex flex-col"
  >
    <!-- One live region for the tab's life, since screen readers skip a region inserted with its text. -->
    <p
      role="status"
      data-testid="media-viewer-announcer"
      class="sr-only"
    >
      {{ statusText }}
    </p>
    <Transition name="t-up">
      <!-- The changed file is read no more, so the view stays paused until Reload loads the new version. -->
      <div
        v-if="viewer.disk === 'changed'"
        ref="diskStrip"
        role="alert"
        data-testid="media-viewer-changed"
        class="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-[color-mix(in_srgb,var(--d-warning-fill)_35%,transparent)] bg-(--strip-warning) px-3.5 py-1.75"
      >
        <div :class="STRIP_MESSAGE">
          <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--d-warning-fill)_18%,transparent)] text-(--d-warning-text)">
            <FileWarning
              aria-hidden="true"
              class="size-3.5"
            />
          </span>
          <!-- One line, so the space between the sentences survives the template's whitespace condensing. -->
          <p class="min-w-0 flex-1 text-12 wrap-anywhere text-(--d-text)">
            <span class="font-semibold">{{ t('editor.conflict.title', { name }) }}</span> <span class="text-(--d-muted)">{{ t('editor.media.changed') }}</span>
          </p>
        </div>
        <Button
          size="sm"
          variant="outline"
          data-testid="media-viewer-reload"
          :class="[STRIP_BUTTON, 'ms-auto']"
          :aria-disabled="reloading || undefined"
          :aria-busy="reloading || undefined"
          @click="reload"
        >
          <RotateCw aria-hidden="true" />{{ t('editor.media.reload') }}
        </Button>
      </div>
      <div
        v-else-if="viewer.disk === 'deleted'"
        ref="diskStrip"
        role="alert"
        data-testid="media-viewer-deleted"
        class="flex shrink-0 items-center gap-3 border-b border-[color-mix(in_srgb,var(--d-danger-fill)_35%,transparent)] bg-(--strip-danger) px-3.5 py-1.75"
      >
        <span class="flex size-6 shrink-0 items-center justify-center rounded-md bg-[color-mix(in_srgb,var(--d-danger-fill)_18%,transparent)] text-(--d-danger-text)">
          <FileX2
            aria-hidden="true"
            class="size-3.5"
          />
        </span>
        <p class="min-w-0 flex-1 text-12 wrap-anywhere text-(--d-text)">
          <span class="font-semibold">{{ t('editor.media.deleted') }}</span> <span class="text-(--d-muted)">{{ t('editor.media.stopped') }}</span>
        </p>
      </div>
    </Transition>

    <OfflinePlaceholder
      v-if="remoteHost"
      ref="placeholder"
      class="min-h-0 flex-1"
      :api="api"
      :host-name="viewer.hostName ?? ''"
      :host-id="viewer.hostId"
      :update-text="viewer.status === 'oldServer' ? t('editor.media.updateServer', { host: viewer.hostName ?? '' }) : undefined"
    />
    <!-- The view sits in a rounded card inset from the pane, with the meta line under it in the shell. -->
    <div
      v-else
      class="flex min-h-0 flex-1 flex-col items-center gap-2 bg-(--d-pane-editor) p-3.5"
    >
      <div
        ref="card"
        role="group"
        :aria-label="t('editor.media.label')"
        data-testid="media-viewer-card"
        :data-status="viewer.status"
        class="relative min-h-0 w-full flex-1 overflow-hidden rounded-10 border border-(--d-border) bg-(--d-panel) shadow-[0_0.75rem_2rem_-1.25rem_var(--d-scrim)]"
      >
        <!-- Main lays the view over exactly this element and rounds its corners to the card's; the states below show only
             while main shows no view. -->
        <div
          ref="stage"
          data-testid="media-viewer-stage"
          class="absolute inset-0 rounded-[inherit]"
        >
          <PageStandIn
            :api="api"
            :tab-id="tab.id"
            :shows="viewer.status === 'ready'"
          />
          <Transition
            name="t-fade"
            mode="out-in"
          >
            <div
              v-if="viewer.status !== 'ready'"
              :key="viewer.status"
              ref="statusCard"
              :aria-hidden="viewer.status === 'loading' ? 'true' : undefined"
              data-testid="media-viewer-status"
              :data-status="viewer.status"
              class="absolute inset-0 flex flex-col items-center justify-center gap-2.5 overflow-auto p-6 text-center"
            >
              <span class="d-state-icon flex size-10 shrink-0 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-bg) text-(--d-faint-text)">
                <LoaderCircle
                  v-if="viewer.status === 'loading'"
                  aria-hidden="true"
                  class="d-spinning size-5"
                />
                <FileX2
                  v-else-if="viewer.status === 'unsupported'"
                  aria-hidden="true"
                  class="size-5"
                />
                <CircleAlert
                  v-else
                  aria-hidden="true"
                  class="size-5 text-(--d-danger-text)"
                />
              </span>
              <template v-if="viewer.status === 'unsupported'">
                <p class="text-12.5 font-medium text-(--d-text)">
                  {{ statusText }}
                </p>
                <p class="max-w-80 text-11.5 text-pretty text-(--d-muted)">
                  {{ t('editor.media.unsupportedDetail') }}
                  <span
                    v-if="viewer.sizeBytes !== undefined"
                    dir="ltr"
                  >{{ fileSize(viewer.sizeBytes, locale) }}</span>
                </p>
                <Button
                  v-if="tab.revealable"
                  size="sm"
                  variant="outline"
                  data-testid="media-viewer-reveal"
                  :class="['mt-1', CARD_BUTTON]"
                  @click="api.editorTab({ action: 'revealInExplorer', tabId: tab.id })"
                >
                  <FolderSearch aria-hidden="true" />{{ t('editor.menu.revealInExplorer') }}
                </Button>
              </template>
              <template v-else>
                <p class="max-w-80 text-12.5 text-pretty text-(--d-muted)">
                  {{ statusText }}
                </p>
                <Button
                  v-if="viewer.status === 'readError'"
                  size="sm"
                  variant="outline"
                  data-testid="media-viewer-retry"
                  :class="['mt-1', CARD_BUTTON]"
                  :aria-disabled="reloading || undefined"
                  :aria-busy="reloading || undefined"
                  @click="reload"
                >
                  <RotateCw aria-hidden="true" />{{ t('editor.media.retry') }}
                </Button>
              </template>
            </div>
          </Transition>
        </div>
      </div>
      <p
        v-if="meta !== undefined"
        dir="ltr"
        data-testid="media-viewer-meta"
        class="max-w-full shrink-0 truncate font-mono text-11 text-(--d-faint-text)"
      >
        {{ meta }}
      </p>
    </div>
  </div>
</template>

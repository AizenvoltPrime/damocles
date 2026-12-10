<script setup lang="ts">
import { computed, nextTick, ref, useId, useTemplateRef } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, ChevronRight, ExternalLink, Import, LayoutGrid, MoreHorizontal, Paperclip, Search, Trash2, Upload, X } from 'lucide-vue-next';
import type { ArtifactList, ArtifactListRow } from '@shared/types/artifacts';
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import { MENU_CONTENT, MENU_ITEM } from '@/components/chat-header/menuStyles';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { remPx } from '@/composables/useRemPx';
import { highlightFirstMatch } from '@/utils/highlightMatches';
import { artifactAge } from './artifact-age';
import { artifactCount } from './artifact-count';

// The chat header's Artifacts button and its panel: this chat's artifacts, then the project's others, with search, row actions
// and the way to the gallery tab.
const props = defineProps<{
  list: ArtifactList;
  compact: boolean;
  /** The header folded the button into its More menu: the panel opens under `anchor` and gives focus back to it. */
  folded?: boolean;
  anchor?: HTMLElement | null;
}>();
const emit = defineEmits<{ askForDashboard: [] }>();

const { t, locale } = useI18n();
const { postMessage } = usePlatformBridge();
const ids = useId();

const open = defineModel<boolean>('open', { default: false });
const query = ref('');
const buttonRef = useTemplateRef<HTMLButtonElement>('button');
const searchRef = useTemplateRef<HTMLInputElement>('search');
const listRef = useTemplateRef<HTMLElement>('list');
// the row whose More menu is open, so its actions stay shown
const menuFor = ref<string | null>(null);
// the row the delete confirmation names; kept while it closes so its title stays through the exit
const deleteTarget = ref<ArtifactListRow | null>(null);
const deleteOpen = ref(false);
// where focus goes when the delete confirmation closes
let focusAfterDelete: (() => void) | null = null;

const project = computed(() => props.list.projectName);
const count = computed(() => artifactCount(props.list));
const needle = computed(() => query.value.trim().toLowerCase());

function chatLabel(row: ArtifactListRow): string {
  if (row.chatDeleted) return t('artifacts.deletedChat');
  return row.chatTitle ?? t('artifacts.untitledChat');
}

const shown = computed(() => props.list.rows.filter((row) => !needle.value
  || row.title.toLowerCase().includes(needle.value)
  || chatLabel(row).toLowerCase().includes(needle.value)));
const groups = computed(() => [
  { key: 'thisChat', heading: t('artifacts.gallery.thisChat'), rows: shown.value.filter((row) => row.thisChat) },
  { key: 'otherChats', heading: t('artifacts.gallery.otherChats', { project: project.value }), rows: shown.value.filter((row) => !row.thisChat) },
].filter((group) => group.rows.length > 0));

const highlight = (text: string): string => highlightFirstMatch(text, query.value.trim());

function rowButtons(): HTMLElement[] {
  return [...(listRef.value?.querySelectorAll<HTMLElement>('[data-artifact-open]') ?? [])];
}

function focusSearch(): void {
  searchRef.value?.focus();
}

// The button is an anchor, not reka's trigger, whose id would name the dialog in place of "Artifacts in <project>"; so it
// toggles the panel itself, and takes focus back when the panel closes with focus inside it.
function onInteractOutside(event: Event): void {
  if (event.target instanceof Node && buttonRef.value?.contains(event.target)) event.preventDefault();
}

function onCloseAutoFocus(event: Event): void {
  event.preventDefault();
  const active = document.activeElement;
  if (active === null || active === document.body || active.closest('[data-artifact-gallery]')) (buttonRef.value ?? props.anchor)?.focus();
}

function onOpenAutoFocus(event: Event): void {
  event.preventDefault();
  void nextTick(() => (searchRef.value ?? listRef.value?.querySelector<HTMLElement>('button'))?.focus());
}

// Arrow keys walk the rows' open buttons; up from the first row returns to the search.
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const buttons = rowButtons();
  if (buttons.length === 0) return;
  const active = document.activeElement;
  const fromRow = active instanceof HTMLElement ? active.closest('[data-artifact-row]')?.querySelector<HTMLElement>('[data-artifact-open]') : undefined;
  const at = fromRow ? buttons.indexOf(fromRow) : -1;
  if (at < 0 && active !== searchRef.value) return;
  event.preventDefault();
  if (event.key === 'ArrowDown') buttons[Math.min(at + 1, buttons.length - 1)]?.focus();
  else if (at <= 0) focusSearch();
  else buttons[at - 1]?.focus();
}

function openArtifact(row: ArtifactListRow): void {
  open.value = false;
  postMessage({ type: 'openArtifactTab', artifactId: row.artifactId });
}

function attach(row: ArtifactListRow): void {
  postMessage({ type: 'attachArtifact', artifactId: row.artifactId });
}

// Desktop only: main runs the Open dialog and the summary, imports into this chat and toasts any failure.
const bridge = typeof window === 'undefined' ? undefined : window.damoclesBridge;
function importBundle(): void {
  open.value = false;
  bridge?.importBundle();
}

function exportArtifact(row: ArtifactListRow): void {
  open.value = false;
  bridge?.exportArtifact(row.artifactId);
}

function openGalleryTab(): void {
  open.value = false;
  postMessage({ type: 'openArtifactGallery' });
}

function askForDashboard(): void {
  open.value = false;
  emit('askForDashboard');
}

function clearSearch(): void {
  query.value = '';
  focusSearch();
}

function askDelete(row: ArtifactListRow): void {
  deleteTarget.value = row;
  deleteOpen.value = true;
  focusAfterDelete = () => listRef.value?.querySelector<HTMLElement>(`[data-artifact-more="${CSS.escape(row.artifactId)}"]`)?.focus();
}

function confirmDelete(): void {
  const row = deleteTarget.value;
  if (!row) return;
  const buttons = rowButtons();
  const at = buttons.findIndex((button) => button.dataset.artifactOpen === row.artifactId);
  const next = buttons[at + 1] ?? buttons[at - 1];
  focusAfterDelete = () => (next ?? searchRef.value)?.focus();
  deleteOpen.value = false;
  postMessage({ type: 'deleteArtifact', artifactId: row.artifactId });
}

function onDeleteCloseAutoFocus(event: Event): void {
  event.preventDefault();
  const focus = focusAfterDelete;
  focusAfterDelete = null;
  focus?.();
}
</script>

<template>
  <Popover v-model:open="open">
    <PopoverAnchor
      as-child
      v-bind="folded && anchor ? { reference: anchor } : {}"
    >
      <button
        v-if="!folded"
        ref="button"
        type="button"
        class="d-press d-tone-info flex h-7 shrink-0 items-center gap-1.5 rounded-7 ps-2 pe-1.25 text-12 font-medium transition-colors hover:bg-(--tone)/16 focus-visible:ring-1 focus-visible:ring-(--d-info-fill) focus-visible:outline-hidden aria-expanded:bg-(--tone)/24 aria-expanded:shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--tone)_40%,transparent)]"
        :class="compact && 'ps-1.5'"
        aria-haspopup="dialog"
        :aria-expanded="open"
        :aria-label="t('artifacts.gallery.button', { count })"
        :title="t('artifacts.gallery.dialogLabel', { project })"
        data-testid="chat-header-artifacts"
        data-part="action"
        @click="open = !open"
      >
        <AppWindow
          class="size-3.75"
          aria-hidden="true"
        />
        <span
          v-if="!compact"
          aria-hidden="true"
        >{{ t('artifacts.gallery.heading') }}</span>
        <Transition
          name="t-badge"
          mode="out-in"
        >
          <span
            :key="count"
            class="inline-grid h-4.25 min-w-4.25 place-items-center rounded-4xl bg-(--tone)/22 px-1 font-mono text-10.5 text-(--d-info-text)"
            aria-hidden="true"
          >{{ count }}</span>
        </Transition>
      </button>
    </PopoverAnchor>
    <PopoverContent
      side="bottom"
      align="end"
      :side-offset="remPx(0.375)"
      :aria-label="t('artifacts.gallery.dialogLabel', { project })"
      class="flex max-h-[min(34rem,var(--reka-popover-content-available-height))] w-[min(25rem,calc(100vw-1rem))] origin-(--reka-popover-content-transform-origin) flex-col overflow-hidden rounded-xl border-(--d-border2) bg-(--d-card) p-0 text-(--d-text) shadow-(--d-shadow)"
      data-testid="artifact-gallery-panel"
      data-artifact-gallery
      @open-auto-focus="onOpenAutoFocus"
      @close-auto-focus="onCloseAutoFocus"
      @interact-outside="onInteractOutside"
      @keydown="onKeydown"
    >
      <div class="flex items-baseline gap-1.5 ps-3.5 pe-2.5 pt-2.5 pb-2">
        <h2 class="m-0 text-13 font-semibold">
          {{ t('artifacts.gallery.heading') }}
        </h2>
        <span
          class="min-w-0 truncate text-11 text-(--d-faint)"
          aria-hidden="true"
        >{{ project }}</span>
        <button
          v-if="bridge"
          type="button"
          class="d-press ms-auto flex h-6.5 shrink-0 items-center gap-1.5 self-center rounded-7 border border-(--d-border2) px-2.5 text-12 text-(--d-text) hover:bg-(--d-hover) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:outline-hidden"
          :title="t('artifacts.gallery.importTitle')"
          data-testid="artifact-gallery-import"
          @click="importBundle"
        >
          <Import
            class="size-3.5"
            aria-hidden="true"
          />{{ t('artifacts.gallery.import') }}
        </button>
      </div>

      <div
        v-if="list.rows.length > 0"
        class="mx-2.5 mb-1.5 flex h-7.5 items-center gap-2 rounded-8 border border-(--d-border2) bg-(--d-bg) ps-2.5 pe-1 focus-within:border-(--d-accent-fill) focus-within:shadow-[0_0_0_3px_var(--d-accent-soft)]"
      >
        <Search
          class="size-3.5 shrink-0 text-(--d-faint)"
          aria-hidden="true"
        />
        <label
          :for="`${ids}-search`"
          class="sr-only"
        >{{ t('artifacts.gallery.search') }}</label>
        <input
          :id="`${ids}-search`"
          ref="search"
          v-model="query"
          type="search"
          class="h-full min-w-0 flex-1 border-0 bg-transparent text-12 text-(--d-text) focus-visible:outline-hidden placeholder:text-(--d-faint) [&::-webkit-search-cancel-button]:appearance-none"
          :placeholder="t('artifacts.gallery.searchPlaceholder')"
          autocomplete="off"
          spellcheck="false"
          data-testid="artifact-gallery-search"
        >
        <button
          v-if="query !== ''"
          type="button"
          class="d-press flex size-5.5 shrink-0 items-center justify-center rounded-5 text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text)"
          :aria-label="t('artifacts.gallery.clearQuery')"
          @click="clearSearch"
        >
          <X
            class="size-3.5"
            aria-hidden="true"
          />
        </button>
      </div>

      <div
        ref="list"
        class="min-h-0 flex-1 overflow-y-auto px-1.5 pb-1.5 [scrollbar-width:thin]"
      >
        <section
          v-for="group in groups"
          :key="group.key"
          :aria-labelledby="`${ids}-${group.key}`"
        >
          <h3
            :id="`${ids}-${group.key}`"
            class="m-0 flex items-center gap-1.5 px-2 pt-2.5 pb-1 text-11 font-medium text-(--d-faint-text)"
          >
            {{ group.heading }}
            <span
              class="font-normal text-(--d-faint)"
              aria-hidden="true"
            >{{ group.rows.length }}</span>
          </h3>
          <TransitionGroup
            name="t-row"
            tag="ul"
            class="relative m-0 flex list-none flex-col gap-px p-0"
          >
            <li
              v-for="row in group.rows"
              :key="row.artifactId"
              class="group/row d-row-arrive relative grid grid-cols-[minmax(0,1fr)_auto] items-center rounded-7 transition-colors hover:bg-(--d-hover) focus-within:bg-(--d-hover)"
              :class="menuFor === row.artifactId && 'bg-(--d-hover)'"
              data-artifact-row
              data-testid="artifact-gallery-row"
            >
              <!-- The open button holds only the title, its name (WCAG 2.5.3); its ::after spreads its click over the row. -->
              <span class="col-start-1 row-start-1 flex min-w-0 items-center gap-2.5 py-1.5 ps-2 pe-1">
                <span
                  class="d-tone-info flex size-7 shrink-0 items-center justify-center rounded-7 bg-(--tone)/16"
                  aria-hidden="true"
                >
                  <AppWindow class="size-3.5" />
                </span>
                <span class="flex min-w-0 flex-col gap-px leading-[1.3]">
                  <!-- eslint-disable vue/no-v-html -- highlight escapes the text with escapeHtml -->
                  <span class="flex min-w-0 items-center gap-1.5">
                    <button
                      type="button"
                      class="min-w-0 truncate text-start text-12.5 font-medium focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-7 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-(--d-accent-fill)"
                      :aria-describedby="`${ids}-${row.artifactId}-sub`"
                      :data-artifact-open="row.artifactId"
                      @click="openArtifact(row)"
                      v-html="highlight(row.title)"
                    />
                    <span
                      v-if="row.imported"
                      data-testid="artifact-gallery-imported"
                      class="d-badge-pop d-tone-info flex-none rounded-full bg-(--tone)/16 px-1.5 py-px text-10 font-medium"
                    >{{ t('artifacts.gallery.imported') }}</span>
                  </span>
                  <span
                    :id="`${ids}-${row.artifactId}-sub`"
                    class="truncate text-11 text-(--d-faint-text)"
                  >
                    <em
                      v-if="row.chatDeleted"
                      class="text-(--d-faint)"
                      v-html="highlight(chatLabel(row))"
                    />
                    <span
                      v-else
                      v-html="highlight(chatLabel(row))"
                    />
                    <span class="sr-only">, {{ artifactAge(row.updatedAt, locale) }}</span>
                  </span>
                  <!-- eslint-enable vue/no-v-html -->
                </span>
              </span>
              <span class="relative col-start-2 row-start-1 grid items-center justify-items-end pe-1.5">
                <!-- At opacity 0 the age paints above the buttons it shares a cell with, so it must take no pointer. -->
                <span
                  class="pointer-events-none col-start-1 row-start-1 text-11 whitespace-nowrap text-(--d-faint) transition-opacity group-focus-within/row:opacity-0 group-hover/row:opacity-0"
                  :class="menuFor === row.artifactId && 'opacity-0'"
                  aria-hidden="true"
                >{{ artifactAge(row.updatedAt, locale) }}</span>
                <span
                  class="col-start-1 row-start-1 flex gap-px opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100"
                  :class="menuFor === row.artifactId && 'opacity-100'"
                >
                  <button
                    type="button"
                    class="d-press flex size-6 items-center justify-center rounded-6 text-(--d-muted) hover:bg-(--d-border) hover:text-(--d-text)"
                    :aria-label="t('artifacts.gallery.attachAria', { title: row.title })"
                    :title="t('artifacts.gallery.attach')"
                    @click="attach(row)"
                  >
                    <Paperclip
                      class="size-3.5"
                      aria-hidden="true"
                    />
                  </button>
                  <DropdownMenu
                    :open="menuFor === row.artifactId"
                    @update:open="(next: boolean) => (menuFor = next ? row.artifactId : null)"
                  >
                    <DropdownMenuTrigger
                      class="d-press flex size-6 items-center justify-center rounded-6 text-(--d-muted) hover:bg-(--d-border) hover:text-(--d-text)"
                      :aria-label="t('artifacts.gallery.moreAria', { title: row.title })"
                      :title="t('artifacts.gallery.more')"
                      :data-artifact-more="row.artifactId"
                    >
                      <MoreHorizontal
                        class="size-3.5"
                        aria-hidden="true"
                      />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent
                      align="end"
                      :class="[MENU_CONTENT, 'min-w-46']"
                      data-testid="artifact-gallery-row-menu"
                    >
                      <DropdownMenuItem
                        :class="MENU_ITEM"
                        @select="openArtifact(row)"
                      >
                        <ExternalLink aria-hidden="true" />{{ t('artifacts.gallery.open') }}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        :class="MENU_ITEM"
                        @select="attach(row)"
                      >
                        <Paperclip aria-hidden="true" />{{ t('artifacts.gallery.attach') }}
                      </DropdownMenuItem>
                      <DropdownMenuItem
                        v-if="bridge"
                        :class="MENU_ITEM"
                        @select="exportArtifact(row)"
                      >
                        <Upload aria-hidden="true" />{{ t('artifacts.gallery.export') }}
                      </DropdownMenuItem>
                      <DropdownMenuSeparator class="m-1 bg-(--d-border)" />
                      <DropdownMenuItem
                        :class="[MENU_ITEM, 'text-(--d-danger-text) focus:text-(--d-danger-text) [&>svg]:text-(--d-danger-text)']"
                        @select="askDelete(row)"
                      >
                        <Trash2 aria-hidden="true" />{{ t('artifacts.gallery.delete') }}
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </span>
              </span>
            </li>
          </TransitionGroup>
        </section>
        <p
          v-if="list.truncated && groups.length > 0"
          class="m-0 px-2 pt-2 pb-1 text-center text-11 text-(--d-faint-text)"
          data-testid="artifact-gallery-truncated"
        >
          {{ t('artifacts.gallery.truncated', { n: list.rows.length }) }}
        </p>

        <div
          v-if="list.rows.length === 0"
          class="flex flex-col items-center gap-2 px-5 pt-6 pb-5 text-center"
          data-testid="artifact-gallery-empty"
        >
          <span
            class="d-state-icon d-tone-info flex size-9 items-center justify-center rounded-xl bg-(--tone)/16"
            aria-hidden="true"
          >
            <AppWindow class="size-4.5" />
          </span>
          <h3 class="m-0 text-13 font-semibold">
            {{ t('artifacts.gallery.emptyTitle') }}
          </h3>
          <p class="m-0 max-w-76 text-12/relaxed text-pretty text-(--d-muted)">
            {{ t('artifacts.gallery.emptyBody', { project }) }}
          </p>
          <button
            type="button"
            class="d-press d-tone-info mt-1 flex h-7.5 items-center rounded-8 bg-(--tone)/16 px-3 text-12 font-medium hover:bg-(--tone)/24 focus-visible:ring-1 focus-visible:ring-(--d-info-fill) focus-visible:outline-hidden"
            @click="askForDashboard"
          >
            {{ t('artifacts.gallery.askForDashboard') }}
          </button>
          <button
            v-if="bridge"
            type="button"
            class="d-press flex h-7.5 items-center gap-1.5 rounded-8 border border-(--d-border2) px-3 text-12 hover:bg-(--d-hover) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:outline-hidden"
            :title="t('artifacts.gallery.importTitle')"
            data-testid="artifact-gallery-import-bundle"
            @click="importBundle"
          >
            <Import
              class="size-3.5"
              aria-hidden="true"
            />{{ t('artifacts.gallery.importBundle') }}
          </button>
        </div>

        <div
          v-else-if="groups.length === 0"
          class="flex flex-col items-center gap-2 px-5 pt-6 pb-5 text-center"
          data-testid="artifact-gallery-no-results"
        >
          <span
            class="d-state-icon flex size-9 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-faint-text)"
            aria-hidden="true"
          >
            <Search class="size-4.5" />
          </span>
          <h3 class="m-0 text-13 font-semibold wrap-anywhere">
            {{ t('artifacts.gallery.noResultsTitle', { query: query.trim() }) }}
          </h3>
          <p class="m-0 max-w-76 text-12/relaxed text-pretty text-(--d-muted)">
            {{ t('artifacts.gallery.noResultsBody') }}
          </p>
          <button
            type="button"
            class="d-press mt-1 flex h-7.5 items-center rounded-8 border border-(--d-border2) px-3 text-12 hover:bg-(--d-hover)"
            @click="clearSearch"
          >
            {{ t('artifacts.gallery.clearSearch') }}
          </button>
        </div>
      </div>

      <div class="shrink-0 border-t border-(--d-border) p-1.5">
        <button
          type="button"
          class="group/tab d-press flex h-8 w-full items-center gap-2.5 rounded-7 px-2.5 text-12.5 hover:bg-(--d-hover)"
          @click="openGalleryTab"
        >
          <LayoutGrid
            class="size-3.75 text-(--d-info)"
            aria-hidden="true"
          />
          <span>{{ t('artifacts.gallery.openInEditor') }}</span>
          <ChevronRight
            class="ms-auto size-3.5 text-(--d-faint) transition-transform duration-150 group-hover/tab:translate-x-0.5 rtl:-scale-x-100"
            aria-hidden="true"
          />
        </button>
      </div>
    </PopoverContent>
  </Popover>

  <AlertDialog
    v-model:open="deleteOpen"
  >
    <AlertDialogContent
      class="max-w-md gap-0 overflow-hidden p-0"
      @close-auto-focus="onDeleteCloseAutoFocus"
    >
      <ConfirmDialogLayout
        :icon="Trash2"
        tone="danger"
        :title="t('artifacts.gallery.deleteTitle', { title: deleteTarget?.title ?? '' })"
        :description="t('artifacts.gallery.deleteBody')"
        :cancel-label="t('common.cancel')"
        :confirm-label="t('common.delete')"
        danger
        @cancel="deleteOpen = false"
        @confirm="confirmDelete"
      />
    </AlertDialogContent>
  </AlertDialog>
</template>

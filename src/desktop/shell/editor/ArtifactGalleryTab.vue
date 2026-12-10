<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, ChevronDown, Import, LayoutGrid, MessageSquare, Package, Search, Server, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { visibleText } from '@shared/visible-text';
import type { ArtifactList, ArtifactListRow } from '@shared/types/artifacts';
import { bundleKindOfFile } from '@shared/types/bundles';
import type { DamoclesShellApi, ShellArtifactGallery, ShellEditorTab } from '../../preload/shell-channels';
import type { OverlayRect } from '../../preload/overlay-channels';
import ArtifactGalleryCard from './ArtifactGalleryCard.vue';

// hostName: the project's remote host as this computer names it; absent for this computer
const props = defineProps<{ api: DamoclesShellApi; tab: ShellEditorTab & { artifactGallery: ShellArtifactGallery }; hostName?: string | undefined }>();
const { t, locale } = useI18n();

// undefined while the first listing loads
const answer = shallowRef<ArtifactList | 'noChat' | 'updateServer' | undefined>();
const failed = ref(false);
const now = ref(Date.now());
const list = computed(() => (typeof answer.value === 'object' ? answer.value : undefined));
const rows = computed(() => list.value?.rows ?? []);
const project = computed(() => visibleText(list.value?.projectName ?? props.tab.artifactGallery.projectName));

// A later listing supersedes one still in flight.
let loads = 0;
let disposed = false;
async function load(): Promise<void> {
  const mine = ++loads;
  try {
    const next = await props.api.artifactGalleryList(props.tab.id);
    if (disposed || mine !== loads) return;
    now.value = Date.now();
    answer.value = next;
    failed.value = false;
  } catch (error) {
    if (disposed || mine !== loads) return;
    console.error('[artifact gallery] the listing did not load', error);
    failed.value = true;
  }
}
void load();
const stopChanged = props.api.onArtifactGalleryChanged((tabId) => {
  if (tabId === props.tab.id) void load();
});
onBeforeUnmount(() => {
  disposed = true;
  stopChanged();
});
function retry(): void {
  failed.value = false;
  void load();
}

const searchId = useId();
const chatId = useId();
const sortId = useId();
const query = ref('');
// '' every chat, DELETED the chats whose session file is gone, else a chat's id
const DELETED = 'deleted';
const chatFilter = ref('');
const sort = ref<'updated' | 'title'>('updated');
const searchInput = ref<HTMLInputElement | null>(null);

const chatLabel = (row: ArtifactListRow): string => (row.chatTitle === undefined ? t('chats.newChat') : visibleText(row.chatTitle));
const chats = computed(() => {
  const seen = new Map<string, string>();
  for (const row of rows.value) if (!row.chatDeleted && !seen.has(row.chatId)) seen.set(row.chatId, chatLabel(row));
  return [...seen].map(([id, title]) => ({ id, title })).sort((a, b) => a.title.localeCompare(b.title, locale.value));
});
// A chat that left the listing (deleted meanwhile) leaves the filter.
watch(chats, (options) => {
  if (chatFilter.value !== '' && chatFilter.value !== DELETED && !options.some((chat) => chat.id === chatFilter.value)) chatFilter.value = '';
});

const needle = computed(() => query.value.trim().toLocaleLowerCase(locale.value));
const matches = (row: ArtifactListRow): boolean => {
  if (chatFilter.value === DELETED ? !row.chatDeleted : chatFilter.value !== '' && row.chatId !== chatFilter.value) return false;
  if (needle.value === '') return true;
  const inText = (text: string): boolean => text.toLocaleLowerCase(locale.value).includes(needle.value);
  return inText(visibleText(row.title)) || (!row.chatDeleted && inText(chatLabel(row)));
};
// Every row stays rendered and a filter only hides it, so a card keeps its thumbnail while the filters change.
const sorted = computed(() => (sort.value === 'title'
  ? [...rows.value].sort((a, b) => visibleText(a.title).localeCompare(visibleText(b.title), locale.value))
  : [...rows.value].sort((a, b) => b.updatedAt - a.updatedAt)));
const shownCount = computed(() => rows.value.filter(matches).length);
const filtered = computed(() => chatFilter.value !== '');
const filterLabel = computed(() => (chatFilter.value === DELETED
  ? t('editor.artifactGallery.deletedChats')
  : chats.value.find((chat) => chat.id === chatFilter.value)?.title ?? ''));
const noMatchTitle = computed(() => {
  const trimmed = query.value.trim();
  if (trimmed === '') return t('editor.artifactGallery.noneIn', { chat: filterLabel.value });
  return filtered.value
    ? t('editor.artifactGallery.noMatchIn', { query: trimmed, chat: filterLabel.value })
    : t('editor.artifactGallery.noMatch', { query: trimmed });
});

function clearFilters(): void {
  query.value = '';
  chatFilter.value = '';
  sort.value = 'updated';
  searchInput.value?.focus();
}
function clearQuery(): void {
  query.value = '';
  searchInput.value?.focus();
}

const cards = new Map<string, InstanceType<typeof ArtifactGalleryCard>>();
function setCard(artifactId: string, card: unknown): void {
  if (card) cards.set(artifactId, card as InstanceType<typeof ArtifactGalleryCard>);
  else cards.delete(artifactId);
}

// Main toasts a failure the user should see.
async function act(action: 'open' | 'attach', row: ArtifactListRow): Promise<void> {
  try {
    await (action === 'open' ? props.api.artifactGalleryOpen(props.tab.id, row.artifactId) : props.api.artifactGalleryAttach(props.tab.id, row.artifactId));
  } catch (error) {
    console.error(`[artifact gallery] main refused ${action} of ${row.artifactId}`, error);
  }
}

function rectOf(element: Element): OverlayRect {
  const rect = element.getBoundingClientRect();
  return { x: Math.max(0, rect.left), y: Math.max(0, rect.top), width: rect.width, height: rect.height };
}

// More is an overlay menu, since an artifact page's native view may cover anything the shell draws.
const menuFor = ref<string | undefined>();
async function openMore(row: ArtifactListRow, button: HTMLElement): Promise<void> {
  if (menuFor.value !== undefined) return;
  const title = visibleText(row.title);
  menuFor.value = row.artifactId;
  let choice;
  try {
    choice = await props.api.requestOverlay({
      kind: 'menu',
      label: t('editor.artifactGallery.menuLabel', { title }),
      anchor: rectOf(button),
      items: [
        { kind: 'item', id: 'open', label: t('editor.artifactGallery.open'), icon: 'app-window' },
        { kind: 'item', id: 'attach', label: t('editor.artifactGallery.attach'), icon: 'paperclip' },
        { kind: 'item', id: 'export', label: t('editor.artifactGallery.export'), icon: 'arrow-up-from-line' },
        { kind: 'separator' },
        { kind: 'item', id: 'delete', label: t('editor.artifactGallery.delete'), icon: 'trash-2', danger: true },
      ],
    });
  } finally {
    menuFor.value = undefined;
  }
  if (choice.kind !== 'menu') return;
  if (choice.itemId === 'open' || choice.itemId === 'attach') await act(choice.itemId, row);
  else if (choice.itemId === 'export') await props.api.artifactGalleryExport(props.tab.id, row.artifactId).catch((error: unknown) => console.error(`[artifact gallery] main refused the export of ${row.artifactId}`, error));
  else if (choice.itemId === 'delete') await confirmDelete(row);
}

// Main runs the Open dialog, the summary and the import into the tab's chat, and toasts a failure.
function importBundle(): void {
  props.api.artifactGalleryImport(props.tab.id).catch((error: unknown) => console.error('[artifact gallery] main refused the import', error));
}

// A file dragged from the system; its name is unknown until the drop, so any file shows the target. Only a listing has a chat to import into.
const dropDepth = ref(0);
const carriesFiles = (event: DragEvent): boolean => list.value !== undefined && (event.dataTransfer?.types.includes('Files') ?? false);
function onDragEnter(event: DragEvent): void {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  dropDepth.value += 1;
}
function onDragOver(event: DragEvent): void {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}
function onDragLeave(event: DragEvent): void {
  if (carriesFiles(event)) dropDepth.value = Math.max(0, dropDepth.value - 1);
}
function onDrop(event: DragEvent): void {
  dropDepth.value = 0;
  if (!carriesFiles(event)) return;
  event.preventDefault();
  const bundle = [...(event.dataTransfer?.files ?? [])].find((file) => bundleKindOfFile(file.name) !== undefined);
  const path = bundle && props.api.pathsForFiles([bundle])[0];
  if (!path) return;
  props.api.artifactGalleryImportFile(props.tab.id, path).catch((error: unknown) => console.error('[artifact gallery] main refused the dropped bundle', error));
}

// The row leave motion plays only for a delete the user confirmed, never for a filter or a listing's refresh.
const armed = ref(false);
async function confirmDelete(row: ArtifactListRow): Promise<void> {
  const choice = await props.api.requestOverlay({
    kind: 'confirm',
    title: t('editor.artifact.deleteTitle', { title: visibleText(row.title) }),
    message: t('editor.artifact.deleteMessage'),
    confirmLabel: t('editor.artifact.deleteConfirm'),
    cancelLabel: t('editor.artifact.cancel'),
    danger: true,
  });
  if (choice.kind !== 'confirm' || !choice.confirmed) {
    cards.get(row.artifactId)?.focusMore();
    return;
  }
  let result;
  try {
    result = await props.api.artifactGalleryDelete(props.tab.id, row.artifactId);
  } catch (error) {
    console.error(`[artifact gallery] main refused the delete of ${row.artifactId}`, error);
    cards.get(row.artifactId)?.focusMore();
    return;
  }
  // refused: main named the reason; the card stays
  if (result === 'refused' || !list.value) {
    cards.get(row.artifactId)?.focusMore();
    return;
  }
  const visible = sorted.value.filter(matches);
  const at = visible.findIndex((other) => other.artifactId === row.artifactId);
  const next = visible[at + 1] ?? visible[at - 1];
  armed.value = true;
  answer.value = { ...list.value, rows: list.value.rows.filter((other) => other.artifactId !== row.artifactId) };
  await nextTick();
  armed.value = false;
  if (next) cards.get(next.artifactId)?.focusOpen();
  else searchInput.value?.focus();
  void load();
}

// A leaving card keeps its place in the grid while it fades, and the cards after it move up into the gap. A filter's v-show
// hide runs this hook too, and its card must keep its grid slot, so only the delete's flush pins.
function pin(element: Element): void {
  if (!armed.value) return;
  const card = element as HTMLElement;
  Object.assign(card.style, { top: `${card.offsetTop}px`, left: `${card.offsetLeft}px`, width: `${card.offsetWidth}px`, height: `${card.offsetHeight}px`, right: 'auto' });
}

const SELECT = 'relative flex h-7.5 min-w-0 flex-[0_1_auto] items-center rounded-8 border border-(--d-border2) bg-(--d-input) transition-[border-color,box-shadow] duration-150 focus-within:border-(--d-accent-fill) focus-within:shadow-[0_0_0_3px_var(--d-accent-soft)] @max-[30rem]/gallery:flex-1';
const SELECT_LABEL = 'cursor-pointer ps-2.5 text-11 whitespace-nowrap text-(--d-faint-text)';
const SELECT_CONTROL = 'h-full min-w-0 flex-1 cursor-pointer appearance-none truncate border-0 bg-transparent ps-1.5 pe-7 text-12 text-(--d-text) focus-visible:outline-hidden [&>option]:bg-(--d-card) [&>option]:text-(--d-text)';
const STATE = 'flex flex-col items-center gap-2.5 px-4 py-14 text-center';
const STATE_TITLE = 'm-0 text-13.5 font-semibold wrap-anywhere';
const STATE_TEXT = 'm-0 max-w-96 text-12.5/relaxed text-pretty text-(--d-muted)';
const STATE_BUTTON = 'd-press h-8 rounded-9 border-(--d-border2) bg-transparent px-3.5 text-12.5 text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text)';
</script>

<template>
  <!-- The drop target covers the scroller's viewport, so it sits beside the scroller rather than in it. -->
  <div
    class="absolute inset-0"
    @dragenter="onDragEnter"
    @dragover="onDragOver"
    @dragleave="onDragLeave"
    @drop="onDrop"
  >
    <div
      data-testid="artifact-gallery"
      :data-state="answer === undefined ? (failed ? 'failed' : 'loading') : typeof answer === 'string' ? answer : rows.length === 0 ? 'empty' : shownCount === 0 ? 'noResults' : 'ready'"
      :data-dropping="dropDepth > 0 || undefined"
      class="@container/gallery absolute inset-0 overflow-auto bg-(--d-pane-editor) [scrollbar-width:thin]"
    >
      <div class="mx-auto flex max-w-360 flex-col gap-4 px-6 pt-5 pb-10 @max-[30rem]/gallery:px-4 @max-[30rem]/gallery:pt-4 @max-[30rem]/gallery:pb-8">
        <header class="flex flex-col gap-3">
          <div class="flex min-w-0 items-center gap-2.5">
            <span
              aria-hidden="true"
              class="flex size-7 shrink-0 items-center justify-center rounded-7 bg-(--d-info-fill)/15 text-(--d-info)"
            >
              <LayoutGrid class="size-4" />
            </span>
            <h1 class="m-0 text-15 font-semibold tracking-[-0.005em]">
              {{ t('editor.artifactGallery.heading') }}
            </h1>
            <span
              v-if="list"
              data-testid="artifact-gallery-count"
              class="inline-grid h-4.5 min-w-5 place-items-center overflow-hidden rounded-full bg-(--d-hover) px-1.5 font-mono text-11 text-(--d-muted)"
            >
              <span class="sr-only">{{ t('editor.artifactGallery.count', { n: rows.length }, rows.length) }}</span>
              <Transition
                name="t-swap"
                mode="out-in"
              >
                <span
                  :key="rows.length"
                  aria-hidden="true"
                >{{ rows.length }}</span>
              </Transition>
            </span>
            <span
              v-else-if="answer === undefined && !failed"
              aria-hidden="true"
              class="d-skeleton-bar h-4.5 w-6 rounded-full bg-(--d-hover)"
            />
            <span class="min-w-0 truncate text-12 text-(--d-faint)">{{ t('editor.artifactGallery.where', { project }) }}</span>
          </div>
          <div
            v-if="answer === undefined ? !failed : list !== undefined && rows.length > 0"
            class="flex flex-wrap items-center gap-2"
          >
            <div class="flex h-7.5 max-w-96 min-w-0 flex-[1_1_15rem] items-center gap-2 rounded-8 border border-(--d-border2) bg-(--d-input) ps-2.5 pe-1 text-(--d-faint) transition-[border-color,box-shadow] duration-150 focus-within:border-(--d-accent-fill) focus-within:shadow-[0_0_0_3px_var(--d-accent-soft)] @max-[30rem]/gallery:max-w-none @max-[30rem]/gallery:basis-full">
              <Search
                aria-hidden="true"
                class="size-3.5 shrink-0"
              />
              <label
                :for="searchId"
                class="sr-only"
              >{{ t('editor.artifactGallery.search') }}</label>
              <input
                :id="searchId"
                ref="searchInput"
                v-model="query"
                type="search"
                data-testid="artifact-gallery-search"
                :placeholder="t('editor.artifactGallery.searchPlaceholder')"
                autocomplete="off"
                spellcheck="false"
                class="h-full min-w-0 flex-1 border-0 bg-transparent text-12 text-(--d-text) focus-visible:outline-hidden placeholder:text-(--d-faint) [&::-webkit-search-cancel-button]:appearance-none"
              >
              <Button
                v-if="query !== ''"
                variant="ghost"
                size="icon"
                class="d-press size-5.5 shrink-0 rounded-5 text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) [&_svg]:size-3"
                :aria-label="t('editor.artifactGallery.clearQuery')"
                :title="t('editor.artifactGallery.clearQuery')"
                @click="clearQuery"
              >
                <X aria-hidden="true" />
              </Button>
            </div>
            <!-- Native selects: Chromium draws their popups above an artifact page's native view, which covers a reka Select's popover. -->
            <div
              :class="[SELECT, filtered && 'border-[color-mix(in_srgb,var(--d-info-fill)_45%,var(--d-border2))]']"
            >
              <label
                :for="chatId"
                :class="SELECT_LABEL"
              >{{ t('editor.artifactGallery.chat') }}</label>
              <select
                :id="chatId"
                v-model="chatFilter"
                data-testid="artifact-gallery-chat"
                :class="SELECT_CONTROL"
              >
                <option value="">
                  {{ t('editor.artifactGallery.allChats') }}
                </option>
                <option
                  v-for="chat in chats"
                  :key="chat.id"
                  :value="chat.id"
                >
                  {{ chat.title }}
                </option>
                <option :value="DELETED">
                  {{ t('editor.artifactGallery.deletedChats') }}
                </option>
              </select>
              <ChevronDown
                aria-hidden="true"
                class="pointer-events-none absolute inset-e-2.5 size-3.5 text-(--d-faint)"
              />
            </div>
            <div :class="SELECT">
              <label
                :for="sortId"
                :class="SELECT_LABEL"
              >{{ t('editor.artifactGallery.sort') }}</label>
              <select
                :id="sortId"
                v-model="sort"
                data-testid="artifact-gallery-sort"
                :class="SELECT_CONTROL"
              >
                <option value="updated">
                  {{ t('editor.artifactGallery.sortUpdated') }}
                </option>
                <option value="title">
                  {{ t('editor.artifactGallery.sortTitle') }}
                </option>
              </select>
              <ChevronDown
                aria-hidden="true"
                class="pointer-events-none absolute inset-e-2.5 size-3.5 text-(--d-faint)"
              />
            </div>
            <Button
              variant="outline"
              data-testid="artifact-gallery-import"
              :disabled="list === undefined"
              :title="t('editor.artifactGallery.importTitle')"
              class="d-press ms-auto h-7.5 gap-1.5 rounded-8 border-(--d-border2) bg-transparent px-3 text-12 text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text) @max-[30rem]/gallery:ms-0 [&_svg]:size-3.5"
              @click="importBundle"
            >
              <Import aria-hidden="true" />{{ t('editor.artifactGallery.import') }}
            </Button>
          </div>
        </header>

        <ul
          v-if="answer === undefined && !failed"
          data-testid="artifact-gallery-loading"
          :aria-label="t('editor.artifactGallery.loading')"
          aria-busy="true"
          class="m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-3.5 p-0 @max-[30rem]/gallery:grid-cols-1 @max-[30rem]/gallery:gap-2"
        >
          <li
            v-for="(width, index) in [62, 70, 48, 66]"
            :key="index"
            class="grid grid-cols-1 gap-2.5 rounded-xl border border-(--d-border) bg-(--d-panel) p-2 text-(--d-text) @max-[30rem]/gallery:grid-cols-[6.5rem_minmax(0,1fr)] @max-[30rem]/gallery:items-center @max-[30rem]/gallery:gap-x-3 @max-[30rem]/gallery:gap-y-2"
            :style="{ '--row': index }"
          >
            <span class="d-skeleton-bar aspect-16/10 rounded-8 bg-(--d-hover) @max-[30rem]/gallery:row-span-2" />
            <span
              class="d-skeleton-bar h-3 rounded-5 bg-(--d-hover) @max-[30rem]/gallery:self-end"
              :style="{ width: `${width}%` }"
            />
            <span class="d-skeleton-bar h-2.25 w-4/5 rounded-5 bg-(--d-hover) @max-[30rem]/gallery:self-start" />
          </li>
        </ul>

        <div
          v-else-if="answer === undefined"
          data-testid="artifact-gallery-failed"
          :class="['d-fade-in', STATE]"
        >
          <p :class="STATE_TEXT">
            {{ t('editor.artifactGallery.loadFailed') }}
          </p>
          <Button
            variant="outline"
            :class="STATE_BUTTON"
            @click="retry"
          >
            {{ t('editor.artifactGallery.retry') }}
          </Button>
        </div>

        <div
          v-else-if="answer === 'updateServer'"
          data-testid="artifact-gallery-update-server"
          :class="['d-fade-in', STATE]"
        >
          <span class="d-state-icon flex size-11 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-warning-text)">
            <Server
              aria-hidden="true"
              class="size-5"
            />
          </span>
          <h2 :class="STATE_TITLE">
            {{ t('editor.artifactGallery.updateServer', { host: hostName ?? '' }) }}
          </h2>
        </div>

        <!-- No loaded chat of the project to ask: main lists again once one loads. -->
        <div
          v-else-if="answer === 'noChat'"
          data-testid="artifact-gallery-no-chat"
          :class="['d-fade-in', STATE]"
        >
          <span class="d-state-icon flex size-11 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-faint-text)">
            <MessageSquare
              aria-hidden="true"
              class="size-5"
            />
          </span>
          <h2 :class="STATE_TITLE">
            {{ t('editor.artifactGallery.noChatTitle', { project }) }}
          </h2>
        </div>

        <div
          v-else-if="rows.length === 0"
          data-testid="artifact-gallery-empty"
          :class="['d-fade-in', STATE]"
        >
          <div
            aria-hidden="true"
            class="mb-2 grid grid-cols-[repeat(3,4rem)] gap-1.5 opacity-70"
          >
            <i class="h-10 rounded-6 border border-dashed border-(--d-border2)" />
            <i class="d-state-icon grid h-10 place-items-center rounded-6 border border-(--d-info-fill)/45 bg-(--d-info-fill)/10 text-(--d-info)">
              <AppWindow class="size-4" />
            </i>
            <i class="h-10 rounded-6 border border-dashed border-(--d-border2)" />
          </div>
          <h2 :class="STATE_TITLE">
            {{ t('editor.artifactGallery.emptyTitle', { project }) }}
          </h2>
          <p :class="STATE_TEXT">
            {{ t('editor.artifactGallery.emptyBody', { project }) }}
          </p>
          <Button
            variant="ghost"
            data-testid="artifact-gallery-import-bundle"
            :title="t('editor.artifactGallery.importTitle')"
            class="d-press d-tone-info mt-1 h-8 gap-1.5 rounded-9 bg-(--tone)/16 px-3.5 text-12.5 font-medium hover:bg-(--tone)/24 hover:text-(--d-info-text) [&_svg]:size-3.5"
            @click="importBundle"
          >
            <Import aria-hidden="true" />{{ t('editor.artifactGallery.importBundle') }}
          </Button>
        </div>

        <template v-else>
          <TransitionGroup
            :name="armed ? 't-row' : 'none'"
            tag="ul"
            data-testid="artifact-gallery-cards"
            :aria-label="t('editor.artifactGallery.list')"
            class="relative m-0 grid list-none grid-cols-[repeat(auto-fill,minmax(13.5rem,1fr))] gap-3.5 p-0 @max-[30rem]/gallery:grid-cols-1 @max-[30rem]/gallery:gap-2"
            @before-leave="pin"
          >
            <ArtifactGalleryCard
              v-for="row in sorted"
              v-show="matches(row)"
              :key="row.artifactId"
              :ref="(card) => setCard(row.artifactId, card)"
              :api="api"
              :tab-id="tab.id"
              :row="row"
              :needle="needle"
              :now="now"
              :menu-open="menuFor === row.artifactId"
              @open="act('open', row)"
              @more="openMore(row, $event)"
            />
          </TransitionGroup>
          <p
            v-if="list?.truncated && shownCount > 0"
            class="m-0 text-center text-11.5 text-(--d-faint-text)"
          >
            {{ t('editor.artifactGallery.truncated', { n: rows.length }) }}
          </p>
          <div
            v-if="shownCount === 0"
            data-testid="artifact-gallery-no-results"
            :class="['d-fade-in', STATE]"
          >
            <span class="d-state-icon flex size-11 items-center justify-center rounded-xl border border-(--d-border) bg-(--d-panel) text-(--d-faint-text)">
              <Search
                aria-hidden="true"
                class="size-5"
              />
            </span>
            <h2 :class="STATE_TITLE">
              {{ noMatchTitle }}
            </h2>
            <p :class="STATE_TEXT">
              {{ filtered ? t('editor.artifactGallery.noMatchFilterBody', { project }) : t('editor.artifactGallery.noMatchBody', { project }) }}
            </p>
            <Button
              variant="outline"
              :class="STATE_BUTTON"
              @click="clearFilters"
            >
              {{ t('editor.artifactGallery.clearFilters') }}
            </Button>
          </div>
        </template>
      </div>
    </div>
    <Transition name="t-fade">
      <div
        v-if="dropDepth > 0"
        data-testid="artifact-gallery-drop-target"
        class="pointer-events-none absolute inset-0 flex p-3"
      >
        <div class="d-tone-info flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border-[1.5px] border-dashed border-(--tone) bg-(--tone)/10 text-13 font-medium">
          <Package
            aria-hidden="true"
            class="d-scale-in size-6"
          />{{ t('editor.artifactGallery.dropToImport') }}
        </div>
      </div>
    </Transition>
  </div>
</template>

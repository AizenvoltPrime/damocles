<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, Ellipsis, MessageSquare } from 'lucide-vue-next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { visibleText } from '@shared/visible-text';
import type { ArtifactListRow } from '@shared/types/artifacts';
import type { DamoclesShellApi } from '../../preload/shell-channels';
import { fromNow } from '../scm/scm-list';

const props = defineProps<{
  api: DamoclesShellApi;
  tabId: string;
  row: ArtifactListRow;
  // the search text, trimmed and lower-cased, marked in the title and the chat
  needle: string;
  now: number;
  menuOpen: boolean;
}>();
const emit = defineEmits<{ open: []; more: [button: HTMLElement] }>();
const { t, locale } = useI18n();

const title = computed(() => visibleText(props.row.title));
const chat = computed(() => (props.row.chatTitle === undefined ? t('chats.newChat') : visibleText(props.row.chatTitle)));
const updated = computed(() => fromNow(props.row.updatedAt, props.now, locale.value));

// The search match split out of a text, so the template marks it without HTML. The match is found in the text's lowercase,
// which can be longer than the text (İ lowers to two units), so its ends map back through each code point's lowercase.
function parts(text: string): { readonly before: string; readonly match: string; readonly after: string } {
  const at = props.needle === '' ? -1 : text.toLocaleLowerCase(locale.value).indexOf(props.needle);
  if (at < 0) return { before: text, match: '', after: '' };
  const end = at + props.needle.length;
  let from = text.length;
  let to = text.length;
  let index = 0;
  let lowered = 0;
  for (const char of text) {
    lowered += char.toLocaleLowerCase(locale.value).length;
    if (from === text.length && lowered > at) from = index;
    index += char.length;
    if (lowered >= end) {
      to = index;
      break;
    }
  }
  return { before: text.slice(0, from), match: text.slice(from, to), after: text.slice(to) };
}
const titleParts = computed(() => parts(title.value));
const chatParts = computed(() => parts(chat.value));

// A data: URL main built, since the shell CSP's img-src allows no blob: URL.
const thumbnail = ref<string | undefined>();
let asked = 0;
async function fetchThumbnail(): Promise<void> {
  const mine = ++asked;
  try {
    const url = await props.api.artifactGalleryThumbnail(props.tabId, props.row.artifactId);
    if (mine === asked && url !== undefined) thumbnail.value = url;
  } catch (error) {
    console.error(`[artifact gallery] the thumbnail of ${props.row.artifactId} did not load`, error);
  }
}
// A new listing asks again while the card has no thumbnail yet: the tab captures it after the page's first load.
watch(() => props.row, (row, previous) => {
  if (thumbnail.value === undefined || row.updatedAt !== previous?.updatedAt) void fetchThumbnail();
}, { immediate: true });

const moreButton = ref<{ $el: HTMLElement } | null>(null);
const openButton = ref<HTMLButtonElement | null>(null);
defineExpose({ focusMore: () => moreButton.value?.$el.focus(), focusOpen: () => openButton.value?.focus() });
</script>

<template>
  <li
    data-testid="artifact-gallery-card"
    :data-artifact-id="row.artifactId"
    class="group/card relative flex min-w-0 flex-col gap-2.5 rounded-xl border border-(--d-border) bg-(--d-panel) p-2 transition-[border-color,background-color,box-shadow] duration-150 hover:border-(--d-border2) hover:bg-[color-mix(in_srgb,var(--d-card)_60%,var(--d-panel))] hover:shadow-[0_0.75rem_1.75rem_-0.75rem_var(--d-scrim)] has-aria-expanded:border-(--d-border2) @max-[30rem]/gallery:flex-row @max-[30rem]/gallery:items-center @max-[30rem]/gallery:gap-3"
  >
    <div
      aria-hidden="true"
      class="relative aspect-16/10 shrink-0 overflow-hidden rounded-8 border border-(--d-border) bg-(--d-bg) transition-colors duration-150 group-hover/card:border-[color-mix(in_srgb,var(--d-info-fill)_30%,var(--d-border))] @max-[30rem]/gallery:w-26"
    >
      <img
        v-if="thumbnail"
        :src="thumbnail"
        alt=""
        data-testid="artifact-gallery-thumbnail"
        class="d-fade-in size-full object-cover object-top-left"
      >
      <span
        v-else
        class="absolute inset-0 flex items-center justify-center"
      >
        <span class="flex size-8 items-center justify-center rounded-9 bg-(--d-info-fill)/12 text-(--d-info)">
          <AppWindow class="size-4" />
        </span>
      </span>
    </div>
    <div class="flex min-w-0 flex-1 flex-col gap-1 px-0.5 pb-0.5 @max-[30rem]/gallery:p-0">
      <h2 class="m-0 flex min-w-0 items-center gap-1.5 text-13 font-semibold">
        <!-- Its ::after covers the card, so a click anywhere on it opens; More, positioned and later, paints above with no z-index. -->
        <button
          ref="openButton"
          type="button"
          data-testid="artifact-gallery-open"
          class="min-w-0 truncate text-start focus-visible:outline-hidden after:absolute after:inset-0 after:rounded-xl after:content-[''] focus-visible:after:outline-2 focus-visible:after:outline-offset-2 focus-visible:after:outline-(--d-accent-fill)"
          :title="title"
          @click="emit('open')"
        >
          {{ titleParts.before }}<mark
            v-if="titleParts.match"
            class="rounded-xs bg-(--d-info-fill)/30 text-(--d-text)"
          >{{ titleParts.match }}</mark>{{ titleParts.after }}
        </button>
        <Badge
          v-if="row.imported"
          as="span"
          variant="tone"
          data-testid="artifact-gallery-imported"
          class="d-badge-pop d-tone-info shrink-0 border-transparent bg-[color-mix(in_srgb,var(--tone)_15%,transparent)] px-1.5 py-0 text-10 font-medium"
        >
          {{ t('editor.artifactGallery.imported') }}
        </Badge>
        <Button
          ref="moreButton"
          variant="ghost"
          size="icon"
          data-testid="artifact-gallery-more"
          class="d-press relative ms-auto size-6 shrink-0 rounded-md text-(--d-faint) hover:bg-(--d-hover) hover:text-(--d-text) aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text) [&_svg]:size-3.5"
          :aria-label="t('editor.artifactGallery.more', { title })"
          :title="t('editor.artifactGallery.more', { title })"
          aria-haspopup="menu"
          :aria-expanded="menuOpen"
          @click="emit('more', moreButton!.$el)"
        >
          <Ellipsis aria-hidden="true" />
        </Button>
      </h2>
      <div class="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-11 text-(--d-faint-text)">
        <span class="flex max-w-full min-w-0 flex-[1_0_100%] items-center gap-1.25 text-(--d-muted)">
          <MessageSquare
            aria-hidden="true"
            class="size-2.75 shrink-0"
          />
          <em
            v-if="row.chatDeleted"
            data-testid="artifact-gallery-deleted-chat"
            class="min-w-0 truncate text-(--d-faint)"
          >{{ t('editor.artifactGallery.deletedChat') }}</em>
          <span
            v-else
            class="min-w-0 truncate"
          >{{ chatParts.before }}<mark
            v-if="chatParts.match"
            class="rounded-xs bg-(--d-info-fill)/30 text-(--d-text)"
          >{{ chatParts.match }}</mark>{{ chatParts.after }}</span>
        </span>
        <span class="tabular-nums">{{ updated }}</span>
      </div>
    </div>
  </li>
</template>

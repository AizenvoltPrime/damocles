<script setup lang="ts">
import { computed, inject, onMounted, ref, shallowRef, watch } from 'vue';
import type { DamoclesShellApi, ShellEditorTab } from '../../preload/shell-channels';
import { EDITOR_STORE } from './editor-store';
import { markdownPreviewHtml, previewLink } from './markdown-html';
import LoadFailedNotice from './LoadFailedNotice.vue';

const props = defineProps<{ api: DamoclesShellApi; tab: ShellEditorTab }>();
const store = inject(EDITOR_STORE)!;
const root = ref<HTMLElement | null>(null);

// VS Code's markdown preview renders at most once per 300 ms while its document changes (preview.ts #delay).
const UPDATE_DELAY_MS = 300;

const content = computed(() => (props.tab.documentId === undefined ? undefined : store.contents.value.get(props.tab.documentId)));
// The buffer, while a source tab or a search has one, holds the unsaved text; main's content changes only when main replaces
// the text (a reload or a revert), never on a keystroke or a save.
const buffer = computed(() => (props.tab.documentId === undefined ? undefined : store.bufferModel(props.tab.documentId)));
const bufferText = shallowRef('');
watch(buffer, (model, _previous, onCleanup) => {
  if (!model) return;
  bufferText.value = model.getValue();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listener = model.onDidChangeContent(() => {
    timer ??= setTimeout(() => {
      timer = undefined;
      if (!model.isDisposed()) bufferText.value = model.getValue();
    }, UPDATE_DELAY_MS);
  });
  onCleanup(() => {
    clearTimeout(timer);
    listener.dispose();
  });
}, { immediate: true });
// a buffer holds the text whatever main's load did
const failed = computed(() => !buffer.value && props.tab.documentId !== undefined && store.loadFailed(props.tab.documentId));
const source = computed(() => (buffer.value ? bufferText.value : content.value?.kind === 'text' ? content.value.text : ''));
// Sanitized by markdownPreviewHtml: the file's raw HTML renders only through its DOMPurify allowlist.
const html = computed(() => markdownPreviewHtml(source.value));

onMounted(() => {
  if (props.tab.documentId !== undefined) void store.loadShown(props.tab.documentId);
});

const slug = (text: string): string => text.trim().toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s+/g, '-');

function onClick(event: MouseEvent): void {
  const anchor = (event.target as Element | null)?.closest('a');
  const href = anchor?.getAttribute('href');
  if (!anchor || href === null || href === undefined) return;
  const link = previewLink(href, props.tab.relativePath);
  event.preventDefault();
  // main opens an http(s) link: a remote file's through the link checks and port forwarding its host's links take
  if (link?.kind === 'external') {
    props.api.openEditorLink({ tabId: props.tab.id, url: href });
    return;
  }
  if (link?.kind === 'anchor') {
    const heading = [...(root.value?.querySelectorAll('h1, h2, h3, h4, h5, h6') ?? [])].find((element) => slug(element.textContent ?? '') === link.id);
    heading?.scrollIntoView({ block: 'start' });
  } else if (link?.kind === 'file' && props.tab.projectKey !== undefined) {
    void props.api.openEditor({ projectKey: props.tab.projectKey, relativePath: link.relativePath });
  }
}

// A middle click on a link would open a window of its own, around main's link checks.
function onAuxClick(event: MouseEvent): void {
  if (event.button === 1) onClick(event);
}
</script>

<template>
  <LoadFailedNotice
    v-if="failed"
    :tab="tab"
  />
  <!-- contain: paint keeps anything the file's HTML positions inside the preview. -->
  <div
    v-else
    data-testid="markdown-preview"
    class="absolute inset-0 overflow-auto bg-(--d-pane-editor) contain-[paint]"
  >
    <!-- eslint-disable vue/no-v-html -- markdownPreviewHtml sanitizes with DOMPurify -->
    <article
      ref="root"
      class="md-preview"
      @click="onClick"
      @auxclick="onAuxClick"
      v-html="html"
    />
    <!-- eslint-enable vue/no-v-html -->
  </div>
</template>

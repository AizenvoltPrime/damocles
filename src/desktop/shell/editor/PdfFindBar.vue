<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ArrowDown, ArrowUp, CaseSensitive, WholeWord, X } from 'lucide-vue-next';
import { MAX_PDF_FIND_QUERY_CHARS, type PdfCommand } from '@shared/file-viewer-api';
import { Button } from '@/components/ui/button';
import { Toggle } from '@/components/ui/toggle';
import { cn } from '@/lib/utils';
import type { DamoclesShellApi, ShellPdfViewer } from '../../preload/shell-channels';

// The find bar hangs from the toolbar in its own band, so it never covers the view. The view finds and highlights; the bar
// sends the query and shows the view's "3 of 17".
const props = defineProps<{ api: Pick<DamoclesShellApi, 'viewerAction'>; tabId: string; find: ShellPdfViewer['find'] }>();
const emit = defineEmits<{ close: [] }>();
const { t, locale } = useI18n();

const field = ref<HTMLInputElement | null>(null);
const query = ref('');
const options = ref({ caseSensitive: false, entireWord: false });

async function send(action: PdfCommand): Promise<void> {
  try {
    await props.api.viewerAction({ tabId: props.tabId, action });
  } catch (error) {
    // Main toasts a failure the user should see.
    console.error(`[pdf viewer] main refused ${action.kind}`, error);
  }
}

function search(direction: 'next' | 'prev'): void {
  void send({ kind: 'find', query: query.value, direction, ...options.value });
}

const numbers = computed(() => new Intl.NumberFormat(locale.value));
const status = computed(() => {
  const counts = props.find;
  if (query.value === '' || counts === null) return '';
  if (counts.total === 0) return t('editor.pdf.findNone');
  return counts.current === 0 ? '' : t('editor.pdf.findPosition', { index: numbers.value.format(counts.current), count: numbers.value.format(counts.total) });
});
const none = computed(() => query.value !== '' && props.find?.total === 0);

function setOption(key: keyof typeof options.value, value: boolean): void {
  options.value = { ...options.value, [key]: value };
  if (query.value !== '') search('next');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Enter' && event.target === field.value) {
    event.preventDefault();
    if (query.value !== '') search(event.shiftKey ? 'prev' : 'next');
  } else if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    emit('close');
  }
}

// Each change of the query searches; v-model holds an IME's text until its composition ends.
watch(query, () => search('next'));

/** Focuses the query with its text selected, as Ctrl+F does in a browser: the current match stays. */
function focus(): void {
  field.value?.focus();
  field.value?.select();
}

defineExpose({ focus });

const OPTIONS = [
  { key: 'caseSensitive', testId: 'pdf-find-case', label: 'editor.pdf.matchCase', icon: CaseSensitive },
  { key: 'entireWord', testId: 'pdf-find-word', label: 'editor.pdf.matchWord', icon: WholeWord },
] as const;
const NAV = 'size-6 rounded-md p-0 text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 disabled:opacity-(--d-opacity-disabled) [&_svg]:size-3.5';
</script>

<template>
  <div class="relative z-4 h-9 shrink-0">
    <div
      role="search"
      data-testid="pdf-find-bar"
      class="d-tuck-in absolute inset-e-3.5 top-0 flex h-9 max-w-[calc(100%-1.75rem)] items-center gap-1 rounded-b-lg border border-t-0 border-(--d-border2) bg-(--d-card) ps-1.5 pe-1 shadow-(--d-shadow) @max-[40rem]/pane:inset-x-3.5 @max-[40rem]/pane:max-w-none"
      @keydown="onKeydown"
    >
      <div class="flex h-6.5 w-52 min-w-0 shrink items-center gap-0.5 rounded-md border border-(--d-border2) bg-(--d-input) ps-2 pe-0.75 outline outline-transparent focus-within:border-(--d-accent-fill) @max-[40rem]/pane:flex-1">
        <input
          ref="field"
          v-model="query"
          data-testid="pdf-find-input"
          type="text"
          spellcheck="false"
          autocomplete="off"
          :maxlength="MAX_PDF_FIND_QUERY_CHARS"
          :aria-label="t('editor.pdf.findInput')"
          :placeholder="t('editor.pdf.findPlaceholder')"
          class="min-w-0 flex-1 border-0 bg-transparent p-0 text-12 text-(--d-text) placeholder:text-(--d-faint) focus-visible:outline-hidden"
        >
        <Toggle
          v-for="option in OPTIONS"
          :key="option.key"
          :model-value="options[option.key]"
          size="sm"
          :data-testid="option.testId"
          class="h-5 min-w-5 shrink-0 rounded-5 border border-transparent px-0 text-(--d-muted) hover:bg-(--d-border2) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 data-[state=on]:border-(--d-accent-fill) data-[state=on]:bg-(--d-accent-soft) data-[state=on]:text-(--d-accent-text) [&_svg]:size-3.5"
          :aria-label="t(option.label)"
          :title="t(option.label)"
          @update:model-value="setOption(option.key, $event)"
        >
          <component
            :is="option.icon"
            aria-hidden="true"
          />
        </Toggle>
      </div>
      <span
        role="status"
        data-testid="pdf-find-status"
        :data-none="none ? '' : undefined"
        :class="cn('min-w-17 shrink-0 px-1 text-11.5 whitespace-nowrap text-(--d-muted) tabular-nums', none && 'text-(--d-danger-text)')"
      >{{ status }}</span>
      <Button
        variant="ghost"
        data-testid="pdf-find-previous"
        :class="NAV"
        :disabled="query === ''"
        :aria-label="t('editor.pdf.findPrevious')"
        :title="t('editor.pdf.findPrevious')"
        @click="search('prev')"
      >
        <ArrowUp aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        data-testid="pdf-find-next"
        :class="NAV"
        :disabled="query === ''"
        :aria-label="t('editor.pdf.findNext')"
        :title="t('editor.pdf.findNext')"
        @click="search('next')"
      >
        <ArrowDown aria-hidden="true" />
      </Button>
      <Button
        variant="ghost"
        data-testid="pdf-find-close"
        :class="NAV"
        :aria-label="t('editor.pdf.findClose')"
        :title="t('editor.pdf.findClose')"
        @click="emit('close')"
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  </div>
</template>

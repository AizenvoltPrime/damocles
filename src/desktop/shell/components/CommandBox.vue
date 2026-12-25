<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Copy } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { copyText } from '../page-copy';

// A command (or a path) the user runs or reads themselves, in the mono face, with a Copy button that reads Copied for 2 s and
// says so politely (D5); kind names what was copied.
const props = defineProps<{ command: string; kind?: 'command' | 'path' }>();
const { t } = useI18n();

const COPIED_MS = 2000;
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;

function copy(): void {
  if (!copyText(props.command)) return;
  copied.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => (copied.value = false), COPIED_MS);
}

onBeforeUnmount(() => clearTimeout(timer));
</script>

<template>
  <div
    data-testid="command-box"
    class="flex min-w-0 items-start gap-2 rounded-8 border border-(--d-border) bg-(--d-code) py-1.5 ps-2.5 pe-1.5"
  >
    <code
      dir="ltr"
      class="min-w-0 flex-1 self-center font-mono text-11.5 wrap-anywhere text-(--d-text)"
    >{{ command }}</code>
    <Button
      type="button"
      variant="ghost"
      size="sm"
      class="h-6 shrink-0 gap-1 rounded-6 px-1.5 text-11 text-(--d-muted) hover:text-(--d-text) [&_svg]:size-3"
      @click="copy"
    >
      <Check
        v-if="copied"
        aria-hidden="true"
      />
      <Copy
        v-else
        aria-hidden="true"
      />
      {{ copied ? t('remote.command.copied') : t('remote.command.copy') }}
    </Button>
    <span
      data-testid="command-copied"
      aria-live="polite"
      class="sr-only"
    >{{ copied ? t(props.kind === 'path' ? 'remote.command.announcedPath' : 'remote.command.announced') : '' }}</span>
  </div>
</template>

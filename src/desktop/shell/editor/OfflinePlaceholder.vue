<script setup lang="ts">
import { ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleArrowUp, CloudOff, LoaderCircle } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import type { DamoclesShellApi } from '../../preload/shell-channels';

// A remote file whose host is not connected (Reconnect), or whose host's server must be updated first (updateText says
// why, and nothing here can retry): the tab takes the file once a connection or a newer server opens it.
const props = defineProps<{ api: Pick<DamoclesShellApi, 'reconnectHost'>; hostName: string; hostId?: string | undefined; updateText?: string | undefined }>();
const { t } = useI18n();

// A reconnect in flight keeps its button focusable (aria-disabled) and refuses a second click.
const reconnecting = ref(false);
async function reconnect(hostId: string): Promise<void> {
  if (reconnecting.value) return;
  reconnecting.value = true;
  try {
    await props.api.reconnectHost(hostId);
  } finally {
    reconnecting.value = false;
  }
}
</script>

<template>
  <div
    data-testid="editor-offline"
    class="flex h-full flex-col items-center justify-center gap-2 p-6 text-center text-13 text-pretty text-(--d-muted)"
  >
    <CircleArrowUp
      v-if="updateText !== undefined"
      aria-hidden="true"
      class="size-6 text-(--d-faint)"
    />
    <CloudOff
      v-else
      aria-hidden="true"
      class="size-6 text-(--d-faint)"
    />
    <p>{{ updateText ?? t('remote.editor.offline', { name: hostName }) }}</p>
    <template v-if="updateText === undefined && hostId !== undefined">
      <Button
        size="sm"
        variant="outline"
        data-testid="editor-reconnect"
        class="d-press h-7 rounded-7 border-(--d-border2) bg-(--d-card) px-3 text-12 hover:border-(--d-accent-fill) hover:bg-(--d-card) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled)"
        :aria-disabled="reconnecting || undefined"
        :aria-busy="reconnecting || undefined"
        @click="reconnect(hostId)"
      >
        {{ t('remote.editor.reconnect') }}
      </Button>
      <!-- Present from the start, so screen readers hear the line a click adds. -->
      <p
        role="status"
        data-testid="editor-connecting"
        class="flex items-center gap-1.5 text-12 text-(--d-faint-text)"
      >
        <template v-if="reconnecting">
          <LoaderCircle
            aria-hidden="true"
            class="d-spinning size-3"
          />{{ t('remote.editor.connecting', { name: hostName }) }}
        </template>
      </p>
    </template>
  </div>
</template>

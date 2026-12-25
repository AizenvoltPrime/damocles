<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { visibleText } from '@shared/visible-text';
import CommandBox from '../../components/CommandBox.vue';
import type { DamoclesOverlayApi, HostNotice } from '../../../preload/overlay-channels';
import type { HostUpdate } from '@shared/host-update';
import { answerOf } from '../popup-answer';

// The oldKeyTrusted notice's own part (D23): Replace the key now while connected; after a failed removal, its cause with the fix, Try again (the removal alone) and Show log. The footer's Connect removes the key while offline.
const props = defineProps<{ api: DamoclesOverlayApi; hostId: string; hostName: string; notice: HostNotice; connected: boolean; update?: HostUpdate | undefined }>();
const emit = defineEmits<{ showLog: [] }>();
const { t } = useI18n();

const failure = computed(() => {
  const code = props.notice.params['failure'];
  if (typeof code !== 'string') return undefined;
  const text = (name: string): string => String(props.notice.params[name] ?? '');
  const command = text('command');
  const manual = code === 'ownership' && command === '';
  return { code, key: `remote.oldKey.failure.${code}${manual ? 'Manual' : ''}`, file: visibleText(text('file')), other: visibleText(text('other')), reason: text('reason') || t('remote.oldKey.noReason'), command };
});
// an older server updates through the card's Update section's own switch, which exists only while one is offered
const canUpdate = computed(() => failure.value?.code === 'unsupported' && (props.update?.phase === 'offer' || props.update?.phase === 'waiting'));
// the pressed action main works on
const busy = ref<'update' | 'retry' | 'replace' | undefined>();
// keys the failure's text, so a failure a try left as it was is a new element, which the alert reads again; the buttons stay
const tries = ref(0);

// a pressed button keeps focus while main works, so focus can follow the notice that replaces it
async function act(action: NonNullable<typeof busy.value>, call: () => Promise<unknown>): Promise<void> {
  if (busy.value !== undefined) return;
  busy.value = action;
  try {
    await call();
  } catch {
    // main logged it; the notice shows what main holds
  } finally {
    busy.value = undefined;
  }
}

async function retry(): Promise<void> {
  const before = JSON.stringify(failure.value);
  await act('retry', () => answerOf(props.api.retryOldKey(props.hostId)));
  // main sends a new cause before it answers, and its changed text is read as it lands
  if (JSON.stringify(failure.value) === before) tries.value += 1;
}
</script>

<template>
  <div
    v-if="failure"
    role="alert"
    data-testid="old-key-failure"
    :data-code="failure.code"
    class="flex flex-col gap-2 self-stretch rounded-8 bg-(--d-danger-fill)/12 px-2.5 py-2 text-12 text-(--d-danger-text) wrap-anywhere"
  >
    <i18n-t
      :key="tries"
      tag="p"
      data-testid="old-key-failure-text"
      :keypath="failure.key"
      scope="global"
    >
      <template #name>
        {{ hostName }}
      </template>
      <template #file>
        <span
          dir="ltr"
          class="font-mono text-11.5"
        >{{ failure.file }}</span>
      </template>
      <template #other>
        <span
          dir="ltr"
          class="font-mono text-11.5"
        >{{ failure.other }}</span>
      </template>
      <template #reason>
        {{ failure.reason }}
      </template>
    </i18n-t>
    <CommandBox
      v-if="failure.command"
      :command="failure.command"
    />
    <div class="flex flex-wrap items-center gap-1.5">
      <Button
        v-if="canUpdate"
        type="button"
        size="sm"
        data-testid="old-key-update"
        class="h-6 gap-1.5 rounded-7 px-2 text-11 font-semibold aria-disabled:cursor-default aria-disabled:opacity-50 [&_svg]:size-3"
        :aria-busy="busy === 'update' || undefined"
        :aria-disabled="busy !== undefined || undefined"
        @click="act('update', () => answerOf(api.hostUpdateAction(hostId, 'switchNow')))"
      >
        <LoaderCircle
          v-if="busy === 'update'"
          aria-hidden="true"
          class="d-spinning"
        />
        {{ t('remote.oldKey.update', { name: hostName }) }}
      </Button>
      <Button
        v-if="connected"
        type="button"
        size="sm"
        :variant="canUpdate ? 'outline' : 'default'"
        data-testid="old-key-retry"
        class="h-6 gap-1.5 rounded-7 px-2 text-11 aria-disabled:cursor-default aria-disabled:opacity-50 [&_svg]:size-3"
        :class="canUpdate ? 'border-(--d-border2) bg-(--d-card) text-(--d-text)' : 'font-semibold'"
        :aria-busy="busy === 'retry' || undefined"
        :aria-disabled="busy !== undefined || undefined"
        @click="retry"
      >
        <LoaderCircle
          v-if="busy === 'retry'"
          aria-hidden="true"
          class="d-spinning"
        />
        {{ t('remote.passwordless.retry') }}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-6 rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text)"
        @click="emit('showLog')"
      >
        {{ t('remote.card.showLog') }}
      </Button>
    </div>
  </div>
  <Button
    v-else-if="connected"
    type="button"
    variant="outline"
    size="sm"
    data-testid="host-notice-replace-key"
    class="h-6 self-start rounded-7 border-(--d-border2) bg-(--d-card) px-2 text-11 text-(--d-text)"
    @click="act('replace', () => answerOf(api.replaceHostKeys(hostId)))"
  >
    {{ t('remote.notice.replaceKeyNow') }}
  </Button>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { FolderLock, KeyRound, TriangleAlert } from 'lucide-vue-next';
import { isolated } from '@shared/bidi-isolate';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import NumberedList from '../../components/NumberedList.vue';
import { PathText } from '../../components/path-text';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

// The confirmation of Make private and start fresh on this computer's ~/.damocles. Cancel is focused first, so Enter alone never
// starts fresh, and Escape and the scrim answer it; main returns focus to the window, whose banner button still has it.
const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'startFresh' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t } = useI18n();

// the stage names the quarantine by the UTC time it moves the folder, which is not known yet
const quarantine = computed(() => isolated(`${props.request.folder}-quarantine-${t('remote.repair.confirm.quarantineTime')}`));
const steps = computed(() => {
  const { terminals } = props.request;
  const folder = isolated(props.request.folder);
  return [
    t('local.private.confirm.restarts'),
    ...(terminals > 0 ? [t('local.private.confirm.terminals', terminals, { named: { folder, count: terminals } })] : []),
    t('local.private.confirm.moves', { folder, quarantine: quarantine.value }),
    t('local.private.confirm.startsOver'),
  ];
});

const CANCEL = 0;
const buttons = computed((): DialogButton[] => [
  { label: t('local.private.confirm.cancel'), variant: 'plain', testId: 'confirm-cancel' },
  { label: t('local.private.confirm.action'), variant: 'fill', icon: FolderLock, testId: 'confirm-action' },
]);
const bodyId = useId();

let answered = false;
function choose(index: number): void {
  if (answered) return;
  answered = true;
  emit('answer', { kind: 'startFresh', confirmed: index !== CANCEL });
}
</script>

<template>
  <OverlayDialog
    severity="danger"
    title-only
    :icon="FolderLock"
    :title="t('local.private.confirm.title', { folder: request.folder })"
    :buttons="buttons"
    :initial-focus="CANCEL"
    :cancel-index="CANCEL"
    :scroll-description-id="bodyId"
    wide
    test-id="local-fresh-confirm"
    @choose="choose"
  >
    <template #title>
      <PathText :text="t('local.private.confirm.title', { folder: isolated(request.folder) })" />
    </template>
    <template #scroll>
      <div
        :id="bodyId"
        class="flex flex-col gap-3"
      >
        <NumberedList data-testid="local-fresh-steps">
          <li
            v-for="step in steps"
            :key="step"
          >
            <PathText :text="step" />
          </li>
        </NumberedList>
        <p
          v-if="request.sshKeys > 0"
          data-testid="local-fresh-keys-later"
          class="flex items-start gap-2 text-12/relaxed text-(--d-muted)"
        >
          <KeyRound
            aria-hidden="true"
            class="mt-0.5 size-3.5 shrink-0"
          />
          <span>{{ t('local.private.confirm.keys') }}</span>
        </p>
        <p
          data-testid="local-fresh-close-others"
          class="flex items-start gap-2 rounded-8 bg-(--d-warning-fill)/12 px-2.5 py-2 text-12/relaxed text-(--d-warning-text)"
        >
          <TriangleAlert
            aria-hidden="true"
            class="mt-0.5 size-3.5 shrink-0"
          />
          <span>{{ t('local.private.confirm.closeOthers') }}</span>
        </p>
      </div>
    </template>
  </OverlayDialog>
</template>

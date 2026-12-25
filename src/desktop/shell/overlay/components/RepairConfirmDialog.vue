<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bot, FolderLock, KeyRound, Lock, SquareTerminal } from 'lucide-vue-next';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import { isolated, withoutIsolates } from '@shared/bidi-isolate';
import { visibleText } from '@shared/visible-text';
import NumberedList from '../../components/NumberedList.vue';
import { PathText } from '../../components/path-text';
import type { FolderRepairMode, RemovalRun } from '../../../preload/overlay-channels';

// S12: Make private's confirmation, open while mode is set and mounted while closed so its exit plays. Read is a warning that
// stops nothing; write starts the folder fresh. Cancel is focused first, so Enter alone never changes anything, and Escape
// answers Cancel. sshKeys: Damocles' SSH private keys the refusal counted in the folder, which add D22's line; runs: the
// running work write stops, as Remove Damocles server lists it; inPlace: the folder is a dev container's data volume, which
// keeps its place while its entries move aside inside it.
const props = defineProps<{ mode: FolderRepairMode | undefined; hostName: string; folder: string; sshKeys: number; runs: readonly RemovalRun[]; inPlace: boolean }>();
const emit = defineEmits<{ choose: [confirmed: boolean]; closeAutoFocus: [event: Event] }>();
const { t } = useI18n();

// The last mode asked keeps showing while the dialog plays its exit.
const shown = ref(props.mode);
watch(() => props.mode, (next) => {
  if (next) shown.value = next;
});
const read = computed(() => shown.value === 'read');
const folderPath = computed(() => isolated(props.folder));
const title = computed(() => (read.value ? t('remote.repair.confirm.readTitle', { folder: folderPath.value }) : t('remote.repair.confirm.writeTitle', { name: props.hostName })));
// the stage names the quarantine by the UTC time it moves the folder, which is not known yet
const plannedQuarantine = computed(() => {
  const time = t('remote.repair.confirm.quarantineTime');
  return isolated(props.inPlace ? `${props.folder}/.damocles-quarantine-${time}-*` : `${props.folder}-quarantine-${time}`);
});
// the dialog is described by its description, which ends at "This:", and by what it does
const descriptionId = useId();
const stepsId = useId();
const cancelButton = ref<InstanceType<typeof Button> | null>(null);

function focusCancel(event: Event): void {
  event.preventDefault();
  (cancelButton.value?.$el as HTMLElement | undefined)?.focus();
}
</script>

<template>
  <AlertDialog
    :open="mode !== undefined"
    @update:open="(open: boolean) => !open && emit('choose', false)"
  >
    <AlertDialogContent
      data-testid="repair-confirm-dialog"
      :data-mode="shown"
      :aria-describedby="`${descriptionId} ${stepsId}`"
      class="flex max-h-[calc(100%-2.5rem)] max-w-lg flex-col gap-0 overflow-hidden p-0"
      :class="read ? '' : 'border-(--d-danger-fill)/50'"
      @open-auto-focus="focusCancel"
      @close-auto-focus="(event: Event) => emit('closeAutoFocus', event)"
    >
      <ConfirmDialogLayout
        v-if="shown"
        :icon="read ? Lock : FolderLock"
        :tone="read ? 'warning' : 'danger'"
        :title="withoutIsolates(title)"
        :description-id="descriptionId"
      >
        <template #title>
          <PathText :text="title" />
        </template>
        <template #description>
          <PathText :text="read ? t('remote.repair.confirm.readDescription', { name: hostName }) : t('remote.repair.confirm.writeDescription', { folder: folderPath })" />
        </template>
        <ul
          v-if="read"
          :id="stepsId"
          class="flex list-disc flex-col gap-2 ps-4.5 text-12.5/relaxed marker:text-(--d-faint-text)"
        >
          <li class="wrap-anywhere">
            <PathText :text="t('remote.repair.confirm.readPrivate', { folder: folderPath })" />
          </li>
          <li>{{ t('remote.repair.confirm.readNothingStops') }}</li>
          <li>{{ t('remote.repair.confirm.readDeletes') }}</li>
        </ul>
        <p
          v-if="read && sshKeys > 0"
          data-testid="repair-keys-later"
          class="flex items-start gap-2 text-12/relaxed text-(--d-muted)"
        >
          <KeyRound
            aria-hidden="true"
            class="mt-0.5 size-3.5 shrink-0"
          />
          <span>{{ t('remote.repair.confirm.keys', { name: hostName }) }}</span>
        </p>
        <template v-if="!read">
          <NumberedList
            :id="stepsId"
            data-testid="repair-write-steps"
          >
            <li>
              <span data-step-text>{{ t('remote.repair.confirm.writeStops', { name: hostName }) }}</span>
              <ul
                v-if="runs.length > 0"
                :aria-label="t('remote.removeServer.runs', { name: hostName })"
                class="mt-2 flex max-h-46.25 flex-col gap-px overflow-y-auto overscroll-contain rounded-9 bg-(--d-hover) px-2.5 py-1.5"
              >
                <li
                  v-for="run in runs"
                  :key="`${run.kind}:${run.id}`"
                  data-testid="removal-run"
                  :data-kind="run.kind"
                  class="flex h-7 shrink-0 items-center gap-2 text-12.5"
                >
                  <component
                    :is="run.kind === 'chat' ? Bot : SquareTerminal"
                    aria-hidden="true"
                    class="size-3.5 shrink-0 text-(--d-muted)"
                  />
                  <span class="min-w-0 flex-1 truncate">{{ visibleText(run.title) }}</span>
                  <span class="text-11 text-(--d-faint-text)">{{ t(`remote.removeServer.kind.${run.kind}`) }}</span>
                </li>
              </ul>
            </li>
            <li>
              <span data-step-text><PathText :text="t('remote.repair.confirm.writePrivate', { folder: folderPath })" /></span>
            </li>
            <li>
              <span data-step-text><PathText :text="t('remote.repair.confirm.writeMoves', { quarantine: plannedQuarantine })" /></span>
            </li>
            <li>
              <span data-step-text>{{ t('remote.repair.confirm.writeInstalls', { name: hostName }) }}</span>
            </li>
          </NumberedList>
          <div
            data-testid="repair-revoke-note"
            class="flex items-start gap-2 rounded-8 bg-(--d-warning-fill)/12 px-2.5 py-2 text-12/relaxed text-(--d-warning-text)"
          >
            <KeyRound
              aria-hidden="true"
              class="mt-0.5 size-3.5 shrink-0"
            />
            <div class="flex min-w-0 flex-col gap-1.5">
              <p>{{ t('remote.repair.confirm.writeRevoke') }}</p>
              <p v-if="sshKeys > 0">
                {{ t('remote.repair.confirm.keys', { name: hostName }) }}
              </p>
            </div>
          </div>
        </template>
        <template #footer>
          <Button
            ref="cancelButton"
            type="button"
            variant="outline"
            size="sm"
            data-testid="confirm-cancel"
            class="h-7.5 rounded-9 border-(--d-border2) bg-transparent px-3 text-12.5"
            @click="emit('choose', false)"
          >
            {{ t('remote.repair.confirm.cancel') }}
          </Button>
          <Button
            type="button"
            size="sm"
            :variant="read ? 'default' : 'destructive'"
            data-testid="confirm-action"
            class="h-7.5 gap-1.5 rounded-9 px-3.5 text-12.5 font-semibold [&_svg]:size-3.25"
            @click="emit('choose', true)"
          >
            <FolderLock
              v-if="!read"
              aria-hidden="true"
            />
            {{ read ? t('remote.repair.confirm.readAction') : t('remote.repair.confirm.writeAction') }}
          </Button>
        </template>
      </ConfirmDialogLayout>
    </AlertDialogContent>
  </AlertDialog>
</template>

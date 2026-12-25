<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Bot, Laptop, SquareTerminal, Trash2, Users } from 'lucide-vue-next';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import { visibleText } from '@shared/visible-text';
import type { RemovalInfo, RemoveServerOptions } from '../../../preload/overlay-channels';

// Remove Damocles server: what it stops on the host, and a box for each change Damocles made there, since an uninstaller
// undoes only what it did. Open while info is set, and mounted while closed so its exit plays. Cancel is focused first, so
// Enter alone never removes anything.
const props = defineProps<{ hostName: string; info: RemovalInfo | undefined }>();
const emit = defineEmits<{ choose: [options: RemoveServerOptions | null] }>();
const { t, locale } = useI18n();

// The last facts asked about keep showing while the dialog plays its exit.
const shown = ref(props.info);
const removeKey = ref(props.info?.offerRemoveKey ?? false);
const disableLinger = ref(false);
watch(() => props.info, (next) => {
  if (!next) return;
  shown.value = next;
  removeKey.value = next.offerRemoveKey;
  disableLinger.value = false;
});
// the other devices the removal disconnects, which stay disconnected until their user connects them
const devices = computed(() => {
  const names = shown.value?.otherDevices ?? [];
  if (names.length === 0) return undefined;
  return t('remote.removeServer.devices', { devices: new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(names.map((name) => visibleText(name))), name: props.hostName }, names.length);
});
// the other records on the shared key, which ask for a password after its line goes if they sign in to the same account
const sharedKeyHosts = computed(() => shown.value?.sharedKeyHosts.map((name) => visibleText(name)) ?? []);
// one or two hosts are named in the sentence; from three the count leads and a list names each
const SHARED_KEY_NAMED = 2;
const sharedKeyNote = computed(() => {
  const names = sharedKeyHosts.value;
  if (names.length > SHARED_KEY_NAMED) return t('remote.removeServer.sharedKeyHostsMany', { count: shown.value?.sharedKeyHostCount ?? 0, name: props.hostName });
  return t('remote.removeServer.sharedKeyHosts', { hosts: new Intl.ListFormat(locale.value, { type: 'conjunction' }).format(names), name: props.hostName }, names.length);
});
// the hosts past those main names
const sharedKeyMore = computed(() => (shown.value?.sharedKeyHostCount ?? 0) - sharedKeyHosts.value.length);
const keyId = useId();
const lingerId = useId();
const sharedKeyNoteId = useId();
const showsSharedKeyNote = computed(() => removeKey.value && sharedKeyHosts.value.length > 0);
// what the key box and the confirm button do to those hosts, for as long as the note says it
const describedByNote = computed(() => (shown.value?.offerRemoveKey && showsSharedKeyNote.value ? sharedKeyNoteId : undefined));
const cancelButton = ref<InstanceType<typeof Button> | null>(null);

function confirm(): void {
  const info = shown.value;
  if (info) emit('choose', { removeKey: info.offerRemoveKey && removeKey.value, disableLinger: info.offerDisableLinger && disableLinger.value });
}

function focusCancel(event: Event): void {
  event.preventDefault();
  (cancelButton.value?.$el as HTMLElement | undefined)?.focus();
}

const CHECKBOX = 'size-3.75 shrink-0 rounded-xs border-(--d-border2) data-[state=checked]:border-(--d-accent-fill) data-[state=checked]:bg-(--d-accent-fill) data-[state=checked]:text-(--d-on-accent) [&_svg]:size-2.75';
</script>

<template>
  <AlertDialog
    :open="info !== undefined"
    @update:open="(open: boolean) => !open && emit('choose', null)"
  >
    <AlertDialogContent
      data-testid="remove-server-dialog"
      class="flex max-h-[calc(100%-2.5rem)] max-w-lg flex-col gap-0 overflow-hidden border-(--d-danger-fill)/50 p-0"
      @open-auto-focus="focusCancel"
    >
      <ConfirmDialogLayout
        v-if="shown"
        :icon="Trash2"
        tone="danger"
        :title="t('remote.removeServer.title', { name: hostName })"
        :description="t('remote.removeServer.body', { name: hostName })"
      >
        <ul
          v-if="shown.runs.length > 0"
          :aria-label="t('remote.removeServer.runs', { name: hostName })"
          class="flex flex-col gap-px rounded-9 bg-(--d-hover) px-2.5 py-1.5"
        >
          <li
            v-for="run in shown.runs"
            :key="`${run.kind}:${run.id}`"
            data-testid="removal-run"
            :data-kind="run.kind"
            class="flex h-7 items-center gap-2 text-12.5"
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
        <p
          v-if="devices"
          data-testid="remove-server-devices"
          class="flex gap-2 text-12.5/relaxed text-(--d-text)"
        >
          <Laptop
            aria-hidden="true"
            class="mt-0.75 size-3.5 shrink-0 text-(--d-muted)"
          />
          <span class="min-w-0">{{ devices }}</span>
        </p>
        <p class="text-12.5/relaxed text-(--d-muted)">
          {{ t('remote.removeServer.stays') }}
        </p>
        <div
          v-if="shown.offerRemoveKey"
          class="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2"
        >
          <Checkbox
            :id="keyId"
            :checked="removeKey"
            data-testid="remove-server-key"
            :aria-describedby="describedByNote"
            :class="CHECKBOX"
            @update:checked="removeKey = $event"
          />
          <label
            :for="keyId"
            class="cursor-pointer text-12.5"
          >{{ t('remote.removeServer.removeKey') }}</label>
          <div
            v-if="showsSharedKeyNote"
            data-testid="remove-server-shared-key"
            class="col-start-2 flex gap-2 rounded-8 bg-(--d-warning-fill)/12 px-2.5 py-2 text-12/relaxed text-(--d-warning-text) forced-colors:border"
          >
            <Users
              aria-hidden="true"
              class="mt-0.5 size-3.5 shrink-0"
            />
            <div class="flex min-w-0 flex-1 flex-col gap-2">
              <p
                :id="sharedKeyNoteId"
                class="wrap-anywhere"
              >
                {{ sharedKeyNote }}
              </p>
              <ul
                v-if="sharedKeyHosts.length > SHARED_KEY_NAMED"
                role="list"
                :aria-label="t('remote.removeServer.sharedKeyHostsList')"
                tabindex="0"
                class="grid max-h-39 auto-rows-[1.5rem] grid-cols-[repeat(auto-fill,minmax(min(100%,5.75rem),1fr))] gap-x-2 overflow-y-auto overscroll-contain rounded-7 border border-(--d-warning-fill)/25 bg-(--d-bg)/40 px-2.5 py-1.5 focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"
              >
                <li
                  v-for="host in sharedKeyHosts"
                  :key="host"
                  class="flex min-w-0 items-center font-mono text-11 text-(--d-text)"
                >
                  <span
                    class="min-w-0 truncate"
                    :title="host"
                  >{{ host }}</span>
                </li>
                <li
                  v-if="sharedKeyMore > 0"
                  class="flex min-w-0 items-center text-11 text-(--d-text)"
                >
                  {{ t('remote.marked.more', { count: sharedKeyMore }) }}
                </li>
              </ul>
            </div>
          </div>
        </div>
        <div
          v-if="shown.offerDisableLinger"
          class="flex items-center gap-2"
        >
          <Checkbox
            :id="lingerId"
            :checked="disableLinger"
            data-testid="remove-server-linger"
            :class="CHECKBOX"
            @update:checked="disableLinger = $event"
          />
          <label
            :for="lingerId"
            class="cursor-pointer text-12.5"
          >{{ t('remote.removeServer.disableLinger') }}</label>
        </div>
        <template #footer>
          <Button
            ref="cancelButton"
            type="button"
            variant="outline"
            size="sm"
            data-testid="remove-server-cancel"
            class="h-7.5 rounded-9 border-(--d-border2) bg-transparent px-3 text-12.5"
            @click="emit('choose', null)"
          >
            {{ t('remote.removeServer.cancel') }}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="remove-server-confirm"
            :aria-describedby="describedByNote"
            class="h-7.5 gap-1.5 rounded-9 px-3.5 text-12.5 font-semibold [&_svg]:size-3.25"
            @click="confirm"
          >
            <Trash2 aria-hidden="true" />
            {{ t('remote.removeServer.confirm') }}
          </Button>
        </template>
      </ConfirmDialogLayout>
    </AlertDialogContent>
  </AlertDialog>
</template>

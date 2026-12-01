<script setup lang="ts">
import { shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { FilePenLine, LoaderCircle } from 'lucide-vue-next';
import { AlertDialog, AlertDialogContent } from '@/components/ui/alert-dialog';
import ConfirmDialogLayout from '@/components/ConfirmDialogLayout.vue';
import type { SettingsLeaveGuard } from './leave-guard';

const props = defineProps<{
  /** The page asked about; null closes the question. */
  guard: SettingsLeaveGuard | null;
  saving: boolean;
}>();

const emit = defineEmits<{
  (e: 'save'): void;
  (e: 'discard'): void;
  /** Keep editing, Escape included: the modal stays on the page. */
  (e: 'keep'): void;
}>();

const { t } = useI18n();
// The question keeps its words through its exit, after the guard is gone.
const shown = shallowRef<SettingsLeaveGuard | null>(props.guard);
watch(() => props.guard, (guard) => {
  if (guard) shown.value = guard;
});

const keep = shallowRef<HTMLButtonElement | null>(null);

// The answer that loses nothing takes focus.
function focusKeep(event: Event): void {
  event.preventDefault();
  keep.value?.focus();
}

const BUTTON = 'd-press flex h-7.5 items-center gap-1.5 rounded-9 px-3 text-12.5 transition-colors';
</script>

<template>
  <AlertDialog
    :open="guard !== null"
    @update:open="(open: boolean) => !open && emit('keep')"
  >
    <AlertDialogContent
      class="max-w-md gap-0 overflow-hidden p-0"
      data-testid="settings-leave-question"
      @open-auto-focus="focusKeep"
    >
      <ConfirmDialogLayout
        v-if="shown"
        :icon="FilePenLine"
        tone="warning"
        :title="t('settingsModal.leave.title', { name: shown.name })"
        :description="shown.canSave() ? t('settingsModal.leave.body', { name: shown.name }) : t('settingsModal.leave.blocked', { name: shown.name })"
      >
        <template #footer>
          <button
            type="button"
            :class="[BUTTON, 'mr-auto border border-(--d-border2) text-(--d-danger-text) hover:bg-(--d-hover)']"
            data-testid="settings-leave-discard"
            @click="emit('discard')"
          >
            {{ t('settingsModal.leave.discard') }}
          </button>
          <button
            ref="keep"
            type="button"
            :class="[BUTTON, 'border border-(--d-border2) hover:bg-(--d-hover)']"
            data-testid="settings-leave-keep"
            @click="emit('keep')"
          >
            {{ t('settingsModal.leave.keep') }}
          </button>
          <button
            type="button"
            :class="[BUTTON, 'min-w-20 justify-center bg-(--d-accent-fill) px-3.5 font-semibold text-(--d-on-accent) enabled:hover:brightness-110 disabled:opacity-(--d-opacity-disabled) aria-disabled:cursor-default']"
            :disabled="!shown.canSave()"
            :aria-disabled="saving || undefined"
            data-testid="settings-leave-save"
            @click="!saving && emit('save')"
          >
            <LoaderCircle
              v-if="saving"
              class="d-spinning size-3.5"
              aria-hidden="true"
            />{{ saving ? t('settingsModal.models.endpoint.saving') : t('settingsModal.models.endpoint.save') }}
          </button>
        </template>
      </ConfirmDialogLayout>
    </AlertDialogContent>
  </AlertDialog>
</template>

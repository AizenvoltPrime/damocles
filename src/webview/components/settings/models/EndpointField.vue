<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert } from 'lucide-vue-next';
import { useEndpointErrors } from './endpoint-errors';

const props = defineProps<{
  label: string;
  /** Core's field path (`baseUrl`, `models.2.id`) whose error shows under this field. */
  path: string;
  hint?: string | undefined;
  optional?: boolean;
  /** No bordered box: the slot draws its own control (a select). */
  bare?: boolean;
}>();

const { t } = useI18n();
const errors = useEndpointErrors();
const id = useId();
const hintId = `${id}-hint`;
const errorId = `${id}-error`;
const error = computed(() => errors.message(props.path));
const describedby = computed(() => [error.value ? errorId : undefined, props.hint ? hintId : undefined].filter(Boolean).join(' ') || undefined);

const root = ref<HTMLElement | null>(null);
// The form asks for focus on a field that was not mounted yet (its model row just opened); the field takes it as it mounts.
function claimFocus(): void {
  if (errors.focusRequest.value !== props.path) return;
  const control = root.value?.querySelector<HTMLElement>(`[data-field="${CSS.escape(props.path)}"]`);
  if (!control) return;
  errors.focusRequest.value = null;
  control.focus();
}
onMounted(claimFocus);
watch(errors.focusRequest, () => void nextTick(claimFocus));
</script>

<template>
  <div
    ref="root"
    class="sm-field mb-0 min-w-0"
  >
    <label
      :for="id"
      class="sm-field-label"
    >
      {{ label }}
      <span
        v-if="optional"
        class="font-normal text-(--d-faint)"
      >{{ t('settingsModal.models.endpoint.optional') }}</span>
    </label>
    <slot
      v-if="bare"
      :id="id"
      :describedby="describedby"
      :invalid="error !== undefined"
    />
    <!-- each refused save remounts the box, which replays the shake -->
    <div
      v-else
      :key="error ? errors.seq.value : 0"
      class="sm-input sm-input-fill relative"
      :class="{ 'd-shake': error }"
      :data-invalid="error ? '' : undefined"
    >
      <slot
        :id="id"
        :describedby="describedby"
        :invalid="error !== undefined"
      />
    </div>
    <p
      v-if="error"
      :id="errorId"
      class="d-tuck-in flex items-start gap-1.5 text-11.5 text-(--d-danger-text)"
      role="alert"
      data-testid="endpoint-field-error"
    >
      <CircleAlert
        class="mt-0.5 size-3.25 flex-none"
        aria-hidden="true"
      />
      <span>{{ error }}</span>
    </p>
    <p
      v-if="hint"
      :id="hintId"
      class="sm-hint"
    >
      {{ hint }}
    </p>
  </div>
</template>

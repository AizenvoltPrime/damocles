<script setup lang="ts">
import { nextTick, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Info, Lock, Plus, X } from 'lucide-vue-next';
import SettingSwitch from '../controls/SettingSwitch.vue';
import EndpointField from './EndpointField.vue';
import { nextKey, type FormHeader } from './endpoint-form';

const props = withDefaults(defineProps<{
  label: string;
  /** Core's path of this list (`headers`); a row's fields are `<path>.<index>.name` and `.value`. */
  path: string;
  /** Provider headers may be secret; a model's headers are plain. */
  secrets: boolean;
  /** False once the base URL leaves the saved origin, where core no longer keeps the stored secret values. */
  storedKept?: boolean;
}>(), { storedKept: true });

const headers = defineModel<FormHeader[]>({ required: true });

const { t } = useI18n();
const labelId = useId();
const list = ref<HTMLElement | null>(null);
const addButton = ref<HTMLButtonElement | null>(null);

const headerName = (header: FormHeader): string => header.name.trim() || t('settingsModal.models.endpoint.newHeader');
// A stored secret value stays with the origin and Location it was saved for, so the value must be typed again.
const movedNote = (header: FormHeader): boolean => !props.storedKept && header.secret && header.stored && header.value === '';
const movedId = (header: FormHeader): string => `${labelId}-${header.key}-moved`;

async function add(): Promise<void> {
  headers.value = [...headers.value, { key: nextKey(), name: '', secret: false, value: '', stored: false }];
  await nextTick();
  list.value?.querySelector<HTMLInputElement>('li:last-child input')?.focus();
}

// Focus stays in the list: the row that takes the removed one's place, else the one before it, else Add header.
async function remove(key: number): Promise<void> {
  const index = headers.value.findIndex((header) => header.key === key);
  headers.value = headers.value.filter((header) => header.key !== key);
  await nextTick();
  const rows = list.value?.querySelectorAll<HTMLElement>(':scope > li') ?? [];
  const next = rows[Math.min(index, rows.length - 1)];
  (next?.querySelector<HTMLInputElement>('input') ?? addButton.value)?.focus();
}
</script>

<template>
  <div class="flex min-w-0 flex-col gap-2">
    <span
      :id="labelId"
      class="sm-field-label"
    >
      {{ label }}
      <span class="font-normal text-(--d-faint)">{{ t('settingsModal.models.endpoint.optional') }}</span>
    </span>
    <ul
      v-if="headers.length > 0"
      ref="list"
      class="flex flex-col gap-2"
      :aria-labelledby="labelId"
      :data-testid="`endpoint-headers-${path}`"
    >
      <li
        v-for="(header, index) in headers"
        :key="header.key"
        class="d-row-arrive grid grid-cols-1 items-end gap-2.5 rounded-10 border border-(--d-border) bg-(--d-panel) px-3 py-2.5 @min-[28rem]/settings:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto]"
        data-testid="endpoint-header-row"
      >
        <EndpointField
          :label="t('settingsModal.models.endpoint.headerName')"
          :path="`${path}.${index}.name`"
        >
          <template #default="{ id, describedby, invalid }">
            <input
              :id="id"
              v-model="header.name"
              type="text"
              placeholder="X-Header"
              spellcheck="false"
              autocomplete="off"
              :aria-describedby="describedby"
              :aria-invalid="invalid ? 'true' : undefined"
              :data-field="`${path}.${index}.name`"
            >
          </template>
        </EndpointField>
        <EndpointField
          :label="t('settingsModal.models.endpoint.headerValue')"
          :path="`${path}.${index}.value`"
        >
          <template #default="{ id, describedby, invalid }">
            <Lock
              v-if="header.secret"
              class="size-3.25 flex-none text-(--d-faint)"
              aria-hidden="true"
            />
            <!-- a stored secret is never sent back, so its field stays empty and the dots say it is set -->
            <input
              :id="id"
              v-model="header.value"
              :type="header.secret ? 'password' : 'text'"
              :placeholder="header.secret && header.stored && storedKept ? '••••••••' : undefined"
              spellcheck="false"
              :autocomplete="header.secret ? 'new-password' : 'off'"
              :aria-describedby="[describedby, movedNote(header) ? movedId(header) : undefined].filter(Boolean).join(' ') || undefined"
              :aria-invalid="invalid ? 'true' : undefined"
              :data-field="`${path}.${index}.value`"
              data-testid="endpoint-header-value"
            >
          </template>
        </EndpointField>
        <div class="flex min-h-8 items-center justify-between gap-2">
          <label
            v-if="secrets"
            class="inline-flex items-center gap-2 text-12"
          >
            <SettingSwitch
              v-model="header.secret"
              :label="t('settingsModal.models.endpoint.secretOf', { name: headerName(header) })"
              data-testid="endpoint-header-secret"
            />
            {{ t('settingsModal.models.endpoint.secret') }}
          </label>
          <button
            type="button"
            class="sm-icon-button"
            :aria-label="t('settingsModal.models.endpoint.removeHeader', { name: headerName(header) })"
            :title="t('settingsModal.models.endpoint.removeHeader', { name: headerName(header) })"
            data-testid="endpoint-header-remove"
            @click="remove(header.key)"
          >
            <X
              class="size-3.5"
              aria-hidden="true"
            />
          </button>
        </div>
        <p
          v-if="movedNote(header)"
          :id="movedId(header)"
          class="d-tuck-in col-span-full -mt-1 flex items-start gap-1.5 text-11.5/snug text-pretty text-(--d-warning-text)"
          data-testid="endpoint-header-secret-moved"
        >
          <Info
            class="mt-0.5 size-3 flex-none"
            aria-hidden="true"
          />
          <span>{{ t('settingsModal.models.endpoint.secretMoved') }}</span>
        </p>
      </li>
    </ul>
    <div>
      <button
        ref="addButton"
        type="button"
        class="sm-button"
        :data-testid="`endpoint-add-header-${path}`"
        @click="add"
      >
        <Plus
          class="size-3"
          aria-hidden="true"
        />{{ t('settingsModal.models.endpoint.addHeader') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Globe, Laptop, Route, Server } from 'lucide-vue-next';
import { isLoopbackEndpoint, type EndpointLocation, type UserModelsChatView, type UserModelsState } from '@shared/user-models';
import { useLocalizedText } from '@/composables/useLocalizedText';
import type { LocalizedText } from '@shared/localized-text';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import SettingSelect, { type SelectOption } from '../controls/SettingSelect.vue';

const props = defineProps<{
  modelValue: EndpointLocation;
  baseUrl: string;
  locations: UserModelsState['locations'];
  /** Set for a remote chat's settings: the reach line of each choice, as core computed it for that chat's host. */
  chat: UserModelsChatView | undefined;
}>();

const emit = defineEmits<{ (e: 'update:modelValue', value: EndpointLocation): void }>();

const { t } = useI18n();
const { rt } = useLocalizedText();
const labelId = useId();
const reachId = useId();

// A choice's key: 'direct', 'thisComputer' or 'host:<id>'.
type MachineKey = 'thisComputer' | `host:${string}`;
const keyOf = (location: EndpointLocation): 'direct' | MachineKey => (location.kind === 'host' ? `host:${location.hostId}` : location.kind);
const locationOf = (key: string): EndpointLocation => (key.startsWith('host:') ? { kind: 'host', hostId: key.slice('host:'.length) } : key === 'thisComputer' ? { kind: 'thisComputer' } : { kind: 'direct' });

// A loopback address names a machine's own server, so the user picks the machine it runs on; any other address is either
// reached by every machine or only through one of them (docs/custom-models.md "Reach").
const loopback = computed(() => isLoopbackEndpoint(props.baseUrl.trim()));
const unavailable = computed<LocalizedText | undefined>(() => ('unavailable' in props.locations ? props.locations.unavailable : undefined));
// A saved host this computer no longer lists keeps its choice, named by its id.
const hosts = computed(() => {
  const listed = 'hosts' in props.locations ? props.locations.hosts : [];
  const current = props.modelValue;
  return current.kind === 'host' && !listed.some((host) => host.id === current.hostId) ? [...listed, { id: current.hostId, name: current.hostId }] : listed;
});

interface Choice {
  key: string;
  title: string;
  description: string;
  icon: typeof Globe;
  disabled: boolean;
}

const unavailableText = computed(() => (unavailable.value ? rt(unavailable.value) : undefined));
const machineChoices = computed<Choice[]>(() => [
  { key: 'thisComputer', title: t('settingsModal.models.location.thisComputer'), description: unavailableText.value ?? t('settingsModal.models.location.thisComputerHint'), icon: Laptop, disabled: unavailable.value !== undefined },
  ...hosts.value.map((host) => ({ key: `host:${host.id}`, title: host.name, description: unavailableText.value ?? t('settingsModal.models.location.hostHint', { host: host.name }), icon: Server, disabled: unavailable.value !== undefined })),
]);
const directChoice = computed<Choice>(() => ({ key: 'direct', title: t('settingsModal.models.location.direct'), description: t('settingsModal.models.location.directHint'), icon: Globe, disabled: false }));
const choices = computed<Choice[]>(() => (loopback.value
  ? [directChoice.value, ...machineChoices.value]
  : [directChoice.value, { key: 'through', title: t('settingsModal.models.location.reachThrough'), description: unavailableText.value ?? t('settingsModal.models.location.reachThroughHint'), icon: Route, disabled: unavailable.value !== undefined }]));

const selected = computed(() => {
  const key = keyOf(props.modelValue);
  return loopback.value || key === 'direct' ? key : 'through';
});
// The machine "Reach through" names; This computer until the user picks another.
const throughMachine = computed<MachineKey>(() => {
  const key = keyOf(props.modelValue);
  return key === 'direct' ? 'thisComputer' : key;
});
const machineOptions = computed<SelectOption<string>[]>(() => machineChoices.value.map((choice) => ({ value: choice.key, label: choice.title })));

function select(value: unknown): void {
  if (typeof value !== 'string') return;
  emit('update:modelValue', locationOf(value === 'through' ? throughMachine.value : value));
}

const reach = computed(() => {
  const chat = props.chat;
  if (!chat) return undefined;
  const location = props.modelValue;
  if (location.kind === 'direct') return rt(loopback.value ? chat.reach.directLoopback : chat.reach.direct);
  if (location.kind === 'thisComputer') return rt(chat.reach.thisComputer);
  const line = chat.reach.hosts.find((candidate) => candidate.hostId === location.hostId);
  return line === undefined ? undefined : rt(line.text);
});
</script>

<template>
  <div
    class="sm-field mb-0 min-w-0"
    data-testid="endpoint-location"
  >
    <span
      :id="labelId"
      class="sm-field-label"
    >{{ t('settingsModal.models.location.label') }}</span>
    <RadioGroup
      :key="loopback ? 'loopback' : 'address'"
      :model-value="selected"
      :aria-labelledby="labelId"
      class="d-swap-in grid-cols-1 gap-2"
      :class="loopback && '@min-[45rem]/settings:grid-cols-2'"
      :data-form="loopback ? 'loopback' : 'address'"
      @update:model-value="select"
    >
      <label
        v-for="choice in choices"
        :key="choice.key"
        :for="`${labelId}-${choice.key}`"
        class="flex min-w-0 items-start gap-2.5 rounded-10 border border-(--d-border2) p-3 transition-colors duration-150 has-data-[state=checked]:border-(--d-accent-fill) has-data-[state=checked]:bg-(--d-accent-soft)"
        :class="choice.disabled ? 'cursor-default bg-(--d-panel)' : 'cursor-pointer bg-(--d-card) hover:border-[color-mix(in_srgb,var(--d-accent-fill)_55%,var(--d-border2))]'"
        :data-testid="`endpoint-location-${choice.key}`"
      >
        <RadioGroupItem
          :id="`${labelId}-${choice.key}`"
          :value="choice.key"
          :disabled="choice.disabled"
          :aria-labelledby="`${labelId}-${choice.key}-title`"
          :aria-describedby="`${labelId}-${choice.key}-desc`"
          class="mt-0.5"
        />
        <span class="flex min-w-0 flex-1 flex-col gap-0.75">
          <span
            :id="`${labelId}-${choice.key}-title`"
            class="flex flex-wrap items-center gap-1.5 font-medium wrap-anywhere"
            :class="choice.disabled && 'opacity-(--d-opacity-disabled)'"
          >
            <component
              :is="choice.icon"
              class="size-3.5 flex-none text-(--d-muted)"
              aria-hidden="true"
            />{{ choice.title }}
          </span>
          <span
            :id="`${labelId}-${choice.key}-desc`"
            class="text-12 text-pretty"
            :class="choice.disabled ? 'text-(--d-faint-text)' : 'text-(--d-muted)'"
          >{{ choice.description }}</span>
          <span
            v-if="choice.key === 'through' && !choice.disabled"
            class="mt-1 max-w-64"
            data-testid="endpoint-location-through-machine"
          >
            <SettingSelect
              :model-value="throughMachine"
              :options="machineOptions"
              :label="t('settingsModal.models.location.reachThrough')"
              @update:model-value="select"
            />
          </span>
        </span>
      </label>
    </RadioGroup>
    <div
      v-if="reach"
      class="mt-3 flex items-start gap-2.5 rounded-10 border border-(--d-border) bg-(--d-panel) p-3 text-12"
    >
      <Route
        class="mt-0.5 size-3.5 flex-none text-(--d-accent-text)"
        aria-hidden="true"
      />
      <span
        :id="reachId"
        role="status"
        aria-live="polite"
        class="min-w-0"
      >
        <span
          :key="reach"
          class="d-swap-in block"
          data-testid="endpoint-location-reach"
        >{{ reach }}</span>
      </span>
    </div>
  </div>
</template>

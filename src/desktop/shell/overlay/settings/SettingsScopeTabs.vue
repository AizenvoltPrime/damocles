<script setup lang="ts">
import { computed, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { Folder, Laptop } from 'lucide-vue-next';
import type { OverlaySettingsScope, OverlaySettingsScopes } from '../../../preload/overlay-channels';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { hostColorLook } from '@shared/host-colors';
import { SETTINGS_TAB, SETTINGS_TAB_INDICATOR } from './settings-tabs';

// pending: the tab clicked while main attaches it, shown selected meanwhile; selected: a tab shown without an attach (the
// host tab of a host that is not connected); hostAway: the host's state once it outlasted the grace, said by hostAwayText
const props = defineProps<{
  scopes: OverlaySettingsScopes;
  pending?: OverlaySettingsScope | undefined;
  selected?: OverlaySettingsScope | undefined;
  hostAway?: 'reconnecting' | 'signIn' | 'failed' | 'offline' | undefined;
  hostAwayText?: string | undefined;
}>();
const hostAwayId = useId();
// the dot springs in on a change of state, never as the modal opens
const stateChanged = ref(false);
watch(() => props.hostAway, () => {
  stateChanged.value = true;
});
const emit = defineEmits<{ (e: 'select', scope: OverlaySettingsScope): void }>();
const { t } = useI18n();

const host = computed(() => props.scopes.host.name);

function select(value: unknown): void {
  if (value === 'user' || value === 'machine' || value === 'project') emit('select', value);
}
</script>

<template>
  <!-- manual activation: each tab re-attaches the modal to a core, so arrow keys only move focus -->
  <Tabs
    :model-value="pending ?? selected ?? scopes.active"
    activation-mode="manual"
    class="gap-0"
    @update:model-value="select"
  >
    <TabsList
      :aria-label="t('settingsScope.label')"
      :aria-busy="pending !== undefined || undefined"
      class="relative h-auto w-full justify-start gap-1 rounded-none border-b border-(--d-border) bg-transparent p-0 pt-2.5 pr-4 pl-5"
      data-testid="settings-scope-tabs"
    >
      <TabsTrigger
        value="user"
        :class="SETTINGS_TAB"
        data-testid="settings-scope-user"
      >
        <Laptop aria-hidden="true" />
        {{ t('settingsScope.user') }}
      </TabsTrigger>
      <TabsTrigger
        value="machine"
        :class="SETTINGS_TAB"
        :title="host"
        :aria-describedby="hostAway ? hostAwayId : undefined"
        data-testid="settings-scope-host"
      >
        <!-- a host that is not connected keeps its place, its dot faint; a new state springs in, and a reconnect breathes -->
        <span
          :key="hostAway ?? 'connected'"
          aria-hidden="true"
          class="size-2 shrink-0"
          :class="stateChanged && 'd-icon-in'"
        >
          <span
            class="block size-2 rounded-full transition-colors duration-200 ease-out"
            :class="[hostAway ? 'bg-(--d-faint-fill)' : 'bg-(--tone)', hostAway === 'reconnecting' && 'd-pulsing']"
            :data-off="hostAway ? '' : undefined"
            :data-state="hostAway ?? 'connected'"
            data-testid="settings-scope-host-dot"
            v-bind="hostColorLook(scopes.host.color)"
          />
        </span>
        <span class="max-w-40 truncate">{{ host }}</span>
      </TabsTrigger>
      <TabsTrigger
        value="project"
        :class="SETTINGS_TAB"
        data-testid="settings-scope-project"
      >
        <Folder aria-hidden="true" />
        {{ t('settingsScope.project') }}
      </TabsTrigger>
      <TabsIndicator :class="SETTINGS_TAB_INDICATOR" />
    </TabsList>
    <!-- outside the tab, so the tab's name stays the host's; always mounted, so the description never names a missing id -->
    <span
      :id="hostAwayId"
      class="sr-only"
      data-testid="settings-scope-host-state"
    >{{ hostAway ? hostAwayText : '' }}</span>
  </Tabs>
</template>

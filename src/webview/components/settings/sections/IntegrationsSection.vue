<script setup lang="ts">
import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { UPLOAD_FOLDER_MAX_ENTRIES, UPLOAD_FOLDER_MAX_SIZE } from '@shared/types/constants';
import { TOOL_GROUP_SETTINGS } from '@shared/types/tools';
import { useSettingsStore } from '@/stores/useSettingsStore';
import SettingsRow from '../SettingsRow.vue';
import SettingInput from '../controls/SettingInput.vue';
import SettingSelect from '../controls/SettingSelect.vue';
import SettingSwitch from '../controls/SettingSwitch.vue';
import { parseWholeNumberIn } from '../parsers';
import { useSettingWrite } from '../settings-writes';
import { useToolGroupSwitch, type SwitchableToolGroup } from '../tool-groups';
import { useSettingsMachineHost, useSettingsPage } from '../settings-view';
import McpHostServers from '../McpHostServers.vue';

const { t } = useI18n();
const page = useSettingsPage();
const machineHost = useSettingsMachineHost();
const settingsStore = useSettingsStore();
const { mcpEnabled, imageGeneration, currentSettings } = storeToRefs(settingsStore);
const write = useSettingWrite();

const groups: { group: SwitchableToolGroup; id: string; name: string }[] = [
  { group: 'memory', id: 'damocles.memory.enabled', name: 'memory' },
  { group: 'compass', id: 'damocles.compass.enabled', name: 'compass' },
  { group: 'browser', id: 'damocles.browser.enabled', name: 'browser' },
  { group: 'web', id: 'damocles.pi.webSearch.enabled', name: 'webSearch' },
  { group: 'design', id: 'damocles.design.enabled', name: 'design' },
  // core reports the group only on the desktop app, so VS Code shows no row
  { group: 'artifacts', id: TOOL_GROUP_SETTINGS.artifacts, name: 'artifacts' },
];
const switches = groups.map((entry) => ({ ...entry, control: useToolGroupSwitch(entry.group) }));

function setMcp(enabled: boolean): void {
  write('damocles.mcp.enabled', { type: 'setMcpEnabled', enabled }, {
    apply: () => settingsStore.setMcpEnabled(enabled),
    revert: () => settingsStore.setMcpEnabled(!enabled),
  });
}

function setMemoryAutoExtract(enabled: boolean): void {
  write('damocles.memory.autoExtract.enabled', { type: 'setMemoryAutoExtract', enabled }, {
    apply: () => settingsStore.setSetting('memoryAutoExtract', enabled),
    revert: () => settingsStore.setSetting('memoryAutoExtract', !enabled),
  });
}

function setMemoryProfile(enabled: boolean): void {
  write('damocles.memory.profile.enabled', { type: 'setMemoryProfile', enabled }, {
    apply: () => settingsStore.setSetting('memoryProfile', enabled),
    revert: () => settingsStore.setSetting('memoryProfile', !enabled),
  });
}

function setMemoryInjectRerank(enabled: boolean): void {
  write('damocles.memory.rerank.injectMode', { type: 'setMemoryInjectRerank', enabled }, {
    apply: () => settingsStore.setSetting('memoryInjectRerank', enabled),
    revert: () => settingsStore.setSetting('memoryInjectRerank', !enabled),
  });
}

function setBrowserHeadless(headless: boolean): void {
  write('damocles.browser.headless', { type: 'setBrowserHeadless', headless }, {
    apply: () => settingsStore.setSetting('browserHeadless', headless),
    revert: () => settingsStore.setSetting('browserHeadless', !headless),
  });
}

function setUploadFolderMaxEntries(count: number): void {
  const before = currentSettings.value.browserUploadFolderMaxEntries;
  write('damocles.browser.uploadFolderMaxEntries', { type: 'setBrowserUploadFolderMaxEntries', count }, {
    apply: () => settingsStore.setSetting('browserUploadFolderMaxEntries', count),
    revert: () => settingsStore.setSetting('browserUploadFolderMaxEntries', before),
  });
}

function setUploadFolderMaxSize(mebibytes: number): void {
  const before = currentSettings.value.browserUploadFolderMaxSize;
  write('damocles.browser.uploadFolderMaxSize', { type: 'setBrowserUploadFolderMaxSize', mebibytes }, {
    apply: () => settingsStore.setSetting('browserUploadFolderMaxSize', mebibytes),
    revert: () => settingsStore.setSetting('browserUploadFolderMaxSize', before),
  });
}

const imageModelOptions = computed(() => (imageGeneration.value?.imageModels ?? []).map((model) => ({
  value: model.id,
  label: model.name,
  ...(model.provider === undefined ? {} : { group: { key: `provider:${model.provider}`, label: model.providerName ?? model.provider, logo: model.provider } }),
})));
const imageModelUnknown = computed(() => {
  const settings = imageGeneration.value;
  return settings !== null && settings.model !== '' && !settings.imageModels.some((model) => model.id === settings.model);
});
// The chosen model's provider without a credential; else, with no listed model chosen, the hint for having no provider at all.
const imageNeedsKey = computed(() => {
  const settings = imageGeneration.value;
  if (settings === null) return undefined;
  const chosen = settings.imageModels.find((model) => model.id === settings.model);
  const configured = (provider: string | undefined): boolean => (provider === 'radius' ? settings.radiusConfigured === true : settings.openRouterConfigured);
  if (chosen !== undefined) return configured(chosen.provider) ? undefined : t('settingsModal.imageNeedsProviderKey', { provider: chosen.providerName ?? 'OpenRouter' });
  return settings.openRouterConfigured || settings.radiusConfigured === true ? undefined : t('settingsModal.imageNeedsKey');
});

// The revert puts back only the patched field, so it never undoes the other image row's write.
function setImage(key: string, message: Parameters<typeof write>[1], patch: { enabled: boolean } | { model: string }): void {
  const before = imageGeneration.value;
  if (!before) return;
  const undo = 'enabled' in patch ? { enabled: before.enabled } : { model: before.model };
  write(key, message, {
    apply: () => settingsStore.setImageGeneration({ ...before, ...patch }),
    revert: () => settingsStore.setImageGeneration({ ...(imageGeneration.value ?? before), ...undo }),
  });
}

function setImageEnabled(enabled: boolean): void {
  setImage('damocles.imageGeneration.enabled', { type: 'setImageGenerationEnabled', enabled }, { enabled });
}

function setImageModel(model: string): void {
  setImage('damocles.imageGeneration.model', { type: 'setImageGenerationModel', model }, { model });
}
</script>

<template>
  <SettingsRow id="damocles.mcp.enabled">
    <SettingSwitch
      :model-value="mcpEnabled"
      :label="t('settingsModal.rows.mcp.label')"
      @update:model-value="setMcp"
    />
  </SettingsRow>
  <McpHostServers
    v-if="machineHost()"
    :host="machineHost()!"
  />
  <template
    v-for="entry in switches"
    :key="entry.id"
  >
    <SettingsRow
      v-if="entry.control.status.value"
      :id="entry.id"
    >
      <SettingSwitch
        :model-value="entry.control.status.value.enabled"
        :label="t(`settingsModal.rows.${entry.name}.label`)"
        @update:model-value="entry.control.set"
      />
    </SettingsRow>
    <template v-if="entry.group === 'memory' && entry.control.status.value?.enabled">
      <SettingsRow id="damocles.memory.autoExtract.enabled">
        <SettingSwitch
          :model-value="currentSettings.memoryAutoExtract"
          :label="t('settingsModal.rows.memoryAutoExtract.label')"
          @update:model-value="setMemoryAutoExtract"
        />
      </SettingsRow>
      <SettingsRow id="damocles.memory.profile.enabled">
        <SettingSwitch
          :model-value="currentSettings.memoryProfile"
          :label="t('settingsModal.rows.memoryProfile.label')"
          @update:model-value="setMemoryProfile"
        />
      </SettingsRow>
      <SettingsRow id="damocles.memory.rerank.injectMode">
        <SettingSwitch
          :model-value="currentSettings.memoryInjectRerank"
          :label="t('settingsModal.rows.memoryInjectRerank.label')"
          @update:model-value="setMemoryInjectRerank"
        />
      </SettingsRow>
    </template>
    <template v-if="entry.group === 'browser' && entry.control.status.value?.enabled">
      <SettingsRow id="damocles.browser.headless">
        <SettingSwitch
          :model-value="currentSettings.browserHeadless"
          :label="t('settingsModal.rows.browserHeadless.label')"
          @update:model-value="setBrowserHeadless"
        />
      </SettingsRow>
      <SettingsRow id="damocles.browser.uploadFolderMaxEntries">
        <SettingInput
          :model-value="String(currentSettings.browserUploadFolderMaxEntries)"
          :parse="(raw) => parseWholeNumberIn(raw, UPLOAD_FOLDER_MAX_ENTRIES, t)"
          :label="t('settingsModal.rows.browserUploadFolderMaxEntries.label')"
          :suffix="t('settingsModal.units.entries')"
          inputmode="numeric"
          @commit="setUploadFolderMaxEntries"
        />
      </SettingsRow>
      <SettingsRow id="damocles.browser.uploadFolderMaxSize">
        <SettingInput
          :model-value="String(currentSettings.browserUploadFolderMaxSize)"
          :parse="(raw) => parseWholeNumberIn(raw, UPLOAD_FOLDER_MAX_SIZE, t)"
          :label="t('settingsModal.rows.browserUploadFolderMaxSize.label')"
          :suffix="t('settingsModal.units.mebibytes')"
          inputmode="numeric"
          @commit="setUploadFolderMaxSize"
        />
      </SettingsRow>
    </template>
  </template>

  <template v-if="imageGeneration">
    <div
      v-if="page.groupShown(['damocles.imageGeneration.enabled', 'damocles.imageGeneration.model'])"
      class="sm-group-head"
    >
      {{ t('settingsModal.groups.imageGeneration') }}
    </div>
    <SettingsRow
      id="damocles.imageGeneration.enabled"
      :description="imageNeedsKey"
    >
      <SettingSwitch
        :model-value="imageGeneration.enabled"
        :label="t('settingsModal.rows.imageGeneration.label')"
        @update:model-value="setImageEnabled"
      />
    </SettingsRow>
    <SettingsRow
      id="damocles.imageGeneration.model"
      :description="imageModelUnknown ? t('settings.imageGeneration.unknownModel', { model: imageGeneration.model }) : undefined"
    >
      <SettingSelect
        :model-value="imageGeneration.model"
        :options="imageModelOptions"
        :placeholder="t('settings.imageGeneration.modelPlaceholder')"
        :label="t('settingsModal.rows.imageModel.label')"
        @update:model-value="setImageModel"
      />
    </SettingsRow>
  </template>
</template>

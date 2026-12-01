<script setup lang="ts">
import { useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { PI_THINKING_LEVELS, type FormModel } from './endpoint-form';

const levelMap = defineModel<FormModel['levelMap']>({ required: true });

const { t } = useI18n();
const hintId = useId();
</script>

<template>
  <div class="flex flex-col gap-2">
    <p class="text-12 font-semibold">
      {{ t('settingsModal.models.endpoint.thinkingMap') }}
    </p>
    <div class="grid grid-cols-[repeat(auto-fill,minmax(min(100%,13rem),1fr))] gap-x-4 gap-y-2">
      <label
        v-for="level in PI_THINKING_LEVELS"
        :key="level"
        class="grid min-w-0 grid-cols-[3.5rem_minmax(0,1fr)] items-center gap-2.5"
      >
        <span class="font-mono text-11.5 text-(--d-muted)">{{ level }}</span>
        <span class="sm-input sm-input-fill">
          <input
            v-model="levelMap[level]"
            type="text"
            spellcheck="false"
            autocomplete="off"
            :placeholder="level"
            :aria-describedby="hintId"
            :data-testid="`thinking-map-${level}`"
          >
        </span>
      </label>
    </div>
    <p
      :id="hintId"
      class="sm-hint"
    >
      {{ t('settingsModal.models.endpoint.thinkingMapHint') }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import { TriangleAlert } from 'lucide-vue-next';
import { visibleText } from '@shared/visible-text';
import type { PasswordlessRemoval } from '../../../preload/overlay-channels';

// What a setup's fourth step did with each old key line, under the done line and inside its polite status: removed in muted
// text, kept in warning text with its icon, never an alert, since the new key works and Remove Damocles server takes it later.
// A line that was already gone (absent) removed nothing, so only Show log tells it.
defineProps<{ removals: readonly PasswordlessRemoval[]; hostName: string }>();
const { t } = useI18n();

const reasonOf = (removal: Extract<PasswordlessRemoval, { readonly outcome: 'kept' }>): string => removal.reason ?? t(`remote.passwordless.keptReason.${removal.code}`);
</script>

<template>
  <template
    v-for="(removal, index) in removals"
    :key="index"
  >
    <i18n-t
      v-if="removal.outcome === 'removed'"
      tag="p"
      data-testid="passwordless-removed-shared"
      keypath="remote.passwordless.removedShared"
      scope="global"
      class="text-12 text-(--d-muted) wrap-anywhere"
    >
      <template #file>
        <span
          dir="ltr"
          class="font-mono text-11"
        >{{ visibleText(removal.file) }}</span>
      </template>
    </i18n-t>
    <p
      v-else-if="removal.outcome === 'kept'"
      :data-testid="removal.key === 'shared' ? 'passwordless-shared-kept' : 'passwordless-old-kept'"
      class="flex gap-1.5 text-12 text-(--d-warning-text)"
    >
      <TriangleAlert
        aria-hidden="true"
        class="mt-0.5 size-3.25 shrink-0"
      />
      <i18n-t
        tag="span"
        :keypath="removal.key === 'shared' ? 'remote.passwordless.sharedKept' : 'remote.passwordless.oldKept'"
        scope="global"
        class="min-w-0 wrap-anywhere"
      >
        <template #file>
          <span
            dir="ltr"
            class="font-mono text-11"
          >{{ visibleText(removal.file) }}</span>
        </template>
        <template #name>
          {{ hostName }}
        </template>
        <template #reason>
          {{ reasonOf(removal) }}
        </template>
      </i18n-t>
    </p>
  </template>
</template>

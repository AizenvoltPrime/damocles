<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Shield, ShieldOff } from 'lucide-vue-next';
import type { ArtifactAccessNote } from '@shared/types/artifacts';
import { visibleText } from '@shared/visible-text';

// The user's answer to an artifact page's access request, drawn from the note's data alone.
// arriving: the row arrived live, so it slides in once and never again when the virtual list remounts it.
const props = defineProps<{ note: ArtifactAccessNote; arriving?: boolean }>();
const { t } = useI18n();

const text = computed(() => {
  const { access, allowed } = props.note;
  const title = visibleText(props.note.title);
  if (access.kind === 'model') return allowed ? t('artifacts.access.allowedModel', { title }) : t('artifacts.access.deniedModel', { title });
  const tool = visibleText(access.name);
  if (access.server === undefined) return allowed ? t('artifacts.access.allowedTool', { tool, title }) : t('artifacts.access.deniedTool', { tool, title });
  const server = visibleText(access.server);
  return allowed ? t('artifacts.access.allowedMcpTool', { tool, server, title }) : t('artifacts.access.deniedMcpTool', { tool, server, title });
});
</script>

<template>
  <!-- The root is the transcript scope root, so the note's hook sits on the line inside it. -->
  <div
    data-testid="artifact-access-note"
    :data-allowed="note.allowed"
    data-theme-scope="transcript"
    :class="arriving && 'd-row-arrive'"
  >
    <p
      data-block="artifact-access"
      class="m-0 flex items-center gap-1.5 text-11 text-(--d-faint-text) after:h-px after:flex-[1_1_1rem] after:bg-(--d-border)"
    >
      <Shield
        v-if="note.allowed"
        aria-hidden="true"
        class="size-3 flex-none text-(--d-success-text)"
      />
      <ShieldOff
        v-else
        aria-hidden="true"
        class="size-3 flex-none"
      />
      <span class="min-w-0">{{ text }}</span>
    </p>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { Package } from 'lucide-vue-next';
import { bundleKindOfFile } from '@shared/types/bundles';
import { FILE_DRAG_MIME } from '@shared/file-drag';
import type { DamoclesBridge } from '@shared/damocles-bridge';
import { hasOpenOverlay } from '@/composables/useOverlayEscape';

// A bundle file dragged from the system over the chat; main imports a dropped one into this chat and checks its path again.
const props = defineProps<{ bridge: Pick<DamoclesBridge, 'pathsForFiles' | 'importBundle'> }>();
const { t } = useI18n();

// A file's name is unknown until the drop, so any system file shows the target; the shell's own file drags are mentions.
// An overlay open over the chat owns the drag.
const depth = ref(0);
const carriesFiles = (event: DragEvent): boolean => {
  const types = event.dataTransfer?.types ?? [];
  return types.includes('Files') && !types.includes(FILE_DRAG_MIME) && !hasOpenOverlay();
};

function onDragEnter(event: DragEvent): void {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  depth.value += 1;
}
function onDragOver(event: DragEvent): void {
  if (!carriesFiles(event)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}
function onDragLeave(event: DragEvent): void {
  if (carriesFiles(event)) depth.value = Math.max(0, depth.value - 1);
}
function onDrop(event: DragEvent): void {
  depth.value = 0;
  if (!carriesFiles(event)) return;
  event.preventDefault();
  const bundle = [...(event.dataTransfer?.files ?? [])].find((file) => bundleKindOfFile(file.name) !== undefined);
  const path = bundle && props.bridge.pathsForFiles([bundle])[0];
  if (path) props.bridge.importBundle(path);
}

onMounted(() => {
  document.addEventListener('dragenter', onDragEnter);
  document.addEventListener('dragover', onDragOver);
  document.addEventListener('dragleave', onDragLeave);
  document.addEventListener('drop', onDrop);
});
onBeforeUnmount(() => {
  document.removeEventListener('dragenter', onDragEnter);
  document.removeEventListener('dragover', onDragOver);
  document.removeEventListener('dragleave', onDragLeave);
  document.removeEventListener('drop', onDrop);
});
</script>

<template>
  <Transition name="t-fade">
    <div
      v-if="depth > 0"
      data-testid="artifact-bundle-drop"
      class="pointer-events-none fixed inset-0 z-5 flex p-3"
    >
      <div class="d-tone-info flex flex-1 flex-col items-center justify-center gap-2 rounded-2xl border-[1.5px] border-dashed border-(--tone) bg-(--tone)/10 px-6 text-center text-13 font-medium text-pretty backdrop-blur-xs">
        <Package
          aria-hidden="true"
          class="d-scale-in size-6"
        />{{ t('artifacts.drop.title') }}
      </div>
    </div>
  </Transition>
</template>

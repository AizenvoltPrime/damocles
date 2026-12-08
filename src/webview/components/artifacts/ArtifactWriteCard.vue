<script setup lang="ts">
import { modelInputOf } from '@/utils/hook-input';
import { computed, inject, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, ExternalLink } from 'lucide-vue-next';
import type { ArtifactToolMeta } from '@shared/types/artifacts';
import type { ToolCall } from '@shared/types/session';
import { visibleText } from '@shared/visible-text';
import { Button } from '@/components/ui/button';
import ToolCardFrame from '@/components/ToolCardFrame.vue';
import { IN_TRANSCRIPT } from '@/composables/transcript-scope';
import { usePlatformBridge } from '@/composables/usePlatformBridge';
import { toolHookStatus } from '@/composables/useToolCardStatus';
import { useArtifactThumbnail } from '@/utils/artifact-thumbnails';
import { formatBytes } from '@/utils/format-bytes';
import { buildFileDiff, fileChangeSource } from '@/utils/parseUnifiedDiff';
import { firstShowing } from './artifact-cards-shown';

// A Write or Edit of an artifact file: the write that created the page gets the rich card, every later one a one-line card.
const props = defineProps<{ toolCall: ToolCall; meta: ArtifactToolMeta }>();
const { t, locale } = useI18n();
const { postMessage } = usePlatformBridge();
const inTranscript = inject(IN_TRANSCRIPT, false);
const ids = useId();

const title = computed(() => visibleText(props.meta.title));
const facts = computed(() => t('artifacts.card.facts', { file: visibleText(props.meta.relPath), size: formatBytes(props.meta.bytes, locale.value) }));
// The update card's line counts, from the call's own input as the Write and Edit cards count them; a blocked write never landed.
const change = computed(() => {
  if (props.meta.created || props.toolCall.status === 'blocked') return undefined;
  const diff = buildFileDiff(fileChangeSource(props.toolCall, undefined));
  return diff.omitted ? undefined : diff.stats;
});
// The rich card rises once per page, not again each time the transcript's virtual list mounts it.
const rises = firstShowing(props.toolCall.id);

function open(): void {
  postMessage({ type: 'openArtifactTab', artifactId: props.meta.artifactId });
}

// Only the rich card shows a thumbnail.
const thumbnail = useArtifactThumbnail(
  () => (props.meta.created ? props.meta.artifactId : undefined),
  (artifactId) => postMessage({ type: 'requestArtifactThumbnail', artifactId }),
);
</script>

<template>
  <div
    v-if="meta.created"
    :data-theme-scope="inTranscript ? 'transcript' : undefined"
  >
    <article
      :aria-labelledby="`${ids}-kicker ${ids}-title`"
      data-testid="artifact-card"
      data-variant="rich"
      :data-artifact-id="meta.artifactId"
      data-tool-card
      :data-tool="toolCall.name"
      :data-tool-status="toolHookStatus(toolCall.status)"
      class="rounded-xl bg-linear-135 from-(--d-info-fill) via-[color-mix(in_srgb,var(--d-info-fill)_25%,var(--d-border2))] to-[color-mix(in_srgb,var(--d-info-fill)_60%,var(--d-accent-fill))] p-px shadow-[0_0.5rem_1.75rem_-0.75rem_color-mix(in_srgb,var(--d-info-fill)_50%,transparent),0_0_0_1px_color-mix(in_srgb,var(--d-info-fill)_10%,transparent)]"
      :class="rises && 'd-rise'"
    >
      <div class="@container/artifact-card rounded-11 bg-[linear-gradient(180deg,color-mix(in_srgb,var(--d-info-fill)_7%,var(--d-card)),var(--d-card)_4.5rem)]">
        <div class="grid grid-cols-[9.5rem_minmax(0,1fr)] items-center gap-3.5 p-3 @max-[26rem]/artifact-card:grid-cols-[6.5rem_minmax(0,1fr)] @max-[26rem]/artifact-card:items-start @max-[26rem]/artifact-card:gap-3">
          <div
            :role="thumbnail === undefined ? undefined : 'img'"
            :aria-label="thumbnail === undefined ? undefined : t('artifacts.card.thumbnail', { title })"
            :aria-hidden="thumbnail === undefined ? 'true' : undefined"
            data-testid="artifact-card-thumbnail"
            :data-loaded="thumbnail !== undefined || undefined"
            class="flex aspect-16/10 items-center justify-center overflow-hidden rounded-8 border border-(--d-border) bg-(--d-bg) shadow-[0_0.375rem_1rem_-0.5rem_color-mix(in_srgb,var(--d-bg)_80%,transparent)]"
          >
            <Transition
              name="t-fade"
              mode="out-in"
            >
              <img
                v-if="thumbnail"
                :src="thumbnail"
                alt=""
                class="size-full object-cover object-top"
              >
              <AppWindow
                v-else
                aria-hidden="true"
                class="size-5 text-(--d-faint)"
              />
            </Transition>
          </div>
          <div class="min-w-0">
            <div class="flex items-center gap-1.5">
              <span
                :id="`${ids}-kicker`"
                class="flex items-center gap-1.25 text-10 font-semibold tracking-[.06em] text-(--d-info-text) uppercase"
              >
                <AppWindow
                  aria-hidden="true"
                  class="size-3"
                />{{ meta.version === undefined ? t('artifacts.card.created') : t('artifacts.card.createdVersion', { n: meta.version }) }}
              </span>
              <Transition name="t-badge">
                <span
                  v-if="meta.imported"
                  data-testid="artifact-card-imported"
                  class="d-tone-info inline-flex flex-none items-center rounded-full bg-(--tone)/16 px-1.5 py-px text-10 font-medium"
                >{{ t('artifacts.card.imported') }}</span>
              </Transition>
            </div>
            <p
              :id="`${ids}-title`"
              data-testid="artifact-card-title"
              class="mt-0.5 truncate text-13.5 font-semibold text-(--d-text)"
              :title="title"
            >
              {{ title }}
            </p>
            <p
              data-testid="artifact-card-facts"
              class="mt-0.5 truncate text-11 text-(--d-muted)"
            >
              {{ facts }}
            </p>
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              <Button
                type="button"
                variant="ghost"
                data-testid="artifact-card-open"
                class="d-press d-tone-info h-7 gap-1.5 rounded-7 bg-(--tone)/15 px-2.5 text-12 font-semibold hover:bg-(--tone)/24 hover:text-(--d-info-text) focus-visible:ring-1 focus-visible:ring-(--d-info-fill) focus-visible:ring-offset-0 [&_svg]:size-3.5"
                :aria-label="t('artifacts.card.openAria', { title })"
                @click="open"
              >
                <ExternalLink aria-hidden="true" />{{ t('artifacts.card.open') }}
              </Button>
            </div>
          </div>
        </div>
      </div>
    </article>
  </div>
  <ToolCardFrame
    v-else
    :tool="toolCall.name"
    :icon="AppWindow"
    :name="t('artifacts.card.updated')"
    :status="toolCall.status"
    tile-class="bg-[color-mix(in_srgb,var(--d-info-fill)_15%,transparent)] text-(--d-info-text)"
    :duration-ms="toolCall.durationMs"
    :model-input="modelInputOf(toolCall)"
    data-testid="artifact-card"
    data-variant="compact"
    :data-artifact-id="meta.artifactId"
  >
    <template #arg>
      <span
        data-testid="artifact-card-title"
        class="min-w-0 flex-1 truncate text-12 text-(--d-text)"
        :title="title"
      >{{ title }}</span>
    </template>
    <template #meta>
      <span
        v-if="change"
        data-testid="artifact-card-change"
        class="flex-none font-mono text-10.5 text-(--d-muted)"
      ><span class="text-(--d-success-text)">+{{ change.added }}</span> <span class="text-(--d-danger-text)">−{{ change.removed }}</span></span>
      <Transition name="t-badge">
        <span
          v-if="meta.imported"
          data-testid="artifact-card-imported"
          class="d-tone-info inline-flex flex-none items-center rounded-full bg-(--tone)/16 px-1.5 py-px text-10 font-medium"
        >{{ t('artifacts.card.imported') }}</span>
      </Transition>
      <Transition name="t-badge">
        <span
          v-if="meta.version !== undefined"
          data-testid="artifact-card-version"
          class="flex-none rounded-5 border border-(--d-border) bg-(--d-hover) px-1.5 py-px font-mono text-10.5 text-(--d-muted)"
        >v{{ meta.version }}</span>
      </Transition>
    </template>
    <template #trailing>
      <Button
        type="button"
        variant="ghost"
        data-testid="artifact-card-open"
        class="d-press d-tone-info h-7 flex-none rounded-7 bg-(--tone)/15 px-2.5 text-12 font-semibold hover:bg-(--tone)/24 hover:text-(--d-info-text) focus-visible:ring-1 focus-visible:ring-(--d-info-fill) focus-visible:ring-offset-0"
        :aria-label="meta.version === undefined ? t('artifacts.card.openUpdatedAria', { title }) : t('artifacts.card.openVersionAria', { title, n: meta.version })"
        @click.stop="open"
      >
        {{ t('artifacts.card.open') }}
      </Button>
    </template>
  </ToolCardFrame>
</template>

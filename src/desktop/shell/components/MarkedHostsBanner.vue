<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { KeyRound } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import TrustedCheckingNote from '@/components/TrustedCheckingNote.vue';
import { useTrustedVisibility } from '@/composables/useTrustedVisibility';
import type { ShellHost } from '../../preload/shell-channels';

// The marked-hosts banner (D15) under the title bar, below this computer's folder banner when both show: the hosts that still
// trust a key Damocles no longer has, and the batch that replaces their keys. Trusted UI, so a theme never hides it.
const props = defineProps<{ hosts: readonly Pick<ShellHost, 'hostId' | 'name'>[] }>();
// notNow: the page hides it until Damocles starts again (D7)
// replace: main opens the batch on every marked host it holds
const emit = defineEmits<{ replace: []; notNow: [] }>();
const { t, locale } = useI18n();

// names shown before "and {n} more"
const SHOWN_NAMES = 3;
const count = computed(() => props.hosts.length);
// the list's parts in order: each name, and the commas and "and" between them
const names = computed(() => {
  const all = props.hosts.map((host) => host.name);
  const shown = all.length <= SHOWN_NAMES ? all : [...all.slice(0, SHOWN_NAMES), t('remote.marked.more', { count: all.length - SHOWN_NAMES })];
  return new Intl.ListFormat(locale.value, { type: 'conjunction' }).formatToParts(shown);
});

const bannerRef = ref<HTMLElement | null>(null);
const { isVisible, explain } = useTrustedVisibility(bannerRef, true);
</script>

<template>
  <div
    v-if="count > 0"
    ref="bannerRef"
    role="region"
    aria-labelledby="marked-hosts-title"
    data-trusted
    class="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-(--d-border2) bg-(--d-card) py-2 ps-4 pe-3 text-12 text-(--d-text)"
    data-testid="marked-hosts-banner"
  >
    <span
      class="d-tone-warning flex size-6.5 flex-none items-center justify-center self-start rounded-8 bg-(--tone)/15"
      aria-hidden="true"
    >
      <KeyRound class="size-4" />
    </span>
    <div class="relative min-w-0 flex-[1_1_16rem]">
      <p class="max-h-18 overflow-y-auto text-pretty wrap-break-word">
        <strong
          id="marked-hosts-title"
          class="font-semibold"
        >{{ t('remote.marked.title', count, { named: { count } }) }}</strong>
        {{ ' ' }}
        <i18n-t
          tag="span"
          keypath="remote.marked.body"
          scope="global"
          :plural="count"
          class="text-(--d-muted)"
          data-testid="marked-hosts-names"
        >
          <!-- a name breaks only when it is longer than a line, never at its hyphen -->
          <template #names>
            <span
              v-for="(part, index) in names"
              :key="index"
              :class="part.type === 'element' ? 'inline-block max-w-full wrap-anywhere' : ''"
            >{{ part.value }}</span>
          </template>
        </i18n-t>
      </p>
      <TrustedCheckingNote
        cover
        :shown="explain"
        :text="t('themes.checkingVisible')"
      />
    </div>
    <div
      class="flex flex-wrap gap-1.5"
      role="group"
      aria-labelledby="marked-hosts-title"
      :aria-disabled="!isVisible || undefined"
    >
      <Button
        type="button"
        size="sm"
        class="h-7 rounded-8 px-3 text-12 font-semibold"
        data-testid="marked-hosts-replace"
        @click="emit('replace')"
      >
        {{ t('remote.marked.replace', count, { named: { count } }) }}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        class="h-7 rounded-8 border-(--d-border2) bg-transparent px-3 text-12"
        data-testid="marked-hosts-not-now"
        @click="emit('notNow')"
      >
        {{ t('remote.marked.notNow') }}
      </Button>
    </div>
  </div>
</template>

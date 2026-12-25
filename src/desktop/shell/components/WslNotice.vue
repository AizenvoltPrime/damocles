<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { LoaderCircle, SquareTerminal, X } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { visibleText } from '@shared/visible-text';
import { reopenFailureText, type WslReopens } from './wsl-reopen';

// A local project in a WSL distro's file system offers, in the sidebar's notices card, to reopen it there; main remembers a
// dismissal per project and toasts a rejected reopen. The reopen and its failure live in `reopens`, which outlives the notice.
const props = defineProps<{
  reopens: WslReopens;
  projectKey: string;
  projectName: string;
  distro: string;
}>();
const emit = defineEmits<{ showLog: [hostId: string] }>();
const { t, locale } = useI18n();

const reopening = computed(() => props.reopens.reopening.has(props.projectKey));
const failure = computed(() => {
  const found = props.reopens.failures.get(props.projectKey);
  if (!found) return undefined;
  return {
    code: found.code,
    text: found.code === 'dismissFailed' ? t('wsl.notice.dismissFailed') : reopenFailureText(found, { name: props.projectName, distro: props.distro }, t, locale.value),
    // the distro's saved host, whose log says more about its failed connection
    logHostId: found.code === 'connectFailed' ? found.hostId : undefined,
  };
});

function reopen(): void {
  void props.reopens.reopen({ key: props.projectKey, name: props.projectName }, props.distro, { picked: false, from: 'notice' });
}

function dismiss(): void {
  void props.reopens.dismiss(props.projectKey);
}
</script>

<template>
  <div
    role="group"
    data-testid="wsl-notice"
    :aria-label="t('wsl.notice.label', { name: projectName })"
    class="flex items-start gap-2 text-12"
  >
    <SquareTerminal
      aria-hidden="true"
      class="mt-0.5 size-3.5 shrink-0"
    />
    <div class="flex min-w-0 flex-1 flex-col items-start gap-1.5">
      <p
        class="leading-snug"
        data-notice-text
      >
        {{ t('wsl.notice.text', { distro: visibleText(distro) }) }}
      </p>
      <!-- mounted empty, so the failure that fills it is spoken -->
      <p
        role="alert"
        data-testid="wsl-notice-failure"
        :data-code="failure?.code"
        class="leading-snug text-(--d-danger-text)"
        :class="failure ? '' : 'sr-only'"
      >
        {{ failure?.text }}
      </p>
      <Button
        v-if="failure?.logHostId !== undefined"
        type="button"
        size="sm"
        variant="link"
        data-testid="wsl-notice-show-log"
        class="h-auto px-0 text-12 font-semibold text-current"
        @click="emit('showLog', failure.logHostId)"
      >
        {{ t('remote.banner.showLog') }}
      </Button>
      <!-- aria-disabled, not disabled, while busy, since a disabled button drops the keyboard focus; reopens ignores the press -->
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="wsl-notice-reopen"
        class="h-auto min-h-6 max-w-full gap-1.5 rounded-6 border-(--d-info-fill)/40 bg-transparent px-2 py-0.5 text-start text-11 font-semibold wrap-anywhere whitespace-normal text-(--d-info-text) hover:bg-(--d-info-fill)/15 hover:text-(--d-info-text) aria-disabled:cursor-default aria-disabled:opacity-(--d-opacity-disabled) aria-disabled:hover:bg-transparent [&_svg]:size-3"
        :aria-busy="reopening || undefined"
        :aria-disabled="reopening || undefined"
        @click="reopen"
      >
        <LoaderCircle
          v-if="reopening"
          aria-hidden="true"
          class="d-spinning"
        />
        <Transition
          name="t-swap"
          mode="out-in"
        >
          <span :key="reopening ? 'busy' : 'idle'">{{ reopening ? t('wsl.notice.reopening', { distro: visibleText(distro) }) : t('wsl.notice.reopen') }}</span>
        </Transition>
      </Button>
    </div>
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      data-testid="wsl-notice-dismiss"
      class="-me-0.5 -mt-0.5 size-5 shrink-0 rounded-md text-(--d-info-text) hover:bg-(--d-info-fill)/15 [&_svg]:size-3"
      :aria-label="t('wsl.notice.dismiss', { name: projectName })"
      :title="t('wsl.notice.dismiss', { name: projectName })"
      @click="dismiss"
    >
      <X aria-hidden="true" />
    </Button>
  </div>
</template>

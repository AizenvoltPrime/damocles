<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ShellWindowState } from '../../preload/shell-channels';
import type { WindowControlsApi } from './title-bar-api';

// backdrop: the alpha of the trusted --d-pane-titlebar behind the glyphs, 1 but over a title bar wallpaper (ShellWallpaper.trustedBackdrop)
const props = defineProps<{ api: WindowControlsApi; windowState: ShellWindowState; backdrop: number }>();
const { t } = useI18n();

const maximizeLabel = computed(() => (props.windowState === 'maximized' ? t('titleBar.restore') : t('titleBar.maximize')));
</script>

<!-- Out of the Tab order, as native window controls are; Alt+F4 and Win+arrows stay the keyboard path. Hover paints an opaque
     checked fill, and a press paints its color over opaque --d-pane-titlebar or, on close, the opaque derived --d-danger-press,
     so neither depends on the backdrop's alpha. -->
<template>
  <div
    data-testid="window-controls"
    data-trusted
    class="flex h-full shrink-0 items-stretch bg-[rgb(from_var(--d-pane-titlebar)_r_g_b/var(--backdrop-alpha))]"
    :style="{ '--backdrop-alpha': backdrop }"
  >
    <button
      type="button"
      tabindex="-1"
      data-testid="window-minimize"
      class="title-bar-control flex w-11.5 items-center justify-center text-(--d-muted) transition-colors duration-100 hover:bg-(--d-hover) hover:text-(--d-text) active:[background:linear-gradient(var(--d-border2),var(--d-border2))_var(--d-pane-titlebar)]"
      :aria-label="t('titleBar.minimize')"
      :title="t('titleBar.minimize')"
      @click="api.windowControl('minimize')"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 10 10"
        class="size-2.5 fill-none stroke-current"
        shape-rendering="crispEdges"
      >
        <path d="M0 5.5h10" />
      </svg>
    </button>
    <button
      type="button"
      tabindex="-1"
      data-testid="window-maximize"
      class="title-bar-control flex w-11.5 items-center justify-center text-(--d-muted) transition-colors duration-100 hover:bg-(--d-hover) hover:text-(--d-text) active:[background:linear-gradient(var(--d-border2),var(--d-border2))_var(--d-pane-titlebar)]"
      :aria-label="maximizeLabel"
      :title="maximizeLabel"
      @click="api.windowControl('toggleMaximize')"
    >
      <svg
        v-if="windowState === 'maximized'"
        aria-hidden="true"
        viewBox="0 0 10 10"
        class="size-2.5 fill-none stroke-current"
        shape-rendering="crispEdges"
      >
        <path d="M2.5 2.5V.5h7v7h-2" />
        <rect
          x=".5"
          y="2.5"
          width="7"
          height="7"
        />
      </svg>
      <svg
        v-else
        aria-hidden="true"
        viewBox="0 0 10 10"
        class="size-2.5 fill-none stroke-current"
        shape-rendering="crispEdges"
      >
        <rect
          x=".5"
          y=".5"
          width="9"
          height="9"
        />
      </svg>
    </button>
    <button
      type="button"
      tabindex="-1"
      data-testid="window-close"
      class="title-bar-control flex w-11.5 items-center justify-center text-(--d-muted) transition-colors duration-100 hover:bg-(--d-danger-fill) hover:text-(--d-on-danger) active:bg-(--d-danger-press)"
      :aria-label="t('titleBar.close')"
      :title="t('titleBar.close')"
      @click="api.windowControl('close')"
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 10 10"
        class="size-2.5 fill-none stroke-current"
      >
        <path d="M.5.5l9 9M9.5.5l-9 9" />
      </svg>
    </button>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, onUnmounted, computed } from "vue";
import { useI18n } from 'vue-i18n';
import { LoaderCircle } from 'lucide-vue-next';
import { usePhraseCycler } from "../composables/usePhraseCycler";
import { sessionStateTreatment } from "@/lib/session-state-indicator";

const { t } = useI18n();

const props = defineProps<{
  isProcessing: boolean;
  // The store getter owns the comparison against the published session state, so the bar never repeats it.
  awaitingUserAction: boolean;
  currentToolName?: string | undefined;
  /** When the processing turn began, by this page's clock; a reloaded or joining view gets it from core. */
  turnStartedAt?: number | undefined;
  statusOverride?: string | undefined;
  activeHooks?: Map<string, { hookName: string; hookEvent: string }> | undefined;
  /** What the main chat's stopped run still waits for, as core published it. */
  windDown?: string | undefined;
}>();

// A pending prompt outranks the turn lifecycle, and a Stop's wind-down outlasts it, so the bar stays up once processing has stopped.
const isVisible = computed(() => props.isProcessing || props.awaitingUserAction || props.windDown !== undefined);

// The bar can be up before the first sessionStateChanged lands, so anything not parked draws as working.
const treatment = computed(() => sessionStateTreatment(props.awaitingUserAction ? 'requires_action' : 'running'));

// The data-run-status theme hook, in the template's branch order.
const runStatus = computed(() => (props.awaitingUserAction ? 'waiting' : props.windDown ? 'stopping' : 'working'));

const startTime = ref<number | null>(null);
const elapsedSeconds = ref(0);
let timerInterval: ReturnType<typeof setInterval> | null = null;

const { currentPhrase } = usePhraseCycler(() => props.isProcessing);

const label = computed(() => props.statusOverride ?? (props.currentToolName ? t('status.running', { tool: props.currentToolName }) : currentPhrase.value));

const hookLabel = computed(() => {
  if (!props.activeHooks?.size) return null;
  if (props.activeHooks.size === 1) {
    const [hook] = props.activeHooks.values();
    return hook?.hookEvent ?? null;
  }
  return t('status.hooksCount', { count: props.activeHooks.size });
});

const formattedTime = computed(() => {
  const s = elapsedSeconds.value;
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  return `${m}:${sec.toString().padStart(2, "0")}`;
});

// Core measures the turn on its own clock, which can step back.
function tick(): void {
  elapsedSeconds.value = startTime.value === null ? 0 : Math.max(0, Math.floor((Date.now() - startTime.value) / 1000));
}

// Tracks the bar, not the turn, so the clock keeps counting while a prompt holds the run past the turn; it starts at the turn's start when one is known.
watch(
  isVisible,
  (visible) => {
    if (visible) {
      startTime.value = props.turnStartedAt ?? Date.now();
      tick();
      timerInterval = setInterval(tick, 1000);
    } else {
      if (timerInterval) {
        clearInterval(timerInterval);
        timerInterval = null;
      }
      startTime.value = null;
    }
  },
  { immediate: true }
);

// A turn start that arrives while the bar is up moves the clock; a cleared one leaves it counting through a prompt.
watch(
  () => props.turnStartedAt,
  (at) => {
    if (at === undefined || !isVisible.value) return;
    startTime.value = at;
    tick();
  },
);

onUnmounted(() => {
  if (timerInterval) clearInterval(timerInterval);
});
</script>

<template>
  <!-- Always mounted so a text change is announced, and only the parked label and the wind-down go in it because the phrases would talk over everything. -->
  <span
    class="sr-only"
    role="status"
    aria-live="polite"
  >
    {{ awaitingUserAction ? t('status.requiresAction') : windDown ?? '' }}
  </span>

  <Transition name="t-up">
    <!-- Unscoped and sized by its own class (.run-status-box), so a theme growing the content inside the scope root never
         moves the dock's trusted cards. -->
    <div
      v-if="isVisible"
      class="run-status-box overflow-clip"
      data-testid="run-status-box"
    >
      <!-- A composerStatus scope root: its data-run-status and data-part hooks are CSS_HOOKS' (docs/themes.md "Hooks"). -->
      <div
        class="h-full"
        data-theme-scope="composerStatus"
      >
        <div
          class="flex h-full items-center gap-2.5 px-1"
          :data-run-status="runStatus"
          data-testid="status-row"
        >
          <template v-if="awaitingUserAction">
            <span
              class="size-2 flex-none rounded-full"
              :class="treatment.iconClass"
              aria-hidden="true"
              data-part="indicator"
            />
            <!-- Hidden from a reader because the live region above already carries this exact string. -->
            <span
              class="min-w-0 flex-1 truncate"
              :class="treatment.labelClass"
              aria-hidden="true"
              data-part="activity"
              data-testid="status-label"
            >{{ t('status.requiresAction') }}</span>
          </template>
          <template v-else-if="windDown">
            <LoaderCircle
              class="size-3.75 flex-none"
              :class="treatment.iconClass"
              aria-hidden="true"
              data-part="indicator"
            />
            <!-- Hidden from a reader because the live region above already carries this exact string. -->
            <span
              class="min-w-0 flex-1 truncate text-xs text-(--d-accent) italic"
              :title="windDown"
              aria-hidden="true"
              data-part="activity"
              data-testid="status-wind-down"
            >{{ windDown }}</span>
            <span
              v-if="isProcessing"
              class="flex-none text-11 text-(--d-run-hint)"
              data-part="interrupt"
            >{{ t('status.escToInterrupt') }}</span>
          </template>
          <template v-else>
            <LoaderCircle
              class="size-3.75 flex-none"
              :class="treatment.iconClass"
              aria-hidden="true"
              data-part="indicator"
            />
            <span
              class="flex min-w-0 flex-1 items-baseline gap-1"
              data-part="activity"
            >
              <span
                class="d-glint min-w-0 truncate"
                :class="treatment.labelClass"
                data-testid="status-label"
              >{{ label }}<span
                class="d-glint-window text-(--d-text)"
                aria-hidden="true"
              ><span>{{ label }}</span></span></span>
              <span
                v-if="hookLabel"
                class="flex-none text-11 text-(--d-run-hint)"
              >· {{ t('status.hook', { event: hookLabel }) }}</span>
            </span>
            <span
              class="flex-none text-11 text-(--d-run-hint)"
              data-part="interrupt"
            >{{ t('status.escToInterrupt') }}</span>
          </template>
          <span
            class="flex-none font-mono text-11.5 text-(--d-run-time) tabular-nums"
            data-part="elapsed"
            data-testid="status-elapsed"
          >{{ formattedTime }}</span>
        </div>
      </div>
    </div>
  </Transition>
</template>

<style scoped>
@layer app {
  /* The row's tallest content, a line of its text or the spinner (size-3.75). The clip margin equals the scope roots' in
     style.css. */
  .run-status-box {
    height: max(calc(var(--spacing) * 3.75), 1lh);
    overflow-clip-margin: 4px;
  }
}
</style>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronLeft, ChevronRight, LoaderCircle } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { BANNER_TONE } from '@/components/banner-tone';
import type { DamoclesShellApi, ShellHost } from '../../preload/shell-channels';
import { useConnectionNotice } from '../connection-notice';
import ConnectionBanner from './ConnectionBanner.vue';
import WslNotice from './WslNotice.vue';
import { shownAfter, sidebarNotices, stepped, type RailNotices, type RailRefusal, type WslReopenNotice } from './sidebar-notices';
import type { WslReopens } from './wsl-reopen';

// The work column's notices, one card at a time with Previous and Next. host is the selected project's saved host while the
// sidebar is shown; while it is hidden the chat's own banner names it instead (docs/desktop-app.md "Sidebar notices").
const props = defineProps<{
  api: DamoclesShellApi;
  host: ShellHost | undefined;
  rail: RailNotices;
  wsl: WslReopenNotice | undefined;
  wslReopens: WslReopens;
}>();
// yieldFocus: the notice or stepper holding focus went, and the card has no control left to take it
const emit = defineEmits<{ yieldFocus: [] }>();
const { t } = useI18n();

const connection = useConnectionNotice(() => props.host, t);
const notices = computed(() => sidebarNotices({ hostTone: connection.tone.value, rail: props.rail, wsl: props.wsl }));
const index = ref(0);
const current = computed(() => notices.value[Math.min(index.value, notices.value.length - 1)]);
const position = computed(() => t('sidebar.notices.position', { index: index.value + 1, count: notices.value.length }));

const card = ref<HTMLElement | null>(null);
const body = ref<HTMLElement | null>(null);
const stepper = ref<HTMLElement | null>(null);

watch(() => notices.value.map(({ key, tone }) => ({ key, tone })), (_after, before) => {
  const focused = card.value?.contains(document.activeElement) === true;
  index.value = shownAfter(before, before[index.value]?.key, index.value, notices.value, focused);
});

const CONTROL = 'button:not([disabled]), a[href]';
// Pre flush, while the notice or stepper holding focus is still there: focus moves to the next notice's first control, else
// the stepper, else out of the card, never to the page.
watch([() => current.value?.key, () => notices.value.length > 1], async ([key, stepping], [keyBefore]) => {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !card.value?.contains(active)) return;
  if (stepper.value?.contains(active) ? stepping : key === keyBefore) return;
  await nextTick();
  const next = key === undefined ? undefined : body.value?.querySelector<HTMLElement>(CONTROL) ?? stepper.value?.querySelector<HTMLElement>(CONTROL);
  if (next) next.focus();
  else emit('yieldFocus');
});

// One alert region, mounted empty, speaks each refusal once as it arrives, so stepping back onto one never repeats it.
const alert = ref('');
watch(() => props.rail.refusal, async (refusal) => {
  alert.value = '';
  if (!refusal) return;
  await nextTick();
  alert.value = refusal.text;
}, { immediate: true });

const announcement = ref('');

// Focus stays on the button pressed, so the notice it brought is spoken.
async function step(delta: -1 | 1): Promise<void> {
  index.value = stepped(index.value, delta, notices.value.length);
  announcement.value = '';
  await nextTick();
  const text = body.value?.querySelector('[data-notice-text]')?.textContent?.trim() ?? '';
  announcement.value = text ? t('sidebar.notices.announce', { position: position.value, text }) : position.value;
}

function runAction(action: NonNullable<RailRefusal['action']>): void {
  action.run().catch((error: unknown) => console.error('[sidebar] the notice\'s action failed', error));
}

function checkForUpdates(): void {
  props.api.runUpdateAction('check').catch((error: unknown) => console.error('[update] checking for updates failed', error));
}

// 1.25rem targets gap-1 apart, so their centers are 1.5rem apart (WCAG 2.5.8); the hover fill is the card's tone.
const STEP_BUTTON = 'size-5 shrink-0 rounded-md text-current hover:bg-(--tone)/15 hover:text-current [&_svg]:size-3';
</script>

<template>
  <div
    data-testid="sidebar-notices"
    class="flex shrink-0 flex-col"
  >
    <Transition
      name="t-banner"
      appear
    >
      <div
        v-if="current"
        ref="card"
        data-testid="notice-card"
        :data-notice="current.kind"
        :data-tone="current.tone"
        class="mx-2 mb-2 flex flex-wrap items-start gap-x-2 gap-y-1 rounded-lg border px-2.5 py-2 text-11/snug"
        :class="[BANNER_TONE[current.tone], `d-tone-${current.tone}`]"
      >
        <div
          ref="body"
          class="min-w-0 flex-1 basis-40"
        >
          <ConnectionBanner
            v-if="current.kind === 'host'"
            :host="host"
            :notice="connection"
            card
            @reconnect="api.reconnectHost($event)"
            @sign-in="api.signInHost($event)"
            @show-log="api.showHostLog($event)"
            @edit-host="api.renameHostOnCard($event)"
            @switch-when-idle="api.switchHostWhenIdle($event)"
            @switch-now="api.switchHostNow($event)"
            @check-for-updates="checkForUpdates"
          />
          <p
            v-else-if="current.kind === 'refusal'"
            data-testid="projects-refusal"
            :data-code="current.refusal.code"
            class="text-12"
          >
            <span data-notice-text>{{ current.refusal.text }}</span>
            <Button
              v-if="current.refusal.action"
              type="button"
              variant="link"
              data-testid="projects-refusal-action"
              class="ms-1 h-auto p-0 text-12 font-semibold text-current underline-offset-2"
              @click="runAction(current.refusal.action)"
            >
              {{ current.refusal.action.label }}
            </Button>
          </p>
          <p
            v-else-if="current.kind === 'reopening'"
            data-testid="projects-reopening"
            class="flex items-start gap-1.5 text-12"
          >
            <LoaderCircle
              aria-hidden="true"
              class="mt-0.5 size-3 shrink-0 d-spinning"
            />
            <span data-notice-text>{{ t('projects.wsl.reopening', { name: current.name, distro: current.distro }) }}</span>
          </p>
          <WslNotice
            v-else-if="current.kind === 'wsl'"
            :key="current.wsl.projectKey"
            :reopens="wslReopens"
            :project-key="current.wsl.projectKey"
            :project-name="current.wsl.projectName"
            :distro="current.wsl.distro"
            @show-log="api.showHostLog($event)"
          />
          <p
            v-else
            data-testid="notice-look-saved"
            data-notice-text
            class="text-12"
          >
            {{ current.text }}
          </p>
        </div>
        <div
          v-if="notices.length > 1"
          ref="stepper"
          data-testid="notice-stepper"
          class="ms-auto flex shrink-0 items-center gap-1 whitespace-nowrap"
        >
          <span
            data-testid="notice-position"
            class="text-10 tabular-nums"
          >{{ position }}</span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="notice-previous"
            :class="STEP_BUTTON"
            :aria-label="t('sidebar.notices.previous')"
            :title="t('sidebar.notices.previous')"
            @click="step(-1)"
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="notice-next"
            :class="STEP_BUTTON"
            :aria-label="t('sidebar.notices.next')"
            :title="t('sidebar.notices.next')"
            @click="step(1)"
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
      </div>
    </Transition>
    <p
      class="sr-only"
      aria-live="polite"
      data-testid="notice-announcement"
    >
      {{ announcement }}
    </p>
    <p
      class="sr-only"
      role="alert"
      data-testid="notice-alert"
    >
      {{ alert }}
    </p>
    <p
      class="sr-only"
      aria-live="polite"
      data-testid="connection-banner-announcement"
    >
      {{ connection.announcement.value }}
    </p>
  </div>
</template>

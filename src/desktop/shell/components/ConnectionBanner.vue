<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Button } from '@/components/ui/button';
import type { ShellHost } from '../../preload/shell-channels';
import HostStatusDot from './HostStatusDot.vue';
import { hostStateLabel } from '../host-label';
import HostUpdateBanner from '@/components/HostUpdateBanner.vue';
import { BANNER_TONE, hostUpdateTone } from '@/components/banner-tone';
import { useUpdateClock } from '@/components/host-update-clock';
import { useConnectionNotice, type ConnectionNotice } from '../connection-notice';

// The attempt main started at launch never opens a dialog itself; Sign in opens it on the waiting prompt.
// edge: the strip alone, continuing a chat page's banner (webview ConnectionBanner.vue) across the gutter; keep the one-line min-h-8 equal (both take their colors from BANNER_TONE).
// card: the body of the sidebar's notices card, which paints the tone and speaks the notice from the one it passes (notice).
const props = defineProps<{ host: ShellHost | undefined; edge?: boolean; card?: boolean; notice?: ConnectionNotice }>();
const emit = defineEmits<{ reconnect: [hostId: string]; signIn: [hostId: string]; showLog: [hostId: string]; editHost: [hostId: string]; switchWhenIdle: [hostId: string]; switchNow: [hostId: string]; checkForUpdates: [] }>();
const { t } = useI18n();
const clock = useUpdateClock();

// the card passes one notice for its whole life
const notice = props.notice ?? useConnectionNotice(() => props.host, t);
const { kind, seconds, removed, announcement } = notice;
const tone = computed(() => BANNER_TONE[notice.tone.value ?? 'warning']);
const STRIP = 'flex min-h-8 shrink-0 items-center gap-2 border-b transition-colors duration-200 ease-out';
</script>

<template>
  <div class="contents">
    <!-- A host waiting on a version switch is not offline: its banner takes the connection banner's place, its edge in the same tone. -->
    <div
      v-if="host?.update && edge"
      aria-hidden="true"
      data-testid="connection-banner-edge"
      data-state="update"
      :class="[STRIP, BANNER_TONE[hostUpdateTone(host.update)]]"
    />
    <HostUpdateBanner
      v-else-if="host?.update"
      :host-name="host.name"
      :update="host.update"
      :can-check-for-updates="host.canCheckForUpdates"
      :card="card"
      @switch-when-idle="emit('switchWhenIdle', host.hostId)"
      @switch-now="emit('switchNow', host.hostId)"
      @check-for-updates="emit('checkForUpdates')"
    />
    <Transition
      v-else
      name="t-banner"
    >
      <div
        v-if="host && kind && edge"
        aria-hidden="true"
        data-testid="connection-banner-edge"
        :data-state="kind"
        :class="[STRIP, tone]"
      />
      <div
        v-else-if="host && kind"
        data-testid="connection-banner"
        :data-state="kind"
        :data-host-id="host.hostId"
        class="connection-banner @container/banner text-12"
        :class="card ? 'flex items-center gap-2' : [STRIP, tone, 'px-3.5 py-1']"
      >
        <HostStatusDot
          :connection="host.connection"
          :reconnect="host.reconnect"
          :slow="host.latency?.slow"
          :label="hostStateLabel(host, t, clock)"
        />
        <!-- The actions wrap below the whole sentence before either is cut; under 24rem it always stacks, so a ticking countdown never flips the layout. -->
        <div
          class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5"
          data-testid="connection-banner-body"
        >
          <span
            class="min-w-0 grow @max-[24rem]/banner:basis-full"
            data-testid="connection-banner-text"
            data-notice-text
          >
            <i18n-t
              v-if="kind === 'reconnecting' && seconds !== undefined && seconds > 0"
              keypath="remote.banner.reconnectingIn"
              scope="global"
            >
              <template #name>{{ host.name }}</template>
              <template #seconds><span
                class="tabular-nums"
                data-testid="connection-banner-countdown"
              >{{ seconds }}</span></template>
            </i18n-t>
            <template v-else-if="kind === 'reconnecting'">{{ t('remote.banner.reconnecting', { name: host.name }) }}</template>
            <template v-else-if="removed">{{ removed }}</template>
            <template v-else-if="kind === 'failed'">{{ t('remote.banner.failed', { name: host.name }) }}</template>
            <template v-else-if="kind === 'reconnected'">{{ t('remote.banner.reconnected', { name: host.name }) }}</template>
            <template v-else-if="kind === 'signIn'">{{ t('remote.banner.signIn', { name: host.name }) }}</template>
            <template v-else>{{ t('remote.banner.offline', { name: host.name }) }}</template>
          </span>
          <div
            v-if="kind !== 'reconnected'"
            class="flex flex-wrap items-center gap-x-2"
            data-testid="connection-banner-actions"
          >
            <template v-if="kind === 'failed' && !removed">
              <Button
                v-for="action in (['reconnect', 'showLog', 'editHost'] as const)"
                :key="action"
                type="button"
                variant="link"
                size="sm"
                class="h-auto shrink-0 px-0 text-12 font-semibold text-current"
                :data-testid="`connection-banner-${action}`"
                @click="action === 'reconnect' ? emit('reconnect', host.hostId) : action === 'showLog' ? emit('showLog', host.hostId) : emit('editHost', host.hostId)"
              >
                {{ t(`remote.banner.${action === 'reconnect' ? 'retry' : action}`) }}
              </Button>
            </template>
            <Button
              v-else
              type="button"
              variant="link"
              size="sm"
              class="h-auto shrink-0 px-0 text-12 font-semibold text-current"
              data-testid="connection-banner-action"
              @click="kind === 'signIn' ? emit('signIn', host.hostId) : emit('reconnect', host.hostId)"
            >
              {{ kind === 'signIn' ? t('remote.banner.signInAction', { name: host.name }) : kind === 'reconnecting' ? t('remote.banner.reconnectNow') : removed ? t('remote.removed.connect') : t('remote.banner.reconnect') }}
            </Button>
          </div>
        </div>
      </div>
    </Transition>
    <!-- HostUpdateBanner's own status speaks an update here -->
    <p
      v-if="!edge && !card"
      class="sr-only"
      aria-live="polite"
      data-testid="connection-banner-announcement"
    >
      {{ host?.update ? '' : announcement }}
    </p>
  </div>
</template>

import { computed, type ComputedRef } from 'vue';
import { useHostConnection, type HostBannerKind } from '@/composables/useHostConnection';
import { hostUpdateState, hostUpdateTone } from '@/components/banner-tone';
import { hostAttention, type ShellHost } from '../preload/shell-channels';
import { removedText } from './host-label';

type Translate = (key: string, values?: Record<string, unknown>) => string;

export type NoticeTone = 'warning' | 'danger' | 'success' | 'info';

/** A saved host's connection or pending server switch, as the shell's banner and the sidebar's notices card say it. */
export interface ConnectionNotice {
  readonly kind: ComputedRef<HostBannerKind | undefined>;
  // the countdown to the next attempt while waiting; 0 while it is due
  readonly seconds: ComputedRef<number | undefined>;
  // Remove Damocles server ran on the host, which is not connected: only its Connect installs the server again
  readonly removed: ComputedRef<string | undefined>;
  // what changed, the connection or the update's phase, for a polite live region; never a countdown, so each state is heard once
  readonly announcement: ComputedRef<string>;
  // the update's tone while a switch is pending, else the connection's; undefined while neither shows
  readonly tone: ComputedRef<NoticeTone | undefined>;
}

export function useConnectionNotice(source: () => ShellHost | undefined, t: Translate): ConnectionNotice {
  const view = useHostConnection(() => {
    const host = source();
    return host ? { hostId: host.hostId, connected: host.connection === 'connected', reconnect: host.reconnect, attention: hostAttention(host) } : undefined;
  });
  const { kind, seconds } = view;
  const removed = computed(() => {
    const host = source();
    return host && (kind.value === 'offline' || kind.value === 'failed') ? removedText(host, t) : undefined;
  });
  const announcement = computed(() => {
    const host = source();
    const name = host?.name ?? '';
    if (host?.update) {
      const state = hostUpdateState(host.update);
      return t(`remote.banner.announce.update.${state === 'offer' || state === 'waiting' ? 'pending' : state}`, { name, to: host.update.targetVersion });
    }
    if (removed.value !== undefined) return removed.value;
    switch (kind.value) {
      case 'reconnecting': return t('remote.banner.announce.reconnecting', { name });
      case 'failed': return t('remote.banner.announce.failed', { name });
      case 'reconnected': return t('remote.banner.reconnected', { name });
      case 'signIn': return t('remote.banner.signIn', { name });
      case 'offline': return t('remote.banner.offline', { name });
      default: return '';
    }
  });
  const tone = computed((): NoticeTone | undefined => {
    const host = source();
    if (!host) return undefined;
    if (host.update) return hostUpdateTone(host.update);
    if (kind.value === undefined) return undefined;
    return kind.value === 'failed' ? 'danger' : kind.value === 'reconnected' ? 'success' : 'warning';
  });
  return { kind, seconds, removed, announcement, tone };
}

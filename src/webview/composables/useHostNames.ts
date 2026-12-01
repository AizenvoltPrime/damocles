import { readonly, shallowRef, type Ref } from 'vue';
import type { BridgeHostName } from '@shared/damocles-bridge';
import { isHostColor, type HostColor } from '@shared/host-colors';
import type { HostRemoved } from '@shared/host-connection';
import type { AppOutdated } from '@shared/host-update';

export interface HostName {
  readonly name: string;
  readonly color?: HostColor;
  readonly removed?: HostRemoved;
  readonly appOutdated?: AppOutdated;
  readonly canCheckForUpdates?: true;
}

const names = shallowRef<ReadonlyMap<string, HostName> | undefined>(undefined);
let watching = false;

function shown(map: Readonly<Record<string, BridgeHostName>>): ReadonlyMap<string, HostName> {
  return new Map(Object.entries(map).map(([hostId, entry]) => [hostId, {
    name: entry.name,
    ...(isHostColor(entry.color) ? { color: entry.color } : {}),
    ...(entry.removed ? { removed: entry.removed } : {}),
    ...(entry.appOutdated ? { appOutdated: entry.appOutdated } : {}),
    ...(entry.canCheckForUpdates === true ? { canCheckForUpdates: true as const } : {}),
  }]));
}

/**
 * Every saved host's name, color and away facts by host id, as this computer's host store and main have them (desktop main,
 * on every chat page); undefined in VS Code. Main resends the map after a rename, recolor, forget, removal or update finding.
 */
export function useHostNames(): Readonly<Ref<ReadonlyMap<string, HostName> | undefined>> {
  const bridge = typeof window === 'undefined' ? undefined : window.damoclesBridge;
  if (!watching && bridge) {
    watching = true;
    // subscribed first: a read made before main answers the page's init learns the names once it does
    bridge.onHostNames((next) => {
      names.value = shown(next);
    });
    const initial = bridge.getHostNames();
    if (initial) names.value = shown(initial);
  }
  return readonly(names) as Readonly<Ref<ReadonlyMap<string, HostName> | undefined>>;
}

import { readonly, shallowRef, type Ref } from 'vue';
import type { BridgeHost, DamoclesBridge } from '@shared/damocles-bridge';
import type { HostActionResult } from '@shared/connect-failure';
import { isHostColor, type HostColor } from '@shared/host-colors';
import { modelVendor } from '@shared/model-vendor';
import type { ModelInfo } from '@shared/types/settings';

export interface ChatHost {
  readonly name: string;
  // its safety color
  readonly color?: HostColor;
  // this computer's name, for the user's own sign-in
  readonly computer: string;
  // the host is offline or waits for the user to sign in
  readonly attention?: 'offline' | 'signIn';
  // Remove Damocles server ran on the host, by another device (its name) or as an automatic connect found it
  readonly removed?: { readonly by?: string };
  // a pending server switch on the host, or this app being too old for it
  readonly update?: BridgeHost['update'];
  // the app's updater runs, so the update banner offers Check for updates
  readonly canCheckForUpdates?: true;
  // main may ask to allow YOLO on the host (a saved host)
  readonly canAllowYolo?: true;
  // the desktop window's sidebar card names the host's connection and update, so the page's banners stay hidden
  readonly noticesInSidebar?: true;
  // the built-in providers whose key this computer gives the host only once its Damocles takes this computer's route of them
  readonly keysWithheld?: readonly string[];
}

const providerIds = (value: unknown): readonly string[] | undefined =>
  (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === 'string') ? [...value] : undefined);

/**
 * The models with each this computer's credential would run for a provider main withholds from the chat's host
 * (`keysWithheld`) marked as needing that host's update, since the host would refuse their send for a credential it lacks.
 */
export function withHostUpdates(models: readonly ModelInfo[], host: ChatHost | undefined): ModelInfo[] {
  const withheld = host?.keysWithheld;
  if (withheld === undefined) return [...models];
  return models.map((model) => {
    const onHost = model.credentialSource === 'host' || model.origin?.kind === 'host';
    if (model.unavailable !== undefined || onHost || !withheld.includes(model.origin?.provider ?? modelVendor(model))) return model;
    return { ...model, unavailable: { reason: 'needs-update' }, unavailableDetail: { host: host!.name } };
  });
}

const host = shallowRef<ChatHost | undefined>(undefined);
let watching = false;

/** A remote chat's host as this computer's host store names it (desktop main's panel init); undefined for a local chat or VS Code. */
export function useChatHost(): Readonly<Ref<ChatHost | undefined>> {
  const bridge = typeof window === 'undefined' ? undefined : window.damoclesBridge;
  if (!watching && bridge) {
    watching = true;
    // subscribed first: a read made before main answers the page's init learns the host once it does
    const shown = (label: BridgeHost): ChatHost => ({
      name: label.name,
      ...(isHostColor(label.color) ? { color: label.color } : {}),
      computer: label.computer,
      ...(label.attention !== undefined ? { attention: label.attention } : {}),
      ...(label.removed !== undefined ? { removed: typeof label.removed.by === 'string' ? { by: label.removed.by } : {} } : {}),
      ...(label.update !== undefined ? { update: label.update } : {}),
      ...(label.canCheckForUpdates === true ? { canCheckForUpdates: true as const } : {}),
      ...(label.canAllowYolo === true ? { canAllowYolo: true as const } : {}),
      ...(label.noticesInSidebar === true ? { noticesInSidebar: true as const } : {}),
      ...(providerIds(label.keysWithheld) !== undefined ? { keysWithheld: providerIds(label.keysWithheld)! } : {}),
    });
    bridge.onHost((next) => {
      host.value = shown(next);
    });
    const label = bridge.getHost();
    if (label) host.value = shown(label);
  }
  return readonly(host) as Readonly<Ref<ChatHost | undefined>>;
}

/**
 * The host of a remote chat main shows read-only from its session mirror while that host is not connected; undefined for a
 * live chat. Main opens the chat again once the host connects, so a page reads it once.
 */
export function chatOffline(): { readonly hostId: string; readonly hostName: string } | undefined {
  return typeof window === 'undefined' ? undefined : window.damoclesBridge?.getOffline();
}

/**
 * main's connect flow for a saved host by its id, resolved with how its attempt ended (connected, handed to the Connect dialog,
 * or failed with a ConnectFailure or main's text) and rejected when main refused it (no click or key in the shown chat, or no
 * model of this computer's located there); undefined without the desktop bridge (VS Code).
 */
export function hostConnector(): ((hostId: string) => Promise<HostActionResult>) | undefined {
  const bridge = typeof window === 'undefined' ? undefined : window.damoclesBridge;
  return bridge ? (hostId) => bridge.connectHost(hostId) : undefined;
}

/**
 * The connection banner's Reconnect (Reconnect now, Retry), Sign in, Show log or Edit host, and the update banner's actions,
 * which main runs on the chat's own host.
 */
export function chatHostAction(action: Parameters<DamoclesBridge['hostAction']>[0]): void {
  window.damoclesBridge?.hostAction(action);
}

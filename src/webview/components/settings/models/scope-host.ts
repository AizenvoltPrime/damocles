import { inject, provide, ref, watch, type InjectionKey, type Ref } from 'vue';
import type { LocalizedText } from '@shared/localized-text';
import type { ViewText } from '@/composables/useLocalizedText';

/** Connect's or Add to <host>'s answer; error is main's or the host engine's text, or the view's words for a failed attempt. */
export interface HostActionResult {
  readonly ok: boolean;
  readonly error?: ViewText | undefined;
}

/** Update's answer. started: the old daemon stopped and this build's connect started; current: nothing to update; kept: the user kept it. */
export type HostUpdateResult = { readonly outcome: 'started' | 'current' | 'kept' } | { readonly outcome: 'failed'; readonly error?: LocalizedText | undefined };

/** An action main offers for the host's state, beside Connect: Sign in, Show log, Edit host. */
export interface ScopeHostAction {
  readonly id: string;
  readonly label: string;
  run(): Promise<void>;
}

/**
 * The host's state as the main window shows it once the grace has passed, in main's words and the view's language;
 * appOutdated: this app is too old for the host, which no Connect mends.
 */
export interface ScopeHostAway {
  readonly kind: 'reconnecting' | 'signIn' | 'failed' | 'offline' | 'appOutdated';
  readonly text: string;
  readonly actions: readonly ScopeHostAction[];
}

/** What the desktop settings overlay does for a remote chat's host; main runs each action, the page only waits for its answer. */
export interface ScopeHostDriver {
  /** The modal belongs to a remote chat, whose host the actions reach; the attach decides, so it can change while open. */
  available(): boolean;
  /** The host's id in this computer's host store; undefined for a host with no saved record. */
  hostId(): string | undefined;
  /** Main's answer once the host is connected and its core ready, or why not; undefined when the modal is leaving. */
  connect(): Promise<HostActionResult | undefined>;
  /** Main's answer to Update; undefined when the modal is leaving. */
  update(): Promise<HostUpdateResult | undefined>;
  /** The host engine's answer to adding this computer's entry for a built-in provider to the host's own list; undefined when the modal is leaving. */
  addToHost(provider: string): Promise<HostActionResult | undefined>;
  /** The host shows connected: a drop shorter than the grace changes nothing (useHostConnection). */
  connected(): boolean;
  /** The host tab is shown while its host is not connected: Models & accounts shows the Connect block. */
  disconnected(): boolean;
  /** Why the Connect block's host is away, once that shows; undefined while main has said nothing yet. */
  away(): ScopeHostAway | undefined;
  /** main says the connected host runs a daemon without user models, without chat template variables, or without StepFun's extras and routes. */
  needsUpdate(): boolean;
  /** main says this app is too old for the host, which is not connected: a Connect can only fail. */
  outdated(): boolean;
}

export interface ScopeHost extends Omit<ScopeHostDriver, 'connect' | 'update' | 'addToHost'> {
  /** A Connect sent and not answered yet; every Connect button of the page shows it. */
  readonly connecting: Readonly<Ref<boolean>>;
  /** An update main started, until main says the host no longer needs one or lost it. */
  readonly updating: Readonly<Ref<boolean>>;
  /** focusList: the host's own list takes focus at its heading once it shows after this Connect. Undefined while another runs or the modal leaves. */
  connect(options?: { readonly focusList?: boolean }): Promise<HostActionResult | undefined>;
  /** Undefined while an update runs or the modal leaves. */
  update(): Promise<HostUpdateResult | undefined>;
  addToHost(provider: string): Promise<HostActionResult | undefined>;
  /** Whether a Connect asked the host's list to take focus as it shows; asking clears it. */
  takeListFocus(): boolean;
}

const SCOPE_HOST: InjectionKey<ScopeHost> = Symbol('scopeHost');

/** Provided only by the desktop settings overlay of a remote chat; elsewhere no row offers Connect, Update or Add to host. */
export function provideScopeHost(driver: ScopeHostDriver): ScopeHost {
  const connecting = ref(false);
  const updating = ref(false);
  // main's update answers once the old daemon stopped; the new one's welcome, or the lost connection, ends the wait
  watch(() => driver.needsUpdate() && driver.connected(), (pending) => {
    if (!pending) updating.value = false;
  });
  // set before the Connect is sent: main may attach the host's tab, which mounts its list, before it answers
  let listFocus = false;
  const host: ScopeHost = {
    ...driver,
    connecting,
    updating,
    async connect(options) {
      if (connecting.value) return undefined;
      connecting.value = true;
      listFocus = options?.focusList === true;
      let answer: HostActionResult | undefined;
      try {
        answer = await driver.connect();
      } catch (error) {
        console.error('[settings] main refused the Connect', error);
        answer = { ok: false };
      } finally {
        connecting.value = false;
      }
      if (answer?.ok !== true) listFocus = false;
      return answer;
    },
    async update() {
      if (updating.value) return undefined;
      updating.value = true;
      let answer: HostUpdateResult | undefined;
      try {
        answer = await driver.update();
      } catch (error) {
        console.error('[settings] main refused the Update', error);
        answer = { outcome: 'failed' };
      }
      // started: the watch above ends the wait once the new daemon answers or the host is lost
      if (answer?.outcome !== 'started') updating.value = false;
      return answer;
    },
    async addToHost(provider) {
      try {
        return await driver.addToHost(provider);
      } catch (error) {
        console.error('[settings] main refused Add to host', error);
        return { ok: false };
      }
    },
    takeListFocus() {
      const asked = listFocus;
      listFocus = false;
      return asked;
    },
  };
  provide(SCOPE_HOST, host);
  return host;
}

/** The overlay's scope host while the modal belongs to a remote chat; undefined elsewhere. */
export function useScopeHost(): () => ScopeHost | undefined {
  const host = inject(SCOPE_HOST, undefined);
  return () => (host?.available() ? host : undefined);
}

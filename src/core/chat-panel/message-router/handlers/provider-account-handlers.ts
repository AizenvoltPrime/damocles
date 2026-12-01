import type { AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import type { HandlerDependencies, HandlerRegistry } from "../types";
import type { PanelHost } from "../../../../platform/window-service";
import type { ExtensionToWebviewMessage } from "../../../../shared/types/messages";
import type { ProviderSignInError, ProviderSignInState } from "../../../../shared/types/settings";
import { isAccountProviderId, isKeyProviderId, isSignInProviderId, SIGN_IN_PROVIDER_IDS } from "../../../../shared/settings-sections";
import { PiRuntime, remoteSignInRefusal } from "../../../pi-session/pi-runtime";
import { providerSignInDef } from "../../../pi-session/provider-defs";
import { signInFailure, signInFailureLog } from "./sign-in-failure";
import { deletePiProviderKey, deleteProviderKey, storePiProviderKey, storeProviderKey } from "../../settings-manager/managers/provider-keys";
import { buildAuthInteraction } from "./auth-interaction";
import { log } from "../../../logger";
import { l } from "../../../l10n";

/** Thrown when a flow is aborted while a prompt waits; a cancel, not a failure. */
const SIGN_IN_CANCELLED = "__provider_signin_cancelled__";
const MAX_ANSWER_BYTES = 8 * 1024;
const MAX_HOSTNAME_CHARS = 253;
const HOSTNAME = /^(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))*$/i;

type AnswerKind = "enterpriseDomain" | "code";

interface SignInFlow {
  readonly abort: AbortController;
  state: ProviderSignInState;
  /** The page pi named for this flow; opened only when it is https. */
  pageUrl?: string;
  /** A code or a page was shown, so pi's progress means the flow is finishing. */
  shown: boolean;
  answer?: { kind: AnswerKind; resolve: (input: string) => void };
  run?: Promise<void>;
}

export interface ProviderAccountHandlers {
  handlers: Partial<HandlerRegistry>;
  /** Posts each sign-in provider's flow state, for a settings view that (re)mounted and missed the broadcasts. */
  postState: (host: PanelHost) => void;
}

function signInError(err: unknown, cancelled: boolean): ProviderSignInError {
  if (cancelled || (err instanceof Error && err.message === SIGN_IN_CANCELLED)) return { kind: "cancelled", message: l("Sign-in cancelled.") };
  return signInFailure(err);
}

// a provider id the webview names; pi's ids are far shorter
const MAX_PROVIDER_ID_CHARS = 256;

function boundedId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PROVIDER_ID_CHARS;
}

function isHttpsUrl(url: string | undefined): url is string {
  if (url === undefined || !URL.canParse(url)) return false;
  return new URL(url).protocol === "https:";
}

/**
 * The pi OAuth sign-ins of the account providers (`SIGN_IN_PROVIDER_IDS`) and the key providers' saved keys, and the same for pi's
 * other providers, each id checked against pi's provider before anything changes. One flow per provider;
 * flows of different providers run side by side. The webview never opens a URL: core opens the https page pi named for
 * the flow it runs.
 */
export function createProviderAccountHandlers(deps: HandlerDependencies): ProviderAccountHandlers {
  const { postMessage, getPanels, platform } = deps;
  // keyed by a sign-in provider or one of pi's other providers, each checked before its flow starts
  const flows = new Map<string, SignInFlow>();
  const settled = new Map<string, ProviderSignInState>();

  function broadcast(message: ExtensionToWebviewMessage): void {
    for (const [, instance] of getPanels()) postMessage(instance.host, message);
  }

  function setState(provider: string, flow: SignInFlow, state: ProviderSignInState): void {
    if (flows.get(provider) !== flow) return;
    flow.state = state;
    broadcast({ type: "providerSignInState", provider, state });
  }

  /** Whether `provider` is one of pi's other providers whose auth offers a sign-in (`PiRuntime.piProviderSignsIn`). */
  async function openSignIn(provider: string): Promise<boolean> {
    if (isSignInProviderId(provider) || !boundedId(provider)) return false;
    const runtime = PiRuntime.get();
    await runtime.modelRuntimeReady();
    return runtime.piProviderSignsIn(provider);
  }

  /** Whether `provider` is one of pi's other providers whose auth takes an API key (`PiRuntime.piProviderTakesKey`). */
  async function openKey(provider: string): Promise<boolean> {
    if (isKeyProviderId(provider)) return false;
    const runtime = PiRuntime.get();
    await runtime.modelRuntimeReady();
    return runtime.piProviderTakesKey(provider);
  }

  function settle(provider: string, flow: SignInFlow, state: ProviderSignInState): void {
    if (flows.get(provider) !== flow) return;
    flows.delete(provider);
    settled.set(provider, state);
    broadcast({ type: "providerSignInState", provider, state });
  }

  /**
   * A credential change succeeded, so an error an earlier flow or sign-out left no longer describes the provider. The account
   * state and judge status are the key sync's to publish, which the secret change or the sign-in or sign-out ran.
   */
  function credentialChanged(provider: string): void {
    const previous = settled.get(provider);
    settled.delete(provider);
    if (previous?.phase === "idle" && previous.error) broadcast({ type: "providerSignInState", provider, state: { phase: "idle" } });
    if (isAccountProviderId(provider)) broadcast({ type: "authFailureCleared", account: provider });
  }

  /** Waits for the user's answer to a prompt; rejects as `buildAuthInteraction` does: the sentinel on a flow abort, the prompt signal's reason when pi withdraws it. */
  function waitForAnswer(flow: SignInFlow, kind: AnswerKind, prompt: AuthPrompt): Promise<string> {
    const signal = flow.abort.signal;
    return new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(new Error(SIGN_IN_CANCELLED));
      if (prompt.signal?.aborted) return reject(prompt.signal.reason ?? new Error("Auth prompt aborted"));
      const done = (finish: () => void): void => {
        prompt.signal?.removeEventListener("abort", onAbort);
        signal.removeEventListener("abort", onAbort);
        if (flow.answer?.resolve === answer) delete flow.answer;
        finish();
      };
      const onAbort = (): void => done(() => reject(signal.aborted ? new Error(SIGN_IN_CANCELLED) : (prompt.signal?.reason ?? new Error("Auth prompt aborted"))));
      const answer = (input: string): void => done(() => resolve(input));
      prompt.signal?.addEventListener("abort", onAbort, { once: true });
      signal.addEventListener("abort", onAbort, { once: true });
      flow.answer = { kind, resolve: answer };
    });
  }

  function buildInteraction(provider: string, flow: SignInFlow): AuthInteraction {
    return buildAuthInteraction({
      signal: flow.abort.signal,
      cancelSentinel: SIGN_IN_CANCELLED,
      logPrefix: `[ProviderSignIn:${provider}]`,
      platform,
      deviceCode: (event) => {
        flow.pageUrl = event.verificationUri;
        flow.shown = true;
        const expiresAt = event.expiresInSeconds !== undefined ? { expiresAt: Date.now() + event.expiresInSeconds * 1000 } : {};
        setState(provider, flow, { phase: "deviceCode", userCode: event.userCode, verificationUri: event.verificationUri, ...expiresAt });
      },
      authUrl: (event) => {
        flow.pageUrl = event.url;
        flow.shown = true;
        setState(provider, flow, { phase: "browser", paste: false });
        if (isHttpsUrl(event.url)) void platform.shell.openExternal(event.url);
        else log("[ProviderSignIn:%s] the sign-in page is not https, so it is not opened", provider);
      },
      progress: () => {
        if (flow.shown) setState(provider, flow, { phase: "finishing" });
      },
      manualCode: async (prompt) => {
        flow.shown = true;
        setState(provider, flow, { phase: "browser", paste: true });
        const code = await waitForAnswer(flow, "code", prompt);
        setState(provider, flow, { phase: "finishing" });
        return code;
      },
      text: async (prompt) => {
        if (!isSignInProviderId(provider) || providerSignInDef(provider).textPrompt !== "enterpriseDomain") throw new Error(`The ${provider} sign-in asked a question Damocles cannot answer`);
        setState(provider, flow, { phase: "prompt", prompt: "enterpriseDomain" });
        const domain = await waitForAnswer(flow, "enterpriseDomain", prompt);
        setState(provider, flow, { phase: "starting" });
        return domain;
      },
    });
  }

  async function runSignIn(provider: string, flow: SignInFlow): Promise<void> {
    try {
      await PiRuntime.get().signInProvider(provider, buildInteraction(provider, flow));
      settle(provider, flow, { phase: "idle" });
      credentialChanged(provider);
    } catch (err) {
      const error = signInError(err, flow.abort.signal.aborted);
      log("[ProviderSignIn:%s] sign-in ended: %s", provider, signInFailureLog(err, error));
      settle(provider, flow, { phase: "idle", error });
    }
  }

  /** Abort the provider's flow, if any, and wait until it has settled. */
  async function abortFlow(provider: string): Promise<void> {
    const flow = flows.get(provider);
    if (!flow) return;
    flow.abort.abort();
    await flow.run;
  }

  /** Answers only the view that asked and is not kept: the provider's state is unchanged, and other clients of a daemon asked nothing. */
  function refuse(host: PanelHost, provider: string): void {
    postMessage(host, { type: "providerSignInState", provider, state: { phase: "idle", error: { kind: "remote", message: remoteSignInRefusal() } } });
  }

  /** Answers the view that asked to sign in to a provider that offers none; nothing else changes. */
  function refuseNoSignIn(host: PanelHost, provider: string): void {
    postMessage(host, { type: "providerSignInState", provider, state: { phase: "idle", error: { kind: "provider", message: l("This provider offers no sign-in.") } } });
  }

  deps.subscriptions.push({
    dispose: () => {
      for (const flow of flows.values()) flow.abort.abort();
    },
  });

  const handlers: Partial<HandlerRegistry> = {
    providerSignIn: async (msg, ctx) => {
      if (msg.type !== "providerSignIn") return;
      const { provider } = msg;
      if (!boundedId(provider)) throw new Error("Unknown sign-in provider");
      if (flows.has(provider)) return;
      if (platform.remote) {
        refuse(ctx.reply, provider);
        return;
      }
      if (!isSignInProviderId(provider) && !(await openSignIn(provider))) {
        refuseNoSignIn(ctx.reply, provider);
        return;
      }
      if (flows.has(provider)) return;
      const flow: SignInFlow = { abort: new AbortController(), state: { phase: "starting" }, shown: false };
      flows.set(provider, flow);
      settled.delete(provider);
      broadcast({ type: "providerSignInState", provider, state: flow.state });
      flow.run = runSignIn(provider, flow);
      await flow.run;
    },

    // carries a code or a domain the user typed; never log it
    providerSignInAnswer: (msg) => {
      if (msg.type !== "providerSignInAnswer" || !boundedId(msg.provider) || typeof msg.input !== "string") return;
      const flow = flows.get(msg.provider);
      const answer = flow?.answer;
      if (!flow || !answer) return;
      const refuseAnswer = (): void => {
        if (flow.state.phase === "prompt" || flow.state.phase === "browser") setState(msg.provider, flow, { ...flow.state, invalid: true });
      };
      if (Buffer.byteLength(msg.input, "utf8") > MAX_ANSWER_BYTES) return refuseAnswer();
      if (answer.kind === "code") {
        answer.resolve(msg.input);
        return;
      }
      // blank means github.com
      const domain = msg.input.trim();
      if (domain.length > MAX_HOSTNAME_CHARS || (domain !== "" && !HOSTNAME.test(domain))) return refuseAnswer();
      answer.resolve(domain);
    },

    providerSignInOpenPage: async (msg) => {
      if (msg.type !== "providerSignInOpenPage" || !boundedId(msg.provider)) return;
      // only a running flow's provider is an id this process knows, so it alone is logged
      const flow = flows.get(msg.provider);
      if (!flow) return;
      const url = flow.pageUrl;
      if (!isHttpsUrl(url)) {
        log("[ProviderSignIn:%s] no https sign-in page to open", msg.provider);
        return;
      }
      await platform.shell.openExternal(url);
    },

    // A desktop settings overlay has no clipboard permission, so core writes the code; it is never logged.
    providerSignInCopyCode: async (msg, ctx) => {
      if (msg.type !== "providerSignInCopyCode" || !boundedId(msg.provider)) return;
      const { provider } = msg;
      // a daemon's core would write the target's clipboard
      if (platform.remote) {
        refuse(ctx.reply, provider);
        return;
      }
      const state = flows.get(provider)?.state;
      let ok = false;
      if (state?.phase === "deviceCode") {
        try {
          await platform.clipboard.writeText(state.userCode);
          ok = true;
        } catch (err) {
          log("[ProviderSignIn:%s] could not copy the code: %s", provider, err instanceof Error ? err.name : typeof err);
        }
      }
      postMessage(ctx.reply, { type: "providerSignInCopyCodeAck", provider, ok });
    },

    providerSignInCancel: async (msg) => {
      if (msg.type !== "providerSignInCancel" || !boundedId(msg.provider)) return;
      await abortFlow(msg.provider);
    },

    providerSignOut: async (msg, ctx) => {
      if (msg.type !== "providerSignOut") return;
      const { provider } = msg;
      if (!boundedId(provider)) throw new Error("Unknown sign-in provider");
      if (platform.remote) {
        refuse(ctx.reply, provider);
        return;
      }
      if (!isSignInProviderId(provider) && !(await openSignIn(provider))) {
        refuseNoSignIn(ctx.reply, provider);
        return;
      }
      await abortFlow(provider);
      try {
        await PiRuntime.get().signOutProvider(provider);
        credentialChanged(provider);
      } catch (err) {
        log("[ProviderSignIn:%s] sign-out failed: %s", provider, err instanceof Error ? err.name : typeof err);
        const state: ProviderSignInState = { phase: "idle", error: { kind: "provider", message: l("Could not sign out. Try again.") } };
        settled.set(provider, state);
        broadcast({ type: "providerSignInState", provider, state });
      }
    },

    setProviderApiKey: async (msg, ctx) => {
      if (msg.type !== "setProviderApiKey") return;
      const { provider, requestId } = msg;
      if (!boundedId(provider)) throw new Error("Unknown key provider");
      if (typeof msg.key !== "string") throw new Error("Malformed API key");
      // the secrets proxy would refuse too, but with a store failure instead of the reason
      if (platform.remote) {
        postMessage(ctx.reply, { type: "setProviderApiKeyAck", provider, requestId, ok: false, error: remoteSignInRefusal() });
        return;
      }
      if (!isKeyProviderId(provider) && !(await openKey(provider))) {
        postMessage(ctx.reply, { type: "setProviderApiKeyAck", provider, requestId, ok: false, error: l("This provider takes no API key.") });
        return;
      }
      const key = msg.key.trim();
      if (!key) {
        postMessage(ctx.reply, { type: "setProviderApiKeyAck", provider, requestId, ok: false, error: l("API key cannot be empty") });
        return;
      }
      await abortFlow(provider);
      try {
        if (isKeyProviderId(provider)) await storeProviderKey(platform, provider, key);
        else await storePiProviderKey(platform, provider, key);
        postMessage(ctx.reply, { type: "setProviderApiKeyAck", provider, requestId, ok: true });
      } catch (err) {
        log("[ProviderAccounts] Failed to store the %s key:", provider, err);
        // The store's error text is not localized and can name a keyring path, so only the log carries it.
        postMessage(ctx.reply, { type: "setProviderApiKeyAck", provider, requestId, ok: false, error: l("Failed to store API key") });
        return;
      }
      credentialChanged(provider);
    },

    clearProviderApiKey: async (msg, ctx) => {
      if (msg.type !== "clearProviderApiKey") return;
      const { provider, requestId } = msg;
      if (!boundedId(provider)) throw new Error("Unknown key provider");
      if (platform.remote) {
        postMessage(ctx.reply, { type: "clearProviderApiKeyAck", provider, requestId, ok: false, error: remoteSignInRefusal() });
        return;
      }
      if (!isKeyProviderId(provider) && !(await openKey(provider))) {
        postMessage(ctx.reply, { type: "clearProviderApiKeyAck", provider, requestId, ok: false, error: l("This provider takes no API key.") });
        return;
      }
      await abortFlow(provider);
      try {
        if (isKeyProviderId(provider)) await deleteProviderKey(platform, provider);
        else await deletePiProviderKey(platform, provider);
        postMessage(ctx.reply, { type: "clearProviderApiKeyAck", provider, requestId, ok: true });
      } catch (err) {
        log("[ProviderAccounts] Failed to clear the %s key:", provider, err);
        postMessage(ctx.reply, { type: "clearProviderApiKeyAck", provider, requestId, ok: false, error: l("Failed to clear API key") });
        return;
      }
      credentialChanged(provider);
    },
  };

  return {
    handlers,
    postState: (host) => {
      for (const provider of new Set<string>([...SIGN_IN_PROVIDER_IDS, ...flows.keys(), ...settled.keys()])) {
        const state = flows.get(provider)?.state ?? settled.get(provider) ?? { phase: "idle" };
        postMessage(host, { type: "providerSignInState", provider, state });
      }
    },
  };
}

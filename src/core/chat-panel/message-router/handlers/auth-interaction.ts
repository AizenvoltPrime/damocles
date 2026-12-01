import type { AuthEvent, AuthInteraction, AuthPrompt } from "@earendil-works/pi-ai";
import type { Platform } from "../../../../platform/platform";
import { log } from "../../../logger";
import { l } from "../../../l10n";

export interface AuthInteractionOptions {
  /** Flow-level abort signal — pi aborts the whole login when it fires. */
  signal: AbortSignal;
  /** Error message thrown when the USER dismisses a prompt — the handler's benign-cancel sentinel. */
  cancelSentinel: string;
  /** Log prefix for info/progress events, e.g. "[ClaudeAuth]". */
  logPrefix: string;
  platform: Pick<Platform, "shell" | "notifications" | "dialogs">;
  /**
   * Answers `manual_code` prompts in the caller's own UI instead of the input box. It must honour the same rejection
   * semantics as the input box below: `cancelSentinel` on a flow abort, the prompt signal's reason on a prompt abort.
   */
  manualCode?: (prompt: Extract<AuthPrompt, { type: "manual_code" }>) => Promise<string>;
  /** Answers `text` prompts in the caller's own UI, with the same rejection semantics as `manualCode`. */
  text?: (prompt: Extract<AuthPrompt, { type: "text" }>) => Promise<string>;
  /** Shows a device code instead of the default toast. */
  deviceCode?: (event: Extract<AuthEvent, { type: "device_code" }>) => void;
  /** Takes the sign-in page URL instead of the default, which opens it at once. */
  authUrl?: (event: Extract<AuthEvent, { type: "auth_url" }>) => void;
  /** Runs after the progress event is logged; its message carries provider text, so it is never shown. */
  progress?: (event: Extract<AuthEvent, { type: "progress" }>) => void;
}

// pi-ai's login method ids, not exported: Anthropic's (`ANTHROPIC_BROWSER_LOGIN_METHOD`, `ANTHROPIC_COPY_CODE_LOGIN_METHOD`)
// and Radius's (`LOGIN_METHOD_BROWSER`, `LOGIN_METHOD_DEVICE_CODE` in auth/oauth/radius.js).
const BROWSER_LOGIN_CHOICES: readonly ReadonlySet<string>[] = [new Set(["browser", "copy_code"]), new Set(["browser", "device-code"])];

/**
 * Answers only the select prompts this host knows. pi's Anthropic login asks browser or copy code, and Radius's browser or
 * device code; the browser method is the one for this computer, and Anthropic's still accepts a pasted redirect URL, so
 * that choice never reaches the user. Any other select would need the user, and picking for them could sign in to the
 * wrong account.
 */
function answerSelect(p: Extract<AuthPrompt, { type: "select" }>): string {
  const ids = new Set(p.options.map((option) => option.id));
  if (ids.size === p.options.length && BROWSER_LOGIN_CHOICES.some((choice) => ids.size === choice.size && [...ids].every((id) => choice.has(id)))) {
    return "browser";
  }
  throw new Error(`Sign-in asked a question Damocles cannot answer: ${JSON.stringify(p.message)}`);
}

/**
 * Build the pi `AuthInteraction` that drives OAuth/api-key logins through the host UI.
 *
 * pi races interactive prompts against out-of-band resolution — e.g. the `manual_code`
 * paste-the-redirect-URL prompt runs concurrently with the 127.0.0.1 loopback callback server, and
 * whichever resolves first wins. When the out-of-band path wins, pi aborts the losing prompt via
 * `AuthPrompt.signal`; that signal is bridged to the input box's abort signal here so the box
 * dismisses itself instead of lingering until the user presses Escape.
 *
 * The FLOW-level `opts.signal` (the handler's AbortController, fired by e.g. sign-out-during-sign-in)
 * is bridged as well: pi only forwards it to its network calls, not to the open prompt, so without the
 * bridge an aborted flow would leave the input box up and the login promise pending until Escape.
 * Dismissing the prompt is what triggers pi's `cancelWait`, unsticking the whole login.
 *
 * Rejection semantics matter: a USER dismissal (Escape) and a FLOW abort both reject with
 * `cancelSentinel` (benign cancel — the caller chose to stop), while a PER-PROMPT signal dismissal
 * rejects with the abort reason — pi fires that signal when the race was already won, and the sentinel
 * there would misreport a successful sign-in as user-cancelled.
 */
export function buildAuthInteraction(opts: AuthInteractionOptions): AuthInteraction {
  return {
    signal: opts.signal,
    notify: (event) => {
      switch (event.type) {
        case "auth_url":
          if (opts.authUrl) opts.authUrl(event);
          else void opts.platform.shell.openExternal(event.url);
          return;
        case "device_code":
          if (opts.deviceCode) {
            opts.deviceCode(event);
            return;
          }
          void opts.platform.notifications.info(l("Enter code {0} at {1} to finish signing in.", event.userCode, event.verificationUri));
          return;
        // the type only: pi's text can name a loopback callback URL (openrouter.js:124)
        case "info":
          log("%s %s", opts.logPrefix, event.type);
          return;
        case "progress":
          log("%s %s", opts.logPrefix, event.type);
          opts.progress?.(event);
          return;
      }
    },
    prompt: async (p) => {
      if (p.type === "select") return answerSelect(p);
      if (p.type === "manual_code" && opts.manualCode) return opts.manualCode(p);
      if (p.type === "text" && opts.text) return opts.text(p);
      const dismiss = new AbortController();
      const onAbort = (): void => dismiss.abort();
      p.signal?.addEventListener("abort", onAbort, { once: true });
      opts.signal.addEventListener("abort", onAbort, { once: true });
      if (p.signal?.aborted || opts.signal.aborted) dismiss.abort();
      try {
        const value = await opts.platform.dialogs.inputBox(
          {
            prompt: p.message,
            password: p.type === "secret",
            ...(p.placeholder ? { placeholder: p.placeholder } : {}),
            ignoreFocusOut: true,
          },
          dismiss.signal,
        );
        if (value === undefined) {
          if (p.signal?.aborted && !opts.signal.aborted) throw p.signal.reason ?? new Error("Auth prompt aborted");
          throw new Error(opts.cancelSentinel);
        }
        return value;
      } finally {
        p.signal?.removeEventListener("abort", onAbort);
        opts.signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

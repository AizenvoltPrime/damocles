import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { PromptOwner } from '../../shared/types/permissions';
import type { ArtifactAccess } from '../../shared/types/artifacts';
import { englishText, type LocalizedText } from '../../shared/localized-text';

/** Derived from the message so the derivation can never drift from what the webview reads. */
export type SessionState = Extract<ExtensionToWebviewMessage, { type: 'sessionStateChanged' }>['state'];

/**
 * What an unanswered prompt asks of the user; `input` covers forms, MCP elicitations and extension UI dialogs, `designVersion` the
 * version pause (PD-29), `designApproval` FinishDesign's approval, `themeChange` the theme card of ThemeSet and ThemeSchedule,
 * `themeScreenshot` ThemeRead's screenshot card, `themeInstall` the install card of ThemeSet install, `artifactAccess` a page's
 * access prompt, which main shows in the artifact tab.
 */
export type PendingKind = 'approval' | 'question' | 'plan' | 'input' | 'signIn' | 'designVersion' | 'designApproval' | 'themeChange' | 'themeScreenshot' | 'themeInstall' | 'artifactAccess';

/** A page's access prompt as the chat's pending state holds it; no webview shows it, so it is never posted to one. */
export interface ArtifactAccessRaise {
  readonly type: 'artifactAccessRequest';
  readonly artifactId: string;
  readonly title: string;
  readonly access: ArtifactAccess;
}

/** What a raised prompt was posted with: a webview message, or a page's access prompt main shows. */
export type RaisedRequest = ExtensionToWebviewMessage | ArtifactAccessRaise;

/** One unanswered prompt, for attention routing; a notification keys on `id`, so one prompt notifies once. */
export interface PendingPrompt {
  /** Stable while the prompt is pending (its tool use id, or the dialog id for an `input` prompt). */
  readonly id: string;
  readonly kind: PendingKind;
  readonly owner: PromptOwner;
  /** One line describing the prompt, each untrusted part capped at `PROMPT_SUMMARY_MAX_CHARS`, e.g. "edit src/a.ts (+7 −2)" or the question. */
  readonly summary?: LocalizedText;
}

/** An unanswered prompt as its holder keeps it: the message it was posted with. */
export interface RaisedPrompt {
  readonly id: string;
  readonly kind: PendingKind;
  readonly request: RaisedRequest;
}

export interface ChatActivity {
  readonly state: SessionState;
  /** Sorted and deduped; non-empty exactly when `state` is `requires_action`. */
  readonly pendingKinds: readonly PendingKind[];
  /** Every unanswered prompt, the permission prompts then the host dialogs, each in the order raised; its kinds are exactly `pendingKinds`. */
  readonly pendingPrompts: readonly PendingPrompt[];
  /** A subagent or team run has not settled. */
  readonly background: boolean;
}

export type TurnOutcome =
  | { readonly kind: 'completed'; readonly durationMs?: number }
  | { readonly kind: 'error'; readonly message?: LocalizedText }
  | { readonly kind: 'budget' }
  /** The window fields name the full subscription window a usage refresh found after the error (D55), and are absent when it found none. */
  | {
      readonly kind: 'rateLimit';
      /** As `UsageThresholdCrossing.windowId`. */
      readonly windowId?: string;
      /** As `UsageThresholdCrossing.windowLabel`, e.g. "Session (5hr)" or "Weekly". */
      readonly windowLabel?: LocalizedText;
      /** Epoch ms. */
      readonly resetsAt?: number;
    }
  | { readonly kind: 'cancelled' };

/** What the turn's own lifecycle says on its own, before any pending prompt is taken into account. */
export type TurnState = Exclude<SessionState, 'requires_action'>;

/** A turn lifecycle move; a turn going idle always says how it ended. */
export type TurnChange = readonly ['running'] | readonly ['idle', TurnOutcome];

/**
 * The session state the webview shows. A pending prompt outranks the turn lifecycle unconditionally,
 * including when no turn is in flight, because a prompt nobody has answered is the thing the user has
 * to act on either way.
 */
export function deriveSessionState(turn: TurnState, pendingPrompts: boolean): SessionState {
  return pendingPrompts ? 'requires_action' : turn;
}

// The rate-limit wording of pi-ai's retry classifier (`utils/retry.js`); provider errors carry no structured status.
const RATE_LIMIT_ERROR = /rate.?limit|too many requests|\b429\b|usage.?limit/i;

/** How a turn that ended on the provider or prompt error `message` settled. */
export function turnOutcomeOfError(message: LocalizedText): TurnOutcome {
  return RATE_LIMIT_ERROR.test(englishText(message)) ? { kind: 'rateLimit' } : { kind: 'error', message };
}

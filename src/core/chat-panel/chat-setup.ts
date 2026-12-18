import type { LocalizedText } from "../../shared/localized-text";
import type { EffortLevel } from "../../shared/types/settings";
import type { WorktreeOptIn } from "./panel-worktrees";

/**
 * What a new chat with no stored session was set up with, which a park or a relaunch re-applies through the same checks: its
 * pending worktree opt-in and the model, effort and thinking it chose for itself. The mode travels as ChatPermissions; YOLO never.
 */
export interface ChatSetup {
  readonly worktreeOptIn?: WorktreeOptIn;
  readonly model?: string;
  // the chat's own effort for `model`, else for the model it runs
  readonly effort?: EffortLevel;
  readonly thinkingDisabled?: boolean;
}

/** The model, effort and thinking a chat chose for itself, beyond the defaults it would otherwise take. */
export type PanelSettingsSetup = Omit<ChatSetup, "worktreeOptIn">;

/** A setting restoreSetup could not apply, with the reason the chat was shown. */
export interface SetupRefusal {
  readonly setting: "worktreeOptIn" | "effort";
  readonly reason: LocalizedText;
}

export function isEmptySetup(setup: ChatSetup): boolean {
  return setup.worktreeOptIn === undefined && setup.model === undefined && setup.effort === undefined && setup.thinkingDisabled === undefined;
}

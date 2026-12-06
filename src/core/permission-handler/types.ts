import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { PermissionMode } from '../../shared/types/settings';
import type { ControlFilePrompt, PermissionDetail, PermissionUpdate, QuestionAnnotations } from '../../shared/types/permissions';
import type { FormValues } from '../../shared/types/forms';
import type { ElicitationResult } from '../../shared/types/elicitation';
import type { DesignVersionChoice, PlanApprovalDesignLink } from '../../shared/types/design';
import type { ThemeScreenshotChoice } from '../../shared/themes/agent';
import type { ThemeInstallAnswer } from '../../shared/themes/install';
import type { ArtifactAccessRaise } from '../pi-session/session-state';

export interface PermissionResult {
  behavior: 'allow' | 'deny';
  message?: string;
  updatedInput?: unknown;
  interrupt?: boolean;
  /** The user was never asked; set only by `buildUnaskedDenyResult`, so the gate words it as policy. */
  policy?: true;
  updatedPermissions?: PermissionUpdate[];
  /** `ExitPlanMode` only: the plan reached the user, whether answered or stopped, so it is a plan version. */
  planShown?: true;
  /** `ExitPlanMode` approval only: the plan file's text when it changed while the user had the plan open. */
  editedPlan?: string;
}

/** The server an MCP call reaches, by its config name, and the server's own tool name. */
export interface McpToolIdentity {
  server: string;
  tool: string;
}

export interface MatchRuleOptions {
  /** Match under YOLO too, for a call only the user approves (`CanUseToolContext.requiresUser`). */
  ignoreBypass?: true;
  /** Match the call's own path as written, with no file system call on it, and no allow rule with a path: it may reach a network host (`CallFacts.reachesNetwork`). */
  pathsAsWritten?: true;
  /** A GitHub or GitLab tool's resolved target ("<server>/<path>"), which a `ForgeComment(<server>/<path>)` rule names. */
  forgeProject?: string;
}

/** `rule` is required whenever `requiresUser` is set, since only that rule tells a deny from an ask. */
export type CanUseToolContext = CanUseToolContextBase & (
  | {
    /** The settings rule the gate matched for this call; the decision and any re-check of its open prompt read only this. */
    rule?: 'allow' | 'deny' | 'ask' | null;
    requiresUser?: never;
  }
  | {
    rule: 'allow' | 'deny' | 'ask' | null;
    /** Only the user's answer approves the call: YOLO and allow rules do not (a design chat's MCP call that is not read-only). */
    requiresUser: true;
  }
);

interface CanUseToolContextBase {
  signal: AbortSignal;
  toolUseID: string | null;
  agentID?: string;
  parentToolUseId?: string | null;
  suggestions?: PermissionUpdate[];
  /** What the generic prompt shows in words beside the input: a forge write's card (`approvalOf`, `forge/tools/run.ts`). */
  permissionDetail?: PermissionDetail;
  /** Set for an MCP call whose descriptor the caller found, or an MCP resource call naming a server; `mcp__` rules match it. */
  mcpTool?: McpToolIdentity;
  /** The version core stamped on an `ExitPlanMode` call (`plan-version.ts`), shown on its approval prompt. */
  planVersion?: number;
  /** The parent's own design at the version an `ExitPlanMode` call records, shown on its approval prompt. */
  designLink?: PlanApprovalDesignLink;
  /** One card per design the parent linked (its own and its imports) that has a delivered version. */
  designLinks?: PlanApprovalDesignLink[];
  /** The call's file path may reach a network host the chat does not live on: it asks with no rule, and its prompt reads no file. */
  reachesNetwork?: true;
  /** The call loads a file page outside the chat's folders, and its run grants the page's folder: it asks with no rule. */
  outsideFolder?: true;
  /** A pi extension's tool under a name of Damocles' tools: it asks with no rule, on the generic card, whatever its name. */
  foreign?: true;
  /**
   * Whether the gate, deciding this call under the current permission state, would run it unasked
   * (`runsUnasked` in `permission-gate.ts`). Its open prompt is settled as approved when this turns true;
   * a call no gate decided has none and stays open.
   */
  runsUnasked?: () => boolean;
  /** A write to an authority file (control-files.ts): its prompt offers only Yes and No and records no rule or mode. */
  controlFile?: ControlFilePrompt;
  /** Why the gate, deciding this call under the current permission state, would block it; a mode change settles its open prompt as that block. */
  blockedNow?: () => string | undefined;
}

export interface ApprovalResult {
  approved: boolean;
  /**
   * The user actually answered the prompt. Absent means nobody was asked — no webview, no tool-use id,
   * an abort, or session teardown — and only an answered prompt may end the user's turn, so the deny
   * builders route an unanswered one through `buildUnaskedDenyResult`. Absence is the safe default: a
   * new resolve path that says nothing about the user cannot terminate a turn.
   */
  userAnswered?: true;
  customMessage?: string;
  updatedPermissions?: PermissionUpdate[];
}

export interface PendingApproval {
  resolve: (result: ApprovalResult) => void;
  reject: (error: Error) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
  diffId?: string;
  /** The panel's project folder when the prompt was raised; a rule the user saves from it belongs there. */
  workspacePath: string | null;
  /** @see CanUseToolContext.runsUnasked */
  runsUnasked?: () => boolean;
  /** @see CanUseToolContext.blockedNow */
  blockedNow?: () => string | undefined;
  /** A control-file prompt, whose answer may carry no rule and no mode. */
  controlFile?: true;
  parentToolUseId?: string | null;
}

/** An approval the user's answer settled, as opposed to a stale id that matched nothing pending. */
export interface SettledApproval {
  workspacePath: string | null;
  /** The answer's rules may be saved; false for a control-file prompt, whose answer carrying any was applied as a no. */
  savesRules: boolean;
}

export interface QuestionResult {
  approved: boolean;
  /** @see ApprovalResult.userAnswered */
  userAnswered?: true;
  answers?: Record<string, string>;
  annotations?: QuestionAnnotations;
}

export interface PendingQuestion {
  resolve: (result: QuestionResult) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
}

/**
 * Result of the `BrowserRequestInput` form prompt (in-process only). `values` is present only on
 * submit and is keyed by `FormFieldSchema.id`; it is read into the tool's `execute` local scope and
 * injected into the live page, then discarded. It is NEVER persisted, logged, or returned to the model.
 */
export interface FormResolveResult {
  approved: boolean;
  /** @see ApprovalResult.userAnswered */
  userAnswered?: true;
  values?: FormValues;
}

/**
 * A pending `BrowserRequestInput` form awaiting the user's answer. Same shape family as
 * `PendingQuestion` so it satisfies the `clearAll` cleanup contract (`resolve({ approved: false })`).
 */
export interface PendingForm {
  resolve: (result: FormResolveResult) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
}

export interface PlanApprovalResult {
  approved: boolean;
  /** @see ApprovalResult.userAnswered */
  userAnswered?: true;
  /** The request was posted to the webview before the result settled. */
  shown?: true;
  /** Why an unanswered request settled: an abort or a teardown. */
  customMessage?: string;
  approvalMode?: 'acceptEdits' | 'manual';
  feedback?: string;
}

export interface PendingPlanApproval {
  resolve: (result: PlanApprovalResult) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
}

export interface SkillApprovalResult {
  approved: boolean;
  /** @see ApprovalResult.userAnswered */
  userAnswered?: true;
  approvalMode?: 'acceptEdits' | 'manual';
  customMessage?: string;
}

export interface PendingSkillApproval {
  resolve: (result: SkillApprovalResult) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
  /** @see CanUseToolContext.runsUnasked */
  runsUnasked?: () => boolean;
  parentToolUseId?: string | null;
}

/** A pending MCP elicitation. Keyed by `elicitationId`, not by a tool use id: an elicitation is raised
 *  by a server mid tool call and has no tool use of its own. */
export interface PendingElicitation {
  resolve: (result: ElicitationResult) => void;
  cleanup: () => void;
  request: ExtensionToWebviewMessage;
}

/** An open version pause prompt (PD-29); it resolves with the user's choice, or undefined when it closed unanswered. */
export interface PendingDesignVersion {
  resolve: (choice: DesignVersionChoice | undefined) => void;
  cleanup: () => void;
  request: Extract<ExtensionToWebviewMessage, { type: 'requestDesignVersionDecision' }>;
}

/** The answer to FinishDesign's approval prompt; `changes` always carries a non-blank note. */
export type DesignApprovalAnswer = { choice: 'approve' } | { choice: 'changes'; feedback: string } | { choice: 'stop' };

/** An open FinishDesign approval prompt; it resolves with the user's answer, or undefined when it closed unanswered. */
export interface PendingDesignApproval {
  resolve: (answer: DesignApprovalAnswer | undefined) => void;
  cleanup: () => void;
  request: Extract<ExtensionToWebviewMessage, { type: 'requestDesignApproval' }>;
}

/** A page's access prompt: main shows it in the artifact tab, told through `closed` once it is answered or dropped. */
export interface PendingArtifactAccess {
  resolve: (answer: { readonly allowed: boolean; readonly closed: () => void } | undefined) => void;
  cleanup: () => void;
  closed: () => void;
  request: ArtifactAccessRaise;
}

/** An answer to a theme card; `change` always carries a non-blank note. */
export type ThemeChangeAnswer = { choice: 'apply' } | { choice: 'discard' } | { choice: 'change'; note: string };

/** An open theme card; its tool closes it, and answers reach the tool only while it waits for one. */
export interface PendingThemeChange {
  request: Extract<ExtensionToWebviewMessage, { type: 'requestThemeChange' }>;
  // false while the tool waits for no answer
  deliver: (answer: ThemeChangeAnswer) => boolean;
  showInWindow: (on: boolean) => void;
  // closes the card on every view and ends the tool's wait with undefined
  close: () => void;
  // a remote chat's card: the client whose device the change lands on, which alone applies it or asks for changes
  device?: string;
}

/** An open screenshot card; it resolves with the user's answer, or undefined when it closed unanswered. */
export type PendingThemeScreenshot = {
  resolve: (choice: ThemeScreenshotChoice | undefined) => void;
  cleanup: () => void;
  request: Extract<ExtensionToWebviewMessage, { type: 'requestThemeScreenshot' }>;
} & (
  // a remote chat's card: the client whose window the screenshot shows, whose views alone show and answer it
  | { device: string; chat?: never }
  // a card of this computer's window: the chat its Allow for this chat grants
  | { chat: string; device?: never }
);

/** An open install card; its tool closes it, and the user's answer closes it on every view. */
export interface PendingThemeInstall {
  request: Extract<ExtensionToWebviewMessage, { type: 'requestThemeInstall' }>;
  deliver: (answer: ThemeInstallAnswer) => void;
  // the card's Allow flashing for this file; absent on a daemon's core, whose chats' presses never reach it
  allowFlash?: (sha256: string) => void;
  // closes the card on every view and ends the tool's wait
  close: () => void;
  // a remote chat's card: the client whose device the install lands on, which alone installs
  device?: string;
}

export type PostMessageFn = (msg: ExtensionToWebviewMessage) => void;

/** The description of the runnable skill named name in the chat's current folder, for its approval prompt; undefined for none. */
export type SkillDescriber = (name: string) => Promise<string | undefined>;
/** The message one device's views get, by its client id (undefined: a view core has not heard from); undefined: none. */
export type DeviceMessage = (clientId: string | undefined) => ExtensionToWebviewMessage | undefined;
export type DevicePostFn = (message: DeviceMessage) => void;

/**
 * The "agent is blocked waiting for your approval" signal (US-009, the Claude Code Notification
 * analogue). Emitted only at the two real wait points (file Edit/Write, shell Bash/PowerShell); the
 * implementation (PiSession) maps it onto the `permission_required` hook and is a no-op when none is
 * configured. Auto-resolved approvals never reach the wait points, so this never false-alarms.
 */
export interface PermissionRequiredInfo {
  toolName: string;
  toolInput: Record<string, unknown>;
  message: string;
  filePath?: string;
  command?: string;
  parentToolUseId?: string;
}

export type PermissionRequiredNotifier = (info: PermissionRequiredInfo) => void;

/** A chat's permission mode and YOLO, as its `PermissionHandler` holds them. */
export interface ChatPermissions {
  readonly permissionMode: PermissionMode;
  readonly dangerouslySkipPermissions: boolean;
}

export type { PermissionMode };

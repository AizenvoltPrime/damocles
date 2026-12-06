import type {
  PendingApproval,
  PendingQuestion,
  PendingForm,
  PendingPlanApproval,
  PendingSkillApproval,
  PendingElicitation,
  PendingDesignVersion,
  PendingDesignApproval,
  PendingThemeChange,
  PendingThemeScreenshot,
  PendingThemeInstall,
  PendingArtifactAccess,
  PostMessageFn,
  DeviceMessage,
  DevicePostFn,
  PermissionMode,
  PermissionRequiredNotifier,
  CanUseToolContext,
} from './types';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { PromptApprover, PromptOwner } from '../../shared/types/permissions';
import type { PendingKind, RaisedPrompt, RaisedRequest } from '../pi-session/session-state';
import { log } from '../logger';

/**
 * Register a pending prompt against the signal that can cancel it.
 *
 * A signal that already aborted never fires `abort` again, so a listener added after the fact never
 * runs: the entry registers and never settles, `pendingPrompts()` keeps it for the life of the
 * panel, the panel pins on `requires_action`, and the `canUseTool` promise behind it never resolves.
 * Settling through the same handler the listener would have called keeps the already-aborted case
 * indistinguishable from an ordinary abort for every caller. Nothing may run after this call: the
 * live-prompt work belongs in `register`, or it also runs on the aborted path.
 */
export function registerAbortablePrompt(options: {
  signal: AbortSignal;
  toolUseId: string;
  register: () => void;
  onAborted: () => void;
}): void {
  const { signal, toolUseId, register, onAborted } = options;
  if (signal.aborted) {
    log('[PermissionState] prompt %s arrived on an already-aborted signal, denying it now', toolUseId);
    onAborted();
    return;
  }
  register();
  signal.addEventListener('abort', onAborted, { once: true });
}

/** What an open prompt keeps so it can be decided again when the permission state changes. */
export function unaskedCheck(context: CanUseToolContext): { runsUnasked?: () => boolean; blockedNow?: () => string | undefined; controlFile?: true; parentToolUseId?: string | null } {
  return {
    ...(context.runsUnasked ? { runsUnasked: context.runsUnasked } : {}),
    ...(context.blockedNow ? { blockedNow: context.blockedNow } : {}),
    ...(context.controlFile ? { controlFile: true as const } : {}),
    ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
  };
}

/** Tells the webview an open prompt closed because `approvedBy` approved it. */
export function postApprovedUnasked(
  postMessage: PostMessageFn | null,
  toolUseId: string,
  pending: { parentToolUseId?: string | null },
  approvedBy: PromptApprover,
): void {
  postMessage?.({
    type: 'permissionAutoResolved',
    toolUseId,
    ...(pending.parentToolUseId !== undefined ? { parentToolUseId: pending.parentToolUseId } : {}),
    approvedBy,
  });
}

/** A turn waiting for its device's sign-in (the token broker's); never answered as a yes or no. */
export interface PendingSignIn {
  readonly request: Extract<ExtensionToWebviewMessage, { type: 'signInRequest' }>;
  // "Continue with my sign-in" from the device that clicked
  readonly continueWith: (clientId: string) => void;
  // the chat closed: the wait fails
  readonly cancel: () => void;
}

export class PermissionState {
  pendingApprovals: Map<string, PendingApproval> = new Map();
  pendingQuestions: Map<string, PendingQuestion> = new Map();
  pendingForms: Map<string, PendingForm> = new Map();
  pendingPlanApprovals: Map<string, PendingPlanApproval> = new Map();
  pendingSkillApprovals: Map<string, PendingSkillApproval> = new Map();
  pendingElicitations: Map<string, PendingElicitation> = new Map();
  pendingSignIns: Map<string, PendingSignIn> = new Map();
  pendingDesignVersions: Map<string, PendingDesignVersion> = new Map();
  pendingDesignApprovals: Map<string, PendingDesignApproval> = new Map();
  pendingThemeChanges: Map<string, PendingThemeChange> = new Map();
  pendingThemeScreenshots: Map<string, PendingThemeScreenshot> = new Map();
  pendingThemeInstalls: Map<string, PendingThemeInstall> = new Map();
  pendingArtifactAccess: Map<string, PendingArtifactAccess> = new Map();
  /** The request each live prompt holds now, in the order they were raised, which a re-post carries: a theme card's update
   *  replaces it, and a prompt in `devicePrompts` is built per device from it; a page's access prompt is held, never posted. */
  pendingPromptRequests: Map<string, RaisedRequest> = new Map();
  autoApprovedSkills: Set<string> = new Set();
  /** The image model each approved GenerateImage prompt showed, by tool use id, until the tool takes it. */
  approvedImageModels: Map<string, string> = new Map();
  postMessageToWebview: PostMessageFn | null = null;
  /** Posts each device's own message to that device's views; a device whose message is undefined gets none. */
  postToDevices: DevicePostFn | null = null;
  /** A prompt each device is shown its own way (a remote chat's theme cards), by prompt id; a reload re-posts it that way. */
  devicePrompts: Map<string, DeviceMessage> = new Map();
  permissionRequiredNotifier: PermissionRequiredNotifier | null = null;
  permissionMode: PermissionMode = 'default';
  dangerouslySkipPermissions = false;
  workspacePath: string | null = null;
  /** The folder the session's tools resolve relative paths against; file rules match relative to it. */
  cwd: string | null = null;

  /** Fired on every add and every remove so a listener re-derives from the maps, never from a count. */
  onPendingChanged: (() => void) | null = null;
  /** Resolves who raised a prompt from its `parentToolUseId`; the session that runs the nested agents supplies it. */
  promptOwnerResolver: ((parentToolUseId: string | null | undefined) => PromptOwner) | null = null;

  /** The cwd a file rule or a file approval resolves a relative path against; none set is a bug, so this throws. */
  sessionCwd(): string {
    if (this.cwd === null) throw new Error('File rules and approvals need the session cwd, and none is set');
    return this.cwd;
  }

  /** Posts a raised prompt: each device its own message when the prompt has one per device, else every view the same. */
  postPrompt(id: string, request: ExtensionToWebviewMessage, post: PostMessageFn | null = this.postMessageToWebview): void {
    const perDevice = this.devicePrompts.get(id);
    if (perDevice !== undefined && this.postToDevices) this.postToDevices(perDevice);
    else post?.(request);
  }

  /** The owner a prompt raised now states on its message; with no session there is no nested agent to name. */
  promptOwner(parentToolUseId: string | null | undefined): PromptOwner {
    return this.promptOwnerResolver?.(parentToolUseId) ?? { kind: 'main' };
  }

  /** The kind of the prompt map holding `id`; a new prompt map must map to a kind here. */
  private kindOf(id: string): PendingKind | undefined {
    if (this.pendingApprovals.has(id) || this.pendingSkillApprovals.has(id)) return 'approval';
    if (this.pendingQuestions.has(id)) return 'question';
    if (this.pendingPlanApprovals.has(id)) return 'plan';
    if (this.pendingForms.has(id) || this.pendingElicitations.has(id)) return 'input';
    if (this.pendingSignIns.has(id)) return 'signIn';
    if (this.pendingDesignVersions.has(id)) return 'designVersion';
    if (this.pendingDesignApprovals.has(id)) return 'designApproval';
    if (this.pendingThemeChanges.has(id)) return 'themeChange';
    if (this.pendingThemeScreenshots.has(id)) return 'themeScreenshot';
    if (this.pendingThemeInstalls.has(id)) return 'themeInstall';
    if (this.pendingArtifactAccess.has(id)) return 'artifactAccess';
    return undefined;
  }

  /** The unanswered prompts in the order raised, each with the message it was posted with. */
  pendingPrompts(): RaisedPrompt[] {
    return [...this.pendingPromptRequests].flatMap(([id, request]) => {
      const kind = this.kindOf(id);
      return kind ? [{ id, kind, request }] : [];
    });
  }

  addPendingApproval(toolUseId: string, approval: PendingApproval): void {
    this.pendingApprovals.set(toolUseId, approval);
    this.pendingPromptRequests.set(toolUseId, approval.request);
    this.onPendingChanged?.();
  }

  removePendingApproval(toolUseId: string): PendingApproval | undefined {
    const approval = this.pendingApprovals.get(toolUseId);
    this.pendingApprovals.delete(toolUseId);
    this.pendingPromptRequests.delete(toolUseId);
    this.onPendingChanged?.();
    return approval;
  }

  addPendingQuestion(toolUseId: string, question: PendingQuestion): void {
    this.pendingQuestions.set(toolUseId, question);
    this.pendingPromptRequests.set(toolUseId, question.request);
    this.onPendingChanged?.();
  }

  removePendingQuestion(toolUseId: string): PendingQuestion | undefined {
    const question = this.pendingQuestions.get(toolUseId);
    this.pendingQuestions.delete(toolUseId);
    this.pendingPromptRequests.delete(toolUseId);
    this.onPendingChanged?.();
    return question;
  }

  addPendingForm(toolUseId: string, form: PendingForm): void {
    this.pendingForms.set(toolUseId, form);
    this.pendingPromptRequests.set(toolUseId, form.request);
    this.onPendingChanged?.();
  }

  removePendingForm(toolUseId: string): PendingForm | undefined {
    const form = this.pendingForms.get(toolUseId);
    this.pendingForms.delete(toolUseId);
    this.pendingPromptRequests.delete(toolUseId);
    this.onPendingChanged?.();
    return form;
  }

  addPendingPlanApproval(toolUseId: string, approval: PendingPlanApproval): void {
    this.pendingPlanApprovals.set(toolUseId, approval);
    this.pendingPromptRequests.set(toolUseId, approval.request);
    this.onPendingChanged?.();
  }

  removePendingPlanApproval(toolUseId: string): PendingPlanApproval | undefined {
    const approval = this.pendingPlanApprovals.get(toolUseId);
    this.pendingPlanApprovals.delete(toolUseId);
    this.pendingPromptRequests.delete(toolUseId);
    this.onPendingChanged?.();
    return approval;
  }

  addPendingSkillApproval(toolUseId: string, approval: PendingSkillApproval): void {
    this.pendingSkillApprovals.set(toolUseId, approval);
    this.pendingPromptRequests.set(toolUseId, approval.request);
    this.onPendingChanged?.();
  }

  removePendingSkillApproval(toolUseId: string): PendingSkillApproval | undefined {
    const approval = this.pendingSkillApprovals.get(toolUseId);
    this.pendingSkillApprovals.delete(toolUseId);
    this.pendingPromptRequests.delete(toolUseId);
    this.onPendingChanged?.();
    return approval;
  }

  addPendingElicitation(elicitationId: string, elicitation: PendingElicitation): void {
    this.pendingElicitations.set(elicitationId, elicitation);
    this.pendingPromptRequests.set(elicitationId, elicitation.request);
    this.onPendingChanged?.();
  }

  removePendingElicitation(elicitationId: string): PendingElicitation | undefined {
    const elicitation = this.pendingElicitations.get(elicitationId);
    this.pendingElicitations.delete(elicitationId);
    this.pendingPromptRequests.delete(elicitationId);
    this.onPendingChanged?.();
    return elicitation;
  }

  addPendingSignIn(requestId: string, signIn: PendingSignIn): void {
    this.pendingSignIns.set(requestId, signIn);
    this.pendingPromptRequests.set(requestId, signIn.request);
    this.onPendingChanged?.();
  }

  removePendingSignIn(requestId: string): PendingSignIn | undefined {
    const signIn = this.pendingSignIns.get(requestId);
    if (!this.pendingSignIns.delete(requestId)) return undefined;
    this.pendingPromptRequests.delete(requestId);
    this.onPendingChanged?.();
    return signIn;
  }

  addPendingDesignVersion(promptId: string, prompt: PendingDesignVersion): void {
    this.pendingDesignVersions.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  removePendingDesignVersion(promptId: string): PendingDesignVersion | undefined {
    const prompt = this.pendingDesignVersions.get(promptId);
    if (!this.pendingDesignVersions.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  addPendingDesignApproval(promptId: string, prompt: PendingDesignApproval): void {
    this.pendingDesignApprovals.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  removePendingDesignApproval(promptId: string): PendingDesignApproval | undefined {
    const prompt = this.pendingDesignApprovals.get(promptId);
    if (!this.pendingDesignApprovals.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  addPendingThemeChange(promptId: string, prompt: PendingThemeChange): void {
    this.pendingThemeChanges.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  /** A card's new state, which a returning webview is shown; the raise order stays. */
  updatePendingThemeChange(promptId: string, request: PendingThemeChange['request']): void {
    const prompt = this.pendingThemeChanges.get(promptId);
    if (!prompt) return;
    prompt.request = request;
    this.pendingPromptRequests.set(promptId, request);
  }

  removePendingThemeChange(promptId: string): PendingThemeChange | undefined {
    const prompt = this.pendingThemeChanges.get(promptId);
    if (!this.pendingThemeChanges.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.devicePrompts.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  addPendingThemeScreenshot(promptId: string, prompt: PendingThemeScreenshot): void {
    this.pendingThemeScreenshots.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  removePendingThemeScreenshot(promptId: string): PendingThemeScreenshot | undefined {
    const prompt = this.pendingThemeScreenshots.get(promptId);
    if (!this.pendingThemeScreenshots.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.devicePrompts.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  addPendingThemeInstall(promptId: string, prompt: PendingThemeInstall): void {
    this.pendingThemeInstalls.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  /** A card's new preview, which a returning webview is shown; the raise order stays. */
  updatePendingThemeInstall(promptId: string, request: PendingThemeInstall['request']): void {
    const prompt = this.pendingThemeInstalls.get(promptId);
    if (!prompt) return;
    prompt.request = request;
    this.pendingPromptRequests.set(promptId, request);
  }

  removePendingThemeInstall(promptId: string): PendingThemeInstall | undefined {
    const prompt = this.pendingThemeInstalls.get(promptId);
    if (!this.pendingThemeInstalls.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.devicePrompts.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  addPendingArtifactAccess(promptId: string, prompt: PendingArtifactAccess): void {
    this.pendingArtifactAccess.set(promptId, prompt);
    this.pendingPromptRequests.set(promptId, prompt.request);
    this.onPendingChanged?.();
  }

  removePendingArtifactAccess(promptId: string): PendingArtifactAccess | undefined {
    const prompt = this.pendingArtifactAccess.get(promptId);
    if (!this.pendingArtifactAccess.delete(promptId)) return undefined;
    this.pendingPromptRequests.delete(promptId);
    this.onPendingChanged?.();
    return prompt;
  }

  clearAll(): void {
    // Teardown, not a user decision: the diagnostic keeps `userAnswered` absent, so the deny cannot be
    // mistaken for an unexplained "no" and end a turn that is already being torn down.
    const cleanupMap = <T extends { cleanup: () => void; resolve: (result: { approved: false; customMessage: string }) => void }>(
      map: Map<string, T>
    ) => {
      for (const [, pending] of map) {
        try {
          pending.cleanup();
          pending.resolve({ approved: false, customMessage: 'The session ended before this request was answered' });
        } catch {
          // Ignore cleanup errors to ensure all maps are processed
        }
      }
      map.clear();
    };

    cleanupMap(this.pendingApprovals);
    cleanupMap(this.pendingQuestions);
    cleanupMap(this.pendingForms);
    cleanupMap(this.pendingPlanApprovals);
    cleanupMap(this.pendingSkillApprovals);

    // An elicitation resolves with an action rather than an approval, so it cannot share cleanupMap.
    for (const [, pending] of this.pendingElicitations) {
      try {
        pending.cleanup();
        pending.resolve({ action: 'cancel' });
      } catch {
        // Ignore cleanup errors to ensure all maps are processed
      }
    }
    this.pendingElicitations.clear();

    const signIns = [...this.pendingSignIns.values()];
    this.pendingSignIns.clear();
    for (const signIn of signIns) signIn.cancel();
    const designVersions = [...this.pendingDesignVersions.values()];
    this.pendingDesignVersions.clear();
    for (const prompt of designVersions) {
      prompt.cleanup();
      prompt.resolve(undefined);
    }
    const designApprovals = [...this.pendingDesignApprovals];
    this.pendingDesignApprovals.clear();
    for (const [promptId, prompt] of designApprovals) {
      prompt.cleanup();
      this.postMessageToWebview?.({ type: 'designApprovalClosed', promptId });
      prompt.resolve(undefined);
    }
    // each card's close posts its own themeChangeClosed or themeInstallClosed and ends its tool's wait
    for (const prompt of [...this.pendingThemeChanges.values()]) prompt.close();
    for (const prompt of [...this.pendingThemeInstalls.values()]) prompt.close();
    const screenshots = [...this.pendingThemeScreenshots];
    this.pendingThemeScreenshots.clear();
    for (const [promptId, prompt] of screenshots) {
      prompt.cleanup();
      this.postMessageToWebview?.({ type: 'themeScreenshotClosed', promptId });
      prompt.resolve(undefined);
    }
    const accessPrompts = [...this.pendingArtifactAccess.values()];
    this.pendingArtifactAccess.clear();
    for (const prompt of accessPrompts) {
      prompt.cleanup();
      prompt.closed();
      prompt.resolve(undefined);
    }
    this.pendingPromptRequests.clear();
    this.devicePrompts.clear();

    this.autoApprovedSkills.clear();
    this.approvedImageModels.clear();
    this.onPendingChanged?.();
  }
}

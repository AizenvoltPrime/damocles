import type { DiffManager } from '../diff-manager';
import type { FileEditInput, FileWriteInput } from '../../../shared/types/content';
import type { ControlFilePrompt, PermissionDetail, PermissionUpdate, PromptApprover } from '../../../shared/types/permissions';
import type { LocalizedText } from '../../../shared/localized-text';
import { controlFileApprovedStatus } from '../../control-files';
import { registerAbortablePrompt, unaskedCheck, postApprovedUnasked, type PermissionState } from '../state';
import type { CanUseToolContext, PermissionResult, ApprovalResult, PostMessageFn, PermissionRequiredNotifier, SettledApproval, PendingApproval } from '../types';
import type { ExtensionToWebviewMessage } from '../../../shared/types/messages';
import { buildUserFileEditDenyResult, buildUserDenyResult, buildUnaskedDenyResult, buildAllowResult } from '../utils';
import { TOOL_WRITE, TOOL_GENERATE_IMAGE, SHELL_TOOLS, type ShellToolName } from '../../../shared/tool-names';
import { log } from '../../logger';
import { l } from '../../l10n';
import { visibleText } from '../../../shared/visible-text';
import { resolveToCwd } from '../../pi-session/tools/search-tools';

/**
 * Generate permission pattern suggestions in Claude Code CLI format.
 * Only generates suggestions for shell commands (e.g., `Bash(git:*)`, `PowerShell(Get-ChildItem:*)`).
 * Edit/Write tools use diff view approval instead of persistent rules.
 */
function generatePatternSuggestions(toolName: string, input: Record<string, unknown>): PermissionUpdate[] {
  if (!SHELL_TOOLS.has(toolName)) return [];

  const command = typeof input['command'] === 'string' ? input['command'] : '';
  const firstWord = command.split(/\s+/)[0] || '';
  if (!firstWord) return [];

  return [{
    type: 'addRules' as const,
    rules: [{ toolName, ruleContent: `${firstWord}:*` }],
    behavior: 'allow' as const,
    destination: 'localSettings' as const,
  }];
}

/** A control-file prompt's fields: the reason block, and the after-answer line that says the next change asks again. */
function controlFileFields(context: CanUseToolContext, shell: boolean): { controlFile?: ControlFilePrompt; approvedStatus?: LocalizedText } {
  return context.controlFile ? { controlFile: context.controlFile, approvedStatus: controlFileApprovedStatus(shell) } : {};
}

const UNASKED_DENY_DEFAULT = 'Damocles could not ask the user for approval, so this tool call was denied';
const ABORTED_BEFORE_ANSWER = 'The session was aborted before this approval was answered';
const MALFORMED_CONTROL_FILE_ANSWER = 'The answer to the approval prompt for this file was not a plain yes or no, so the call was blocked. Try the call again to ask once more.';

export class ApprovalManager {
  private state: PermissionState;
  private diffManager: DiffManager;
  private getPostMessage: () => PostMessageFn | null;
  private getNotifier: () => PermissionRequiredNotifier | null;

  constructor(
    state: PermissionState,
    diffManager: DiffManager,
    getPostMessage: () => PostMessageFn | null,
    getNotifier: () => PermissionRequiredNotifier | null = () => null
  ) {
    this.state = state;
    this.diffManager = diffManager;
    this.getPostMessage = getPostMessage;
    this.getNotifier = getNotifier;
  }

  async handleFilePermission(
    toolName: string,
    input: Record<string, unknown>,
    context: CanUseToolContext
  ): Promise<PermissionResult> {
    const typedInput = input as unknown as FileEditInput | FileWriteInput;
    const result = await this.requestFilePermissionFromWebview(toolName, typedInput, context);

    if (!result.approved) {
      return result.userAnswered
        ? buildUserFileEditDenyResult(result.customMessage, 'User rejected the file modification')
        : buildUnaskedDenyResult(result.customMessage, UNASKED_DENY_DEFAULT);
    }

    return {
      ...buildAllowResult(input),
      ...(result.updatedPermissions?.length ? { updatedPermissions: result.updatedPermissions } : {}),
    };
  }

  /**
   * An Edit or Write of a file a `Read` ask rule covers: a card naming the file, with no diff and no preview, so nothing reads
   * the file and no refusal reaches the model before the user answers. A yes runs the tool as it is.
   */
  async handleUnpreviewedFilePermission(
    toolName: string,
    input: Record<string, unknown>,
    context: CanUseToolContext
  ): Promise<PermissionResult> {
    const filePath = typeof input['file_path'] === 'string' ? input['file_path'] : '';
    const detail: PermissionDetail = {
      title: l('Change a file your Read rules ask about?'),
      subtitle: l('no preview of it is shown before you answer'),
      facts: [{ label: l('File'), value: visibleText(filePath) }],
      ...controlFileFields(context, false),
    };
    const result = await this.requestPermissionFromWebview(toolName, input, context, detail, {
      message: `Damocles is waiting for your approval to change ${filePath}`,
    });

    if (!result.approved) {
      return result.userAnswered
        ? buildUserFileEditDenyResult(result.customMessage, 'User rejected the file modification')
        : buildUnaskedDenyResult(result.customMessage, UNASKED_DENY_DEFAULT);
    }

    return buildAllowResult(input);
  }

  async handleShellPermission(
    toolName: ShellToolName,
    input: Record<string, unknown>,
    context: CanUseToolContext
  ): Promise<PermissionResult> {
    const command = typeof input['command'] === 'string' ? input['command'] : JSON.stringify(input);
    const suggestions = context.controlFile ? [] : generatePatternSuggestions(toolName, input);
    const result = await this.requestPermissionFromWebview(
      toolName,
      input,
      context,
      { command, ...(suggestions.length ? { suggestions } : {}), ...controlFileFields(context, true) },
      { message: `Damocles is waiting for your approval to run: ${command}`, command },
    );

    if (!result.approved) {
      return result.userAnswered
        ? buildUserDenyResult(result.customMessage, 'User rejected the shell command')
        : buildUnaskedDenyResult(result.customMessage, UNASKED_DENY_DEFAULT);
    }

    return {
      ...buildAllowResult(input),
      ...(result.updatedPermissions?.length ? { updatedPermissions: result.updatedPermissions } : {}),
    };
  }

  /**
   * The prompt for any other tool, such as a read an ask rule names: the tool and its input, no diff. A forge write's card
   * also carries its words and facts and option 2's project-scoped rule, which the gate resolved first.
   */
  async handleToolPermission(
    toolName: string,
    input: Record<string, unknown>,
    context: CanUseToolContext
  ): Promise<PermissionResult> {
    const { alwaysAllowLabel: _ruleOption, ...detail } = context.permissionDetail ?? {};
    const fields = context.controlFile
      ? { ...detail, ...controlFileFields(context, false) }
      : { ...context.permissionDetail, ...(context.suggestions?.length ? { suggestions: context.suggestions } : {}) };
    const result = await this.requestPermissionFromWebview(toolName, input, context, fields, {
      message: `Damocles is waiting for your approval to use ${toolName}`,
    });

    if (!result.approved) {
      return result.userAnswered
        ? buildUserDenyResult(result.customMessage, `User denied permission for ${toolName}`)
        : buildUnaskedDenyResult(result.customMessage, UNASKED_DENY_DEFAULT);
    }

    return {
      ...buildAllowResult(input),
      ...(result.updatedPermissions?.length ? { updatedPermissions: result.updatedPermissions } : {}),
    };
  }

  /**
   * GenerateImage's prompt: the path, the image prompt and the billed model, no diff (the image does not
   * exist until it is paid for). The request shows the raw `file_path` the model sent.
   */
  async handleImagePermission(
    input: Record<string, unknown>,
    context: CanUseToolContext,
    imageModel: string
  ): Promise<PermissionResult> {
    const result = await this.requestImagePermissionFromWebview(input, context, imageModel);

    if (!result.approved) {
      return result.userAnswered
        ? buildUserDenyResult(result.customMessage, 'User rejected the image generation')
        : buildUnaskedDenyResult(result.customMessage, UNASKED_DENY_DEFAULT);
    }

    // The tool runs with the model this prompt showed, even if the setting changes before it starts.
    this.state.approvedImageModels.set(context.toolUseID!, imageModel);
    return buildAllowResult(input);
  }

  private requestImagePermissionFromWebview(
    input: Record<string, unknown>,
    context: CanUseToolContext,
    imageModel: string
  ): Promise<ApprovalResult> {
    const postMessage = this.getPostMessage();
    if (!postMessage) {
      return Promise.resolve({ approved: false, customMessage: 'Cannot request permission: webview not available' });
    }

    const toolUseId = context.toolUseID;
    if (!toolUseId) {
      return Promise.resolve({ approved: false, customMessage: 'Cannot request permission: no tool use ID' });
    }

    // a theme image has no path: it goes into the theme and no file is written
    const filePath = typeof input['file_path'] === 'string' && input['file_path'] !== '' ? input['file_path'] : undefined;
    const prompt = typeof input['prompt'] === 'string' ? input['prompt'] : '';

    return new Promise<ApprovalResult>((resolve) => {
      const abortHandler = () => {
        log('[ApprovalManager] Abort signal on image approval: toolUseId=%s', toolUseId);
        this.state.removePendingApproval(toolUseId);
        this.getPostMessage()?.({
          type: 'permissionAutoResolved',
          toolUseId,
          ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
        });
        resolve({ approved: false, customMessage: ABORTED_BEFORE_ANSWER });
      };

      const cleanup = () => {
        context.signal.removeEventListener('abort', abortHandler);
      };

      const request: ExtensionToWebviewMessage = {
        type: 'requestPermission',
        toolUseId,
        toolName: TOOL_GENERATE_IMAGE,
        toolInput: input,
        ...(filePath !== undefined ? { filePath } : {}),
        prompt,
        imageModel,
        ...controlFileFields(context, false),
        owner: this.state.promptOwner(context.parentToolUseId),
        ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
      };

      registerAbortablePrompt({
        signal: context.signal,
        toolUseId,
        register: () => {
          this.state.addPendingApproval(toolUseId, {
            resolve,
            reject: () => resolve({ approved: false }),
            cleanup,
            request,
            workspacePath: this.state.workspacePath,
            ...unaskedCheck(context),
          });

          this.getNotifier()?.({
            toolName: TOOL_GENERATE_IMAGE,
            toolInput: input,
            message: filePath !== undefined ? `Damocles is waiting for your approval to generate an image at ${filePath}` : 'Damocles is waiting for your approval to generate an image for a theme',
            ...(filePath !== undefined ? { filePath } : {}),
            ...(context.parentToolUseId != null ? { parentToolUseId: context.parentToolUseId } : {}),
          });

          postMessage(request);
        },
        onAborted: abortHandler,
      });
    });
  }

  private async requestFilePermissionFromWebview(
    toolName: string,
    input: FileEditInput | FileWriteInput,
    context: CanUseToolContext
  ): Promise<ApprovalResult> {
    const postMessage = this.getPostMessage();
    if (!postMessage) {
      return { approved: false, customMessage: 'Cannot request permission: webview not available' };
    }

    const toolUseId = context.toolUseID;
    if (!toolUseId) {
      return { approved: false, customMessage: 'Cannot request permission: no tool use ID' };
    }

    const filePath = input.file_path;
    // the file the run writes: a relative path resolves against the session cwd, as the tools resolve it
    const absolutePath = resolveToCwd(filePath, this.state.sessionCwd());
    const editInput = input as FileEditInput;
    const diffInput = toolName === TOOL_WRITE
      ? { content: (input as FileWriteInput).content }
      : { old_string: editInput.old_string, new_string: editInput.new_string, ...(editInput.replace_all ? { replace_all: true } : {}) };

    const diffResult = await this.diffManager.prepareDiff(toolUseId, toolName, { path: filePath, absolute: absolutePath }, diffInput, context.signal);
    if ('refused' in diffResult) return { approved: false, customMessage: diffResult.refused };

    // An abort during the diff is answered by registerAbortablePrompt below, so no view opens for it.
    if (diffResult.originalContent !== undefined && diffResult.proposedContent !== undefined && !context.signal.aborted) {
      await this.diffManager.showDiffView(toolUseId, absolutePath, diffResult.originalContent, diffResult.proposedContent);
    }

    return new Promise<ApprovalResult>((resolve) => {
      const abortHandler = () => {
        log('[ApprovalManager] Abort signal on file approval: toolUseId=%s', toolUseId);
        this.diffManager.closeDiffView(toolUseId);
        this.state.removePendingApproval(toolUseId);
        this.getPostMessage()?.({
          type: 'permissionAutoResolved',
          toolUseId,
          ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
        });
        resolve({ approved: false, customMessage: ABORTED_BEFORE_ANSWER });
      };

      const cleanup = () => {
        context.signal.removeEventListener('abort', abortHandler);
      };

      const suggestions = context.controlFile ? [] : generatePatternSuggestions(toolName, input as unknown as Record<string, unknown>);
      const request: ExtensionToWebviewMessage = {
        type: 'requestPermission',
        toolUseId,
        toolName: toolName as 'Write' | 'Edit',
        toolInput: input as unknown as Record<string, unknown>,
        filePath: absolutePath,
        ...diffResult.patch,
        ...(diffResult.unsavedChanges ? { unsavedChanges: true as const } : {}),
        owner: this.state.promptOwner(context.parentToolUseId),
        ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
        ...(diffResult.editLineNumber !== undefined ? { editLineNumber: diffResult.editLineNumber } : {}),
        ...(suggestions.length ? { suggestions } : {}),
        ...controlFileFields(context, false),
      };

      registerAbortablePrompt({
        signal: context.signal,
        toolUseId,
        register: () => {
          this.state.addPendingApproval(toolUseId, {
            resolve,
            reject: () => resolve({ approved: false }),
            cleanup,
            request,
            diffId: toolUseId,
            workspacePath: this.state.workspacePath,
            ...unaskedCheck(context),
          });

          this.getNotifier()?.({
            toolName,
            toolInput: input as unknown as Record<string, unknown>,
            message: `Damocles is waiting for your approval to ${toolName === TOOL_WRITE ? 'create' : 'edit'} ${absolutePath}`,
            filePath: absolutePath,
            ...(context.parentToolUseId != null ? { parentToolUseId: context.parentToolUseId } : {}),
          });

          postMessage(request);
        },
        onAborted: abortHandler,
      });
    });
  }

  private async requestPermissionFromWebview(
    toolName: string,
    input: Record<string, unknown>,
    context: CanUseToolContext,
    fields: { command?: string; suggestions?: PermissionUpdate[] } & PermissionDetail,
    notice: { message: string; command?: string }
  ): Promise<ApprovalResult> {
    const postMessage = this.getPostMessage();

    if (!postMessage) {
      return { approved: false, customMessage: 'Cannot request permission: webview not available' };
    }

    const toolUseId = context.toolUseID;
    if (!toolUseId) {
      return { approved: false, customMessage: 'Cannot request permission: no tool use ID' };
    }

    return new Promise<ApprovalResult>((resolve) => {
      const abortHandler = () => {
        log('[ApprovalManager] Abort signal on %s approval: toolUseId=%s', toolName, toolUseId);
        this.state.removePendingApproval(toolUseId);
        this.getPostMessage()?.({
          type: 'permissionAutoResolved',
          toolUseId,
          ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
        });
        resolve({ approved: false, customMessage: ABORTED_BEFORE_ANSWER });
      };

      const cleanup = () => {
        context.signal.removeEventListener('abort', abortHandler);
      };

      const request: ExtensionToWebviewMessage = {
        type: 'requestPermission',
        toolUseId,
        toolName,
        toolInput: input,
        ...fields,
        owner: this.state.promptOwner(context.parentToolUseId),
        ...(context.parentToolUseId !== undefined ? { parentToolUseId: context.parentToolUseId } : {}),
      };

      registerAbortablePrompt({
        signal: context.signal,
        toolUseId,
        register: () => {
          this.state.addPendingApproval(toolUseId, {
            resolve,
            reject: () => resolve({ approved: false }),
            cleanup,
            request,
            workspacePath: this.state.workspacePath,
            ...unaskedCheck(context),
          });

          this.getNotifier()?.({
            toolName,
            toolInput: input,
            ...notice,
            ...(context.parentToolUseId != null ? { parentToolUseId: context.parentToolUseId } : {}),
          });

          postMessage(request);
        },
        onAborted: abortHandler,
      });
    });
  }

  async resolveApproval(
    toolUseId: string,
    approved: boolean,
    options?: { customMessage?: string; updatedPermissions?: PermissionUpdate[] }
  ): Promise<SettledApproval | null> {
    const pending = this.state.removePendingApproval(toolUseId);
    if (!pending) {
      return null;
    }

    // The renderer is not trusted to offer only Yes and No: a control-file answer carrying a rule or a mode is a policy block,
    // never the user's rejection, since the prompt offered no such answer.
    if (pending.controlFile) {
      if ((options?.updatedPermissions?.length ?? 0) > 0) {
        log('[ApprovalManager] a control-file answer for %s carried a rule or mode change, applied as a block', toolUseId);
        await this.settle(toolUseId, pending, { approved: false, customMessage: MALFORMED_CONTROL_FILE_ANSWER });
        return { workspacePath: pending.workspacePath, savesRules: false };
      }
      await this.settle(toolUseId, pending, {
        approved,
        userAnswered: true,
        ...(options?.customMessage !== undefined ? { customMessage: options.customMessage } : {}),
      });
      return { workspacePath: pending.workspacePath, savesRules: false };
    }

    await this.settle(toolUseId, pending, {
      approved,
      userAnswered: true,
      ...(options?.customMessage !== undefined ? { customMessage: options.customMessage } : {}),
      ...(options?.updatedPermissions?.length ? { updatedPermissions: options.updatedPermissions } : {}),
    });
    return { workspacePath: pending.workspacePath, savesRules: true };
  }

  /** Settle an open prompt the gate now blocks (a control-file write once plan mode is on) as that unasked block. */
  async settleBlocked(toolUseId: string, reason: string): Promise<void> {
    const pending = this.state.removePendingApproval(toolUseId);
    if (!pending) {
      return;
    }
    this.getPostMessage()?.({
      type: 'permissionAutoResolved',
      toolUseId,
      ...(pending.parentToolUseId !== undefined ? { parentToolUseId: pending.parentToolUseId } : {}),
    });
    await this.settle(toolUseId, pending, { approved: false, customMessage: reason });
  }

  /** Approve an open prompt that `approvedBy` no longer asks about, exactly as the user's yes would. */
  async approveUnasked(toolUseId: string, approvedBy: PromptApprover): Promise<void> {
    const pending = this.state.removePendingApproval(toolUseId);
    if (!pending) {
      return;
    }
    postApprovedUnasked(this.getPostMessage(), toolUseId, pending, approvedBy);
    await this.settle(toolUseId, pending, { approved: true });
  }

  private async settle(toolUseId: string, pending: PendingApproval, result: ApprovalResult): Promise<void> {
    try {
      // A tab the user already closed rejects here, and the awaiting tool call must not hang on it.
      if (pending.diffId) {
        await this.diffManager.closeDiffView(pending.diffId);
      }
    } catch (err) {
      log('[ApprovalManager] closing the diff view for %s failed: %O', toolUseId, err);
    } finally {
      pending.cleanup();
      pending.resolve(result);
    }
  }
}

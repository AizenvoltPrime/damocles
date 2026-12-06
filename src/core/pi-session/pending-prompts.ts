import * as path from 'path';
import { parsePatch } from 'diff';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import type { PendingPromptOwner, PromptOwner } from '../../shared/types/permissions';
import { TOOL_EDIT, TOOL_GENERATE_IMAGE, TOOL_WRITE, isShellTool } from '../../shared/tool-names';
import type { PendingPrompt, RaisedPrompt, RaisedRequest } from './session-state';
import { AGENT_NAME_MAX_CHARS, agentLabel } from './extension-ui-context';
import { oneLine } from './untrusted-text';
import { resolveToCwd } from './tools/search-tools';
import { l, verbatim } from '../l10n';
import type { LocalizedText } from '../../shared/localized-text';
import { log } from '../logger';

/** The longest each untrusted part of a summary may be (a path, a command's first line, a name, a question); a longer one ends in an ellipsis. */
export const PROMPT_SUMMARY_MAX_CHARS = 160;

/** Who a prompt's `parentToolUseId` names: a member of the running team, or a subagent by its `Agent` call. */
export interface PromptOwners {
  teamMember(agentId: string): { teamId: string; teamTitle: string; agentName: string } | null;
  subagentOfToolCall(toolCallId: string): string | undefined;
}

/**
 * The owner of a prompt raised with `parentToolUseId`, stated on its message. A team agent's prompts reach
 * the panel's handler with its agent id as `parentToolUseId`, a subagent's with its `Agent` call id;
 * anything else is the chat's own.
 */
export function promptOwnerOf(parentToolUseId: string | null | undefined, owners: PromptOwners): PromptOwner {
  if (!parentToolUseId) return { kind: 'main' };
  const member = owners.teamMember(parentToolUseId);
  if (member) {
    const teamTitle = oneLine(member.teamTitle, AGENT_NAME_MAX_CHARS);
    const agentName = agentLabel(member.agentName);
    return { kind: 'team', teamId: member.teamId, agentId: parentToolUseId, ...(teamTitle ? { teamTitle } : {}), ...(agentName ? { agentName } : {}) };
  }
  const agentId = owners.subagentOfToolCall(parentToolUseId);
  return agentId !== undefined ? { kind: 'subagent', agentId } : { kind: 'main' };
}

/** The file the tool resolves, relative to the chat folder when it lies inside it, else as an absolute path. */
function displayPath(filePath: string, cwd: string): string {
  const absolute = resolveToCwd(filePath, cwd);
  const relative = path.relative(cwd, absolute);
  const outside = !relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
  return outside ? absolute : relative;
}

/** "+7 −2" from a unified diff, or undefined when it changes no line. */
function patchCounts(patch: string): string | undefined {
  let added = 0;
  let removed = 0;
  for (const file of parsePatch(patch)) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) removed++;
      }
    }
  }
  const parts = [added > 0 ? `+${added}` : '', removed > 0 ? `−${removed}` : ''].filter(Boolean);
  return parts.length > 0 ? parts.join(' ') : undefined;
}

function lineCount(content: string): number {
  if (!content) return 0;
  const lines = content.split('\n');
  return content.endsWith('\n') ? lines.length - 1 : lines.length;
}

type PermissionRequest = Extract<ExtensionToWebviewMessage, { type: 'requestPermission' }>;

/** What an approval asks, or undefined when the file or command it acts on is missing. */
function approvalSummary(request: PermissionRequest, cwd: string): LocalizedText | undefined {
  const input = request.toolInput;
  const file = request.filePath?.trim() ? oneLine(displayPath(request.filePath, cwd), PROMPT_SUMMARY_MAX_CHARS) : undefined;
  if (request.toolName === TOOL_EDIT || request.toolName === TOOL_WRITE) {
    if (file === undefined) return undefined;
    const content = input['content'];
    if (request.toolName === TOOL_WRITE && request.patch === undefined && request.patchOmitted === undefined) {
      return l('create {0} ({1})', file, `+${lineCount(typeof content === 'string' ? content : '')}`);
    }
    const counts = request.patch !== undefined ? patchCounts(request.patch) : undefined;
    return counts ? l('edit {0} ({1})', file, counts) : l('edit {0}', file);
  }
  if (isShellTool(request.toolName)) {
    const command = request.command ?? (typeof input['command'] === 'string' ? input['command'] : '');
    const firstLine = command.split(/\r?\n/).map((line) => line.trim()).find((line) => line !== '');
    return firstLine === undefined ? undefined : l('run `{0}`', oneLine(firstLine, PROMPT_SUMMARY_MAX_CHARS) ?? '');
  }
  if (request.toolName === TOOL_GENERATE_IMAGE) {
    // only a theme's image is asked for with no path
    if (request.filePath === undefined) return l('generate an image for a theme');
    return file === undefined ? undefined : l('generate image {0}', file);
  }
  return l('use {0}', oneLine(request.toolName, PROMPT_SUMMARY_MAX_CHARS) ?? '');
}

// a summary's own words are one line, so only the untrusted text in it is flattened and capped
const asked = (text: string): LocalizedText | undefined => {
  const line = oneLine(text, PROMPT_SUMMARY_MAX_CHARS);
  return line === undefined ? undefined : verbatim(line);
};

/** One line naming what the prompt asks, or undefined when it names nothing (a plan, an untitled form). */
function summaryOf(request: RaisedRequest, cwd: string): LocalizedText | undefined {
  switch (request.type) {
    case 'requestPermission':
      return approvalSummary(request, cwd);
    case 'requestSkillApproval': {
      const skill = oneLine(request.skillName, PROMPT_SUMMARY_MAX_CHARS);
      return skill === undefined ? undefined : l('use skill {0}', skill);
    }
    case 'requestQuestion':
      return asked(request.questions[0]?.question ?? '');
    case 'requestForm':
      return asked(request.form.title ?? '');
    case 'requestElicitation':
      return asked(request.message);
    case 'extensionUiRequest':
      return asked(request.title);
    case 'requestDesignApproval':
      return request.hasParent ? l('send the design to its main chat') : l('make a version of the design');
    case 'requestThemeChange': {
      if (request.action === 'schedule') return l('change the theme schedule');
      if (request.action === 'undo') return l('undo its theme change');
      const name = request.themeName === undefined ? undefined : oneLine(request.themeName, PROMPT_SUMMARY_MAX_CHARS);
      return name === undefined ? l('change the theme') : l('change the theme to {0}', name);
    }
    case 'requestThemeScreenshot': {
      const draft = request.draft === undefined ? undefined : oneLine(request.draft.name, PROMPT_SUMMARY_MAX_CHARS);
      return draft === undefined ? l('send a screenshot of the window') : l('send a screenshot of the window with the draft {0}', draft);
    }
    case 'requestThemeInstall': {
      const name = oneLine(request.preview.about.name, PROMPT_SUMMARY_MAX_CHARS);
      return name === undefined ? l('install a theme') : l('install the theme {0}', name);
    }
    case 'artifactAccessRequest': {
      const title = oneLine(request.title, PROMPT_SUMMARY_MAX_CHARS) ?? '';
      return request.access.kind === 'tool' ? l('let the artifact {0} use the tool {1}', title, oneLine(request.access.name, PROMPT_SUMMARY_MAX_CHARS) ?? '') : l('let the artifact {0} ask the model', title);
    }
    default:
      return undefined;
  }
}

/** A host dialog carries its own attribution; a permission prompt states its owner; an MCP elicitation names no agent. */
function ownerOf(request: RaisedRequest): PromptOwner {
  if (request.type === 'extensionUiRequest') {
    const agentName = request.agentName !== undefined ? agentLabel(request.agentName) : undefined;
    if (request.teamId !== undefined && request.agentId !== undefined) return { kind: 'team', teamId: request.teamId, agentId: request.agentId, ...(agentName ? { agentName } : {}) };
    return request.agentId !== undefined ? { kind: 'subagent', agentId: request.agentId } : { kind: 'main' };
  }
  return 'owner' in request ? request.owner : { kind: 'main' };
}

/** Each raised prompt with its owner, as the session state names them to the webview. */
export function pendingPromptOwners(raised: readonly RaisedPrompt[]): PendingPromptOwner[] {
  return raised.map(({ id, request }) => ({ id, owner: ownerOf(request) }));
}

/** The prompt's summary, or none when building it throws: a display-only summary must never break the state publisher. */
function guardedSummaryOf(id: string, request: RaisedRequest, cwd: string): LocalizedText | undefined {
  try {
    return summaryOf(request, cwd);
  } catch (err) {
    // Only the error's name: its message can quote the prompt (jsdiff names the patch line it rejects).
    log('[pending-prompts] no summary for %s %s: %s', request.type, id, err instanceof Error ? err.name : typeof err);
    return undefined;
  }
}

/**
 * Describes the raised prompts: each with the agent that raised it and a one-line summary for a
 * notification. The summaries hold file paths, commands and model text, so they are never logged. A
 * prompt is summarized again only when its request object changes (a theme card's update replaces it),
 * and its entry is dropped on the first call it is no longer raised in.
 */
export function pendingPromptDescriber(cwd: string): (raised: readonly RaisedPrompt[]) => PendingPrompt[] {
  const summaries = new Map<string, { readonly request: RaisedRequest; readonly summary: LocalizedText | undefined }>();
  return (raised) => {
    const live = new Set(raised.map((prompt) => prompt.id));
    for (const id of summaries.keys()) if (!live.has(id)) summaries.delete(id);
    return raised.map(({ id, kind, request }) => {
      let cached = summaries.get(id);
      if (cached?.request !== request) {
        cached = { request, summary: guardedSummaryOf(id, request, cwd) };
        summaries.set(id, cached);
      }
      const { summary } = cached;
      return { id, kind, owner: ownerOf(request), ...(summary !== undefined ? { summary } : {}) };
    });
  };
}

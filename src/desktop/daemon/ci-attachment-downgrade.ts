// An older desktop app opens chats on a newer daemon (docs/invariants.md "Remote daemon and wire"), and its webview has no CI
// chip: a client whose attach did not list attachments.ci gets each CI chip as terminal output named by its CI.
import type { CiAttachmentInfo } from '../../shared/types/chat-attachment';
import type { TerminalAttachmentInfo } from '../../shared/types/terminal-attachment';

// the webview messages that carry attachment chips, and the field each carries them in
const CHIP_FIELDS: Readonly<Record<string, string>> = { terminalAttachmentsUpdate: 'attachments', userMessage: 'terminalAttachments', userReplay: 'terminalAttachments' };

const isCi = (info: unknown): info is CiAttachmentInfo => typeof info === 'object' && info !== null && (info as { kind?: unknown }).kind === 'ci';

// Server data only (its provider's name, server, number, job and state), so the label needs no language.
function asTerminal(info: CiAttachmentInfo): TerminalAttachmentInfo {
  const pipeline = info.pipelineNumber > 0 ? `${info.serverName} #${info.pipelineNumber}` : info.serverName;
  const name = [`${info.provider === 'github' ? 'GitHub' : 'GitLab'} CI`, pipeline, ...(info.job !== undefined ? [info.job] : []), info.state].join(' · ');
  return { id: info.id, kind: 'terminal', source: 'command', commandLine: name, exitCode: null, terminalTitle: info.serverName, lineCount: info.lineCount, omittedLines: info.omittedLines, preview: info.preview };
}

/** A panel post as a client without attachments.ci gets it: its CI chips as terminal output, everything else as core sent it. */
export function chipsForOlderClient<P extends { readonly type: string; readonly json: string }>(post: P): P {
  const field = CHIP_FIELDS[post.type];
  if (field === undefined) return post;
  const message = JSON.parse(post.json) as Record<string, unknown>;
  const chips = message[field];
  if (!Array.isArray(chips) || !chips.some(isCi)) return post;
  return { ...post, json: JSON.stringify({ ...message, [field]: chips.map((info: unknown) => (isCi(info) ? asTerminal(info) : info)) }) };
}

import { authorityKeyOfProject } from '../../../shared/project-location';
import { CI_ATTACHMENT_FEATURE, type ChatAttachmentInput } from '../../../shared/types/chat-attachment';
import type { CoreClient } from '../core-client';

export interface CiChatGateDeps {
  // the FEATURES the authority's daemon listed; undefined while it has no connection
  readonly features: (authority: string) => readonly string[] | undefined;
  readonly hostName: (authority: string) => string;
  readonly t: (message: string, ...args: string[]) => string;
}

/** The core an add reaches, judged by the features its own connection negotiated (CoreClient.takesCiAttachments). */
export interface AttachmentCore {
  readonly authority: string;
  readonly client: Pick<CoreClient, 'takesCiAttachments'>;
}

const olderCore = (deps: CiChatGateDeps, authority: string): string =>
  deps.t('{0} runs an older Damocles that cannot take CI in a chat. Update Damocles there to add CI to its chats.', deps.hostName(authority));

/**
 * Why a chat on authority cannot take a CI attachment, as a menu shows it: its daemon's core predates attachments.ci. This
 * computer's core always takes one; a host not connected yet answers undefined, and the add checks the core it reaches.
 */
export function ciChatRefusal(deps: CiChatGateDeps, authority: string): string | undefined {
  if (authority === 'local') return undefined;
  const features = deps.features(authority);
  if (features === undefined || features.includes(CI_ATTACHMENT_FEATURE)) return undefined;
  return olderCore(deps, authority);
}

/** Add to Chat's reason in a CI menu: for the selected chat's host, else for the project's, where Add to Chat opens a new chat. */
export function ciMenuRefusal(deps: CiChatGateDeps, selectedChatAuthority: string | undefined, projectKey: string): string | undefined {
  return ciChatRefusal(deps, selectedChatAuthority ?? authorityKeyOfProject(projectKey));
}

/** The add's own check, on the core that takes the attachment: CI needs a core whose connection listed attachments.ci. */
export function attachmentRefusal(deps: CiChatGateDeps, attachment: Pick<ChatAttachmentInput, 'kind'>, core: AttachmentCore): string | undefined {
  return attachment.kind === 'ci' && !core.client.takesCiAttachments ? olderCore(deps, core.authority) : undefined;
}

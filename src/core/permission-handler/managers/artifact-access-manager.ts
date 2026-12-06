// A page's access prompt (docs/artifacts.md "Page actions"): main shows it as the artifact tab's bar, and only the user's
// answer settles it. No mode, YOLO, rule or hook answers it: none of them reads `pendingArtifactAccess`.
import { randomUUID } from 'node:crypto';
import type { ArtifactAsk } from '../../../shared/types/artifacts';
import { registerAbortablePrompt, type PermissionState } from '../state';

/**
 * What the prompt asks: access `access` for artifact `artifactId`, shown as `title`; for a tool, the host a GitHub or GitLab
 * read reads and whether a settings ask rule asks on every call (`ArtifactToolAsk`).
 */
export type ArtifactAccessAsk = { readonly artifactId: string; readonly title: string } & ArtifactAsk;

/** Tells main the prompt opened (so its tab shows the bar) and closed (answered, aborted or dropped). */
export interface ArtifactAccessAnnounce {
  readonly opened: (promptId: string, ask: ArtifactAccessAsk) => void;
  readonly closed: (promptId: string) => void;
}

/**
 * The user's answer. The prompt has left the pending state; main is told it closed only through `closed`, which the caller runs
 * once it recorded the answer, since main reads the grants when told.
 */
export interface ArtifactAccessAnswer {
  readonly allowed: boolean;
  readonly closed: () => void;
}

export class ArtifactAccessManager {
  private readonly state: PermissionState;

  constructor(state: PermissionState) {
    this.state = state;
  }

  /**
   * Raises the prompt until the user answers, or `signal` aborts or the chat drops its prompts, which announce the close at once
   * and resolve undefined.
   */
  requestAccess(ask: ArtifactAccessAsk, announce: ArtifactAccessAnnounce, signal: AbortSignal): Promise<ArtifactAccessAnswer | undefined> {
    const promptId = `artifactaccess-${randomUUID()}`;
    return new Promise<ArtifactAccessAnswer | undefined>((resolve) => {
      const onAborted = (): void => {
        if (this.state.removePendingArtifactAccess(promptId)) announce.closed(promptId);
        resolve(undefined);
      };
      registerAbortablePrompt({
        signal,
        toolUseId: promptId,
        register: () => {
          this.state.addPendingArtifactAccess(promptId, {
            resolve,
            cleanup: () => signal.removeEventListener('abort', onAborted),
            closed: () => announce.closed(promptId),
            request: { type: 'artifactAccessRequest', artifactId: ask.artifactId, title: ask.title, access: ask.access },
          });
          announce.opened(promptId, ask);
        },
        onAborted,
      });
    });
  }

  /** The user's answer from the artifact tab; false, changing nothing, when the prompt is no longer open. */
  resolveAccess(promptId: string, allowed: boolean): boolean {
    const pending = this.state.removePendingArtifactAccess(promptId);
    if (!pending) return false;
    pending.cleanup();
    pending.resolve({ allowed, closed: pending.closed });
    return true;
  }
}

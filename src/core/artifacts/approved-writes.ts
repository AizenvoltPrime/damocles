// The artifact file each Write, Edit or GenerateImage the gate lets run writes, by session id and tool call id: the gate records it from the
// target it placed (`writeTargetOf`), ImportAsset from the file it wrote, and the session's artifacts take it when the call ends,
// so no session listener reads a path.
import { promises as fs } from 'node:fs';

export interface ApprovedArtifactWrite {
  /** Where the call writes on this computer's drives. */
  readonly target: string;
  readonly file: { readonly artifactId: string; readonly relPath: string };
  /** The file was there when the gate let the call run, so the write replaces it. */
  readonly existed: boolean;
}

// a provider may reuse call ids across sessions
const approved = new Map<string, Map<string, ApprovedArtifactWrite>>();

/**
 * Records call `toolCallId` of session `sessionId`, which the gate lets run, when `file` names the artifact file `target` is.
 * `existed`: whether the file was there before the call wrote it, for a call recorded once it wrote (ImportAsset).
 */
export async function recordApprovedWrite(sessionId: string, toolCallId: string, target: string, file: ApprovedArtifactWrite['file'] | undefined, existed?: boolean): Promise<void> {
  if (file === undefined) return;
  existed ??= await fs.stat(target).then(() => true, () => false);
  let session = approved.get(sessionId);
  if (session === undefined) approved.set(sessionId, (session = new Map()));
  session.set(toolCallId, { target, file, existed });
}

/** The approved write of a call that ended, which leaves the record. */
export function takeApprovedWrite(sessionId: string, toolCallId: string): ApprovedArtifactWrite | undefined {
  const session = approved.get(sessionId);
  const write = session?.get(toolCallId);
  session?.delete(toolCallId);
  if (session?.size === 0) approved.delete(sessionId);
  return write;
}

/** Drops every record of a session no longer tracked, such as one of a call pi never ran. */
export function clearApprovedWrites(sessionId: string): void {
  approved.delete(sessionId);
}

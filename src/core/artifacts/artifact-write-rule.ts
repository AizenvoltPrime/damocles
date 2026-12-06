// One writer per artifact file, and who may write which artifact, applied by the gate to every chat's write tool in every mode,
// YOLO included, before any PreToolUse hook's force-allow (docs/invariants.md "Artifacts").
import { promises as fs, type Dirent } from 'node:fs';
import { l } from '../l10n';
import type { LocalizedText } from '../../shared/localized-text';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { DAMOCLES_ARTIFACTS_DIR } from '../paths';
import { placedReads } from '../mapped-drives';
import type { WriteTarget } from '../pi-session/write-target';
import { readArtifactMeta } from './artifact-meta';
import { agentArtifactFileOf, artifactFolderOf, chatArtifactsFolderOf, isInArtifactsFolder, MAX_ARTIFACTS_PER_CHAT } from './artifact-paths';

/** What the gate knows of a chat that may write artifacts, read per call. */
export interface ArtifactScope {
  /** The top-level chat's session id: its own artifacts' folder; a subagent or team member writes its parent's. */
  readonly chatId: string;
  /** `folderKey` of the chat's project folder (a worktree chat's project), which another chat's artifact's meta.json must name. */
  readonly projectKey: string;
}

/** A chat that writes no artifact, and why. */
export interface ArtifactRefusal {
  readonly refused: LocalizedText;
}

/** The artifact scope of the gate: a chat's own, why it writes none, or undefined when no chat answers (it writes none). */
export type ArtifactGateScope = ArtifactScope | ArtifactRefusal;

const NO_ARTIFACTS = l('This chat writes no artifacts.');

/** How long a new artifact the rule let start counts toward its chat's cap before its folder is on disk. */
const RESERVATION_MS = 2 * 60_000;
// new artifacts the rule let start, by id, until when they count, so concurrent first writes cannot pass the cap together
const reserved = new Map<string, number>();

/**
 * Whether chat `chatId` may start new artifact `artifactId` under the cap, reserving it when it may. Its folder's artifacts and the
 * reservations are counted, checked and reserved after the last await, so concurrent first writes see each other.
 */
export async function reserveNew(chatId: string, artifactId: string): Promise<boolean> {
  let entries: Dirent[] = [];
  try {
    entries = await fs.readdir(chatArtifactsFolderOf(chatId), { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = entry.isDirectory() ? pageFolderId(chatId, entry.name) : undefined;
    if (id !== undefined) ids.add(id);
  }
  const now = Date.now();
  for (const [id, until] of reserved) {
    if (until <= now) reserved.delete(id);
    else if (parsePageFolderId(id)?.chatId === chatId) ids.add(id);
  }
  if (!ids.has(artifactId) && ids.size >= MAX_ARTIFACTS_PER_CHAT) return false;
  reserved.set(artifactId, now + RESERVATION_MS);
  return true;
}

async function exists(folder: string): Promise<boolean> {
  try {
    await fs.lstat(folder);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Why a write tool's call is refused under the artifact rule, or undefined when the rule allows it or it is no artifact write.
 * Below the artifacts folder a write tool writes only `index.html` and `assets/**` of one artifact (`agentArtifactFileOf`), of
 * its chat's own folder or of an artifact whose meta.json names the chat's project. A new artifact goes only in the chat's own
 * folder, at most MAX_ARTIFACTS_PER_CHAT of them. A read-only agent and a chat without a scope (a design chat, VS Code, the setting
 * off) write nothing there. `call` is the call's target (`writeTargetOf`).
 */
export async function artifactWriteBlock(call: WriteTarget, scope: ArtifactGateScope | undefined, readOnlyAgent: boolean): Promise<LocalizedText | undefined> {
  const { written: target, local: resolved } = call;
  const placed = await placedReads().settle((queries) => (isInArtifactsFolder(resolved, queries) ? { file: agentArtifactFileOf(resolved, queries) } : undefined));
  if (placed === undefined) return undefined;
  if (scope === undefined) return l('{0} is in the artifacts folder, {1}. {2}', target, DAMOCLES_ARTIFACTS_DIR, NO_ARTIFACTS);
  if ('refused' in scope) return l('{0} is in the artifacts folder, {1}. {2}', target, DAMOCLES_ARTIFACTS_DIR, scope.refused);
  if (readOnlyAgent) return l('You are a read-only agent, so you write no artifact files.');
  const { file } = placed;
  if (!file) {
    return l('{0} is in the artifacts folder, {1}, whose files Damocles writes. A write tool may write only index.html and files below assets/ (at most 4 folders deep) of an artifact folder there, <chat id>/<name>/, with no link and no other hard link.', target, DAMOCLES_ARTIFACTS_DIR);
  }
  const { chatId, name } = parsePageFolderId(file.artifactId)!;
  const folder = artifactFolderOf(file.artifactId);
  if (chatId === scope.chatId) {
    if (await exists(folder)) return undefined;
    return (await reserveNew(chatId, file.artifactId))
      ? undefined
      : l('This chat already has {0} artifacts, the most one chat may have, so {1} cannot start a new one. Change an existing artifact instead.', MAX_ARTIFACTS_PER_CHAT, name);
  }
  const meta = await readArtifactMeta(folder);
  if (meta.kind !== 'meta') {
    return l('{0} is in another chat\'s artifact folder. A new artifact goes in this chat\'s own folder, {1}.', target, chatArtifactsFolderOf(scope.chatId));
  }
  return meta.meta.project.key === scope.projectKey ? undefined : l('{0} belongs to an artifact of another project, which this chat may not change.', target);
}

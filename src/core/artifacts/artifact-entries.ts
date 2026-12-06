// The hidden entries that name the artifacts a chat knows besides its turns' (docs/artifacts.md "The chat"): the ones the user
// attached, and the copies a fork made. A fork's file holds its parent's entries, so ids are read through the fork entries.
import { isSafeAgentPathId } from '../../shared/agent-path-id';
import { pageFolderId, parsePageFolderId } from '../../shared/page-folder-id';
import { isArtifactId } from '../../shared/types/artifacts';
import { ARTIFACT_TURN_ENTRY, artifactTurnOf } from './artifact-turns';

export const ARTIFACT_ATTACHED_ENTRY = 'damocles.artifact-attached';
export const ARTIFACTS_FORKED_ENTRY = 'damocles.artifacts-forked';

/** The artifacts a user message carried as attachments. */
export interface ArtifactAttachedData {
  readonly userEntryId: string;
  readonly artifactIds: readonly string[];
}

/** The artifacts of chat `fromChatId` a fork copied into its own folder under the same names. */
export interface ArtifactsForkedData {
  readonly fromChatId: string;
  readonly names: readonly string[];
}

const MAX_IDS = 256;
const MAX_ID_CHARS = 128;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function artifactAttachedOf(data: unknown): ArtifactAttachedData | undefined {
  if (!isRecord(data)) return undefined;
  const { userEntryId, artifactIds } = data;
  if (typeof userEntryId !== 'string' || userEntryId === '' || userEntryId.length > MAX_ID_CHARS) return undefined;
  return Array.isArray(artifactIds) && artifactIds.length <= MAX_IDS && artifactIds.every(isArtifactId) ? { userEntryId, artifactIds } : undefined;
}

export function artifactsForkedOf(data: unknown): ArtifactsForkedData | undefined {
  if (!isRecord(data)) return undefined;
  const { fromChatId, names } = data;
  if (typeof fromChatId !== 'string' || !isSafeAgentPathId(fromChatId) || !Array.isArray(names) || names.length > MAX_IDS) return undefined;
  return names.every((name) => typeof name === 'string' && pageFolderId(fromChatId, name) !== undefined) ? { fromChatId, names: names as string[] } : undefined;
}

/** The artifact ids one entry names: a turn's rows, an attachment's ids; none for any other entry. */
function namedIds(customType: string, data: unknown): readonly string[] {
  if (customType === ARTIFACT_TURN_ENTRY) return artifactTurnOf(data)?.artifacts.map((row) => row.artifactId) ?? [];
  if (customType === ARTIFACT_ATTACHED_ENTRY) return artifactAttachedOf(data)?.artifactIds ?? [];
  return [];
}

/**
 * The artifacts `branch` created, edited or attached, and the copies its forks made, in branch order, each once. A fork entry
 * sits where its chat's own entries begin: the ids of `fromChatId` it names stand, from there on, for the copies in the folder of
 * the chat that wrote it, which the next fork entry names as its `fromChatId`, or which is `ownChatId` after the last one.
 */
export function touchedArtifactIds(branch: readonly unknown[], ownChatId: string): string[] {
  // a null chat is the chat whose entries come next, known only at the next fork entry or the branch's end
  const touched: { chatId: string | null; readonly name: string }[] = [];
  for (const entry of branch) {
    if (!isRecord(entry) || entry['type'] !== 'custom' || typeof entry['customType'] !== 'string') continue;
    const { customType, data } = entry as { customType: string; data: unknown };
    for (const artifactId of namedIds(customType, data)) {
      const parsed = parsePageFolderId(artifactId);
      if (parsed) touched.push({ chatId: parsed.chatId, name: parsed.name });
    }
    const forked = customType === ARTIFACTS_FORKED_ENTRY ? artifactsForkedOf(data) : undefined;
    if (!forked) continue;
    const names = new Set(forked.names);
    for (const item of touched) {
      if (item.chatId === null) item.chatId = forked.fromChatId;
      if (item.chatId === forked.fromChatId && names.has(item.name)) item.chatId = null;
    }
    for (const name of names) touched.push({ chatId: null, name });
  }
  return [...new Set(touched.flatMap(({ chatId, name }) => pageFolderId(chatId ?? ownChatId, name) ?? []))];
}

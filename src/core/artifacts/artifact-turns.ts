// The hidden `damocles.artifact-turn` entry: what one run did to artifacts and the versions it recorded, written when the run
// ends, so a reload rebuilds each card's `artifact` metadata and the prompt list knows the artifacts the chat changed
// (docs/artifacts.md "The chat").
import { isArtifactId, MAX_ARTIFACT_TITLE_CHARS, type ArtifactToolMeta } from '../../shared/types/artifacts';

export const ARTIFACT_TURN_ENTRY = 'damocles.artifact-turn';

/** What one run did to one artifact: its version after the run, whether it created its index.html, and the agent files it added and removed. */
export interface ArtifactTurnRow {
  readonly artifactId: string;
  readonly version?: number;
  readonly created: boolean;
  readonly added: readonly string[];
  readonly removed: readonly string[];
}

/** The card metadata of one Write or Edit of the turn. */
export interface ArtifactTurnTool {
  readonly toolCallId: string;
  readonly artifact: ArtifactToolMeta;
}

export interface ArtifactTurnData {
  /** The user message whose run made the changes. */
  readonly userEntryId: string;
  readonly artifacts: readonly ArtifactTurnRow[];
  readonly tools: readonly ArtifactTurnTool[];
}

/** At most this many artifact rows, and as many tools, an entry holds; a longer list fails the whole entry. */
export const MAX_ARTIFACT_TURN_ROWS = 256;
/** At most this many paths a row's `added` and `removed` each hold. */
export const MAX_ARTIFACT_TURN_PATHS = 256;
const MAX_ID_CHARS = 128;
const MAX_PATH_CHARS = 4096;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const isVersion = (value: unknown): value is number | undefined => value === undefined || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 1);
const isPathList = (value: unknown): value is string[] => Array.isArray(value) && value.length <= MAX_ARTIFACT_TURN_PATHS && value.every((item) => isText(item, MAX_PATH_CHARS));

function rowOf(value: unknown): ArtifactTurnRow | undefined {
  if (!isRecord(value)) return undefined;
  const { artifactId, version, created, added, removed } = value;
  if (!isArtifactId(artifactId) || !isVersion(version) || typeof created !== 'boolean' || !isPathList(added) || !isPathList(removed)) return undefined;
  return { artifactId, ...(version !== undefined ? { version } : {}), created, added, removed };
}

function toolOf(value: unknown): ArtifactTurnTool | undefined {
  if (!isRecord(value) || !isText(value['toolCallId'], MAX_ID_CHARS) || !isRecord(value['artifact'])) return undefined;
  const { artifactId, title, relPath, bytes, created, version, imported } = value['artifact'];
  if (!isArtifactId(artifactId) || typeof title !== 'string' || title.length > MAX_ARTIFACT_TITLE_CHARS || !isText(relPath, MAX_PATH_CHARS)) return undefined;
  if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes < 0 || typeof created !== 'boolean' || !isVersion(version)) return undefined;
  return { toolCallId: value['toolCallId'], artifact: { artifactId, title, relPath, bytes, created, ...(version !== undefined ? { version } : {}), ...(imported === true ? { imported } : {}) } };
}

/** An entry's data, or undefined when it does not parse whole. */
export function artifactTurnOf(data: unknown): ArtifactTurnData | undefined {
  if (!isRecord(data) || !isText(data['userEntryId'], MAX_ID_CHARS)) return undefined;
  const { artifacts, tools } = data;
  if (!Array.isArray(artifacts) || artifacts.length > MAX_ARTIFACT_TURN_ROWS || !Array.isArray(tools) || tools.length > MAX_ARTIFACT_TURN_ROWS) return undefined;
  const rows = artifacts.map(rowOf);
  const metas = tools.map(toolOf);
  if (rows.some((row) => row === undefined) || metas.some((tool) => tool === undefined)) return undefined;
  return { userEntryId: data['userEntryId'], artifacts: rows as ArtifactTurnRow[], tools: metas as ArtifactTurnTool[] };
}

/** Every `damocles.artifact-turn` entry on `branch` that parses, in branch order. */
export function artifactTurnsOnBranch(branch: readonly unknown[]): ArtifactTurnData[] {
  return branch.flatMap((entry) => {
    if (!isRecord(entry) || entry['type'] !== 'custom' || entry['customType'] !== ARTIFACT_TURN_ENTRY) return [];
    const turn = artifactTurnOf(entry['data']);
    return turn ? [turn] : [];
  });
}

/** Each Write or Edit card's `artifact` metadata the branch's turns recorded, by tool call id. */
export function artifactToolMetaOnBranch(branch: readonly unknown[]): Map<string, ArtifactToolMeta> {
  return new Map(artifactTurnsOnBranch(branch).flatMap((turn) => turn.tools.map((tool) => [tool.toolCallId, tool.artifact] as const)));
}

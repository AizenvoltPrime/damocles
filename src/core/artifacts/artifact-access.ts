// A page's access (docs/artifacts.md "Page actions", "Live data"): the grants meta.json keeps, and the host chat's note of each answer.
import type { ArtifactAccess, ArtifactAccessNote } from '../../shared/types/artifacts';
import { isArtifactId, isArtifactToolName, MAX_ARTIFACT_TITLE_CHARS, sameAccess } from '../../shared/types/artifacts';
import type { ExtensionToWebviewMessage } from '../../shared/types/messages';
import { MAX_BUNDLE_TOOLS } from '../../shared/types/bundles';
import { boundedVisible } from '../../shared/visible-text';

/** The host chat's hidden entry of an answer to a page's access prompt: `{artifactId, title, kind, tool?, allowed}`. */
export const ARTIFACT_ACCESS_ENTRY = 'damocles.artifact-access';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** One access as meta.json or an entry holds it, rebuilt from its known fields; undefined when it is none this version knows. */
function accessOf(value: unknown): ArtifactAccess | undefined {
  if (!isRecord(value)) return undefined;
  if (value['kind'] === 'model') return { kind: 'model' };
  if (value['kind'] !== 'tool' || !isArtifactToolName(value['name'])) return undefined;
  const server = value['server'];
  if (server === undefined) return { kind: 'tool', name: value['name'] };
  return isArtifactToolName(server) ? { kind: 'tool', name: value['name'], server } : undefined;
}

/** The access meta.json's `grants` hold, each once, at most MAX_BUNDLE_TOOLS; an entry this version does not know is left out. */
export function accessGrantsOf(grants: readonly unknown[]): ArtifactAccess[] {
  const kept: ArtifactAccess[] = [];
  for (const grant of grants) {
    const access = accessOf(grant);
    if (access !== undefined && !kept.some((other) => sameAccess(other, access))) kept.push(access);
    if (kept.length >= MAX_BUNDLE_TOOLS) break;
  }
  return kept;
}

/** Whether `grants` holds `access`. */
export function holdsAccess(grants: readonly unknown[], access: ArtifactAccess): boolean {
  return accessGrantsOf(grants).some((grant) => sameAccess(grant, access));
}

/** `grants` with `access` added once, while fewer than MAX_BUNDLE_TOOLS are kept. */
export function withAccess(grants: readonly unknown[], access: ArtifactAccess): readonly unknown[] {
  return holdsAccess(grants, access) || accessGrantsOf(grants).length >= MAX_BUNDLE_TOOLS ? grants : [...grants, access];
}

/** The entry's data for `note`. */
export function artifactAccessEntryData(note: ArtifactAccessNote): Record<string, unknown> {
  const { access } = note;
  const tool = access.kind === 'tool' ? { tool: { name: access.name, ...(access.server !== undefined ? { server: access.server } : {}) } } : {};
  return { artifactId: note.artifactId, title: note.title, kind: access.kind, ...tool, allowed: note.allowed };
}

/** An entry's note, rebuilt from its known fields within the bounds; undefined when it is not one. */
export function artifactAccessNoteOf(value: unknown): ArtifactAccessNote | undefined {
  if (!isRecord(value) || !isArtifactId(value['artifactId']) || typeof value['title'] !== 'string' || typeof value['allowed'] !== 'boolean') return undefined;
  const tool = value['tool'];
  const access = value['kind'] === 'tool' ? accessOf(isRecord(tool) ? { ...tool, kind: 'tool' } : undefined) : value['kind'] === 'model' ? accessOf(value) : undefined;
  if (access === undefined) return undefined;
  return { artifactId: value['artifactId'], title: boundedVisible(value['title'], MAX_ARTIFACT_TITLE_CHARS), access, allowed: value['allowed'] };
}

/** The webview message of an access entry on the branch; undefined for any other entry. */
export function artifactAccessMessage(entry: unknown, replayed: boolean): Extract<ExtensionToWebviewMessage, { type: 'artifactAccess' }> | undefined {
  if (!isRecord(entry) || entry['type'] !== 'custom' || entry['customType'] !== ARTIFACT_ACCESS_ENTRY || typeof entry['id'] !== 'string') return undefined;
  const note = artifactAccessNoteOf(entry['data']);
  return note ? { type: 'artifactAccess', entryId: entry['id'], note, ...(replayed ? { replayed: true as const } : {}) } : undefined;
}

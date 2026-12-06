import type { ArtifactToolMeta } from '@shared/types/artifacts';

/** The `artifact` a Write or Edit card's metadata carries, when it carries a well-formed one. */
export function artifactMetaOf(metadata: Record<string, unknown> | undefined): ArtifactToolMeta | undefined {
  const value = metadata?.['artifact'];
  if (typeof value !== 'object' || value === null) return undefined;
  const { artifactId, title, relPath, bytes, created, version, imported } = value as Record<string, unknown>;
  if (typeof artifactId !== 'string' || typeof title !== 'string' || typeof relPath !== 'string' || typeof bytes !== 'number' || typeof created !== 'boolean') return undefined;
  // a version that is no whole number from 1 is dropped, and the card shows none
  const recorded = typeof version === 'number' && Number.isSafeInteger(version) && version >= 1 ? { version } : {};
  return { artifactId, title, relPath, bytes, created, ...recorded, ...(imported === true ? { imported: true } : {}) };
}

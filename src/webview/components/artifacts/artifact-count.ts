import type { ArtifactList } from '@shared/types/artifacts';

/** The Artifacts button's count; a cut listing holds only the newest rows, so its count is a floor ("<n>+"). */
export function artifactCount(list: ArtifactList): string {
  return `${list.rows.length}${list.truncated ? '+' : ''}`;
}

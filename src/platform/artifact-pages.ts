import type { ArtifactCheckResult, ArtifactRender, ArtifactRenderRequest, ArtifactStateSnapshot } from '../shared/artifact-check';

/** Artifact pages' tabs, which only the desktop app shows (docs/artifacts.md); a daemon's core reaches them through its client. */
export interface ArtifactPagesHost {
  /** Opens or shows the tab of artifact `artifactId` beside chat `panelId`; no client showing the chat opens none. */
  open(panelId: string, artifactId: string): Promise<void>;
  /** A file of watched artifact `artifactId` changed, or its index.html or folder is gone (`removed`), so its tabs reload. */
  changed(event: { readonly artifactId: string; readonly removed?: true }): void;
  /** Opens or shows the gallery tab of chat `panelId`'s project; rejects when no client showing the chat opened it. */
  openGallery(panelId: string): Promise<void>;
  /** Artifact `artifactId`'s latest version is now `version`, after a version was recorded, restored or pruned. */
  versionsChanged(event: { readonly artifactId: string; readonly version: number }): void;
  /**
   * Artifact `artifactId` of chat `panelId` loaded in an app's design renderer, its page reading `state` read-only: its console
   * errors and kept violations, parsed as hostile, and its thumbnail. Rejects with ARTIFACT_CHECK_CLIENT_ABSENT's text while no
   * attached app loads artifacts.
   */
  check(panelId: string, artifactId: string, state: ArtifactStateSnapshot, signal: AbortSignal): Promise<ArtifactCheckResult>;
  /** The top frame of artifact `artifactId` at one width, its page reading `state`, a JPEG sized for the model; rejects as `check` does with no app. */
  render(panelId: string, artifactId: string, request: ArtifactRenderRequest, state: ArtifactStateSnapshot, signal: AbortSignal): Promise<ArtifactRender>;
}

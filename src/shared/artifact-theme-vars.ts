// The theme variables every artifact page gets (docs/artifacts.md), each with the palette token main takes its value from.
import type { TokenName } from './themes/tokens';

export type ArtifactThemeVar = `--damocles-${string}`;

export const ARTIFACT_THEME_VARS: ReadonlyArray<readonly [ArtifactThemeVar, TokenName]> = [
  ['--damocles-bg', '--d-bg'],
  ['--damocles-panel', '--d-panel'],
  ['--damocles-card', '--d-card'],
  ['--damocles-border', '--d-border'],
  ['--damocles-code', '--d-code'],
  ['--damocles-text', '--d-text'],
  ['--damocles-muted', '--d-muted'],
  ['--damocles-accent', '--d-accent'],
  ['--damocles-on-accent', '--d-on-accent'],
  ['--damocles-success', '--d-success'],
  ['--damocles-warning', '--d-warning'],
  ['--damocles-danger', '--d-danger'],
  ['--damocles-info', '--d-info'],
  ['--damocles-font', '--d-font'],
  ['--damocles-mono', '--d-mono'],
  ['--damocles-font-size', '--d-font-size'],
  ['--damocles-mono-size', '--d-mono-size'],
];

export const ARTIFACT_THEME_VAR_NAMES: readonly ArtifactThemeVar[] = ARTIFACT_THEME_VARS.map(([name]) => name);

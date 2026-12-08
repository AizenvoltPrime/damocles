// The end-of-turn check of artifact pages and their screenshots (docs/artifacts.md "End-of-turn check"): what core asks the
// design renderer through main, and the bounds main's hostile parse, core's wire parser and the transcript notice share.
import { MAX_CONSOLE_ERRORS, RUN_TIMEOUT_MS } from './design-render';
import type { LocalizedText } from './localized-text';
import { isArtifactId, MAX_ARTIFACT_TITLE_CHARS } from './types/artifacts';
import type { DesignRenderMedia } from './types/design';
import { boundedVisible } from './visible-text';

export { MAX_CONSOLE_ERRORS };

/** The FEATURES name of artifacts.check, artifacts.render and artifacts.fixWithAgent. */
export const ARTIFACTS_CHECK_FEATURE = 'artifacts.check';

/** The FEATURES name of the saved state artifacts.check and artifacts.render carry; an app without it reads the state itself. */
export const ARTIFACTS_STATE_SNAPSHOT_FEATURE = 'artifacts.stateSnapshot';

/**
 * An artifact's saved state as its core holds it, pending changes included: `[key, json][]`, distinct keys, at most
 * MAX_STATE_KEYS of them and STATE_QUOTA_BYTES (`stateEntryBytes` summed) together.
 */
export type ArtifactStateSnapshot = readonly (readonly [key: string, json: string])[];

/** The exact refusal of artifacts.check and artifacts.render while no attached app lists ARTIFACTS_CHECK_FEATURE. */
export const ARTIFACT_CHECK_CLIENT_ABSENT = 'No Damocles app is attached to load this artifact.';

/** A console line's characters, after `visibleText`. */
export const MAX_CONSOLE_LINE_CHARS = 500;

export const MAX_AXE_VIOLATIONS = 20;
export const AXE_RULE_ID: RegExp = /^[a-z0-9-]{1,64}$/;
/** A violation's help text's characters, after `visibleText`. */
export const MAX_AXE_HELP_CHARS = 200;
export const MAX_AXE_SELECTORS = 5;
export const MAX_AXE_SELECTOR_CHARS = 200;
/** The axe-core impacts a check keeps; moderate and minor are dropped. */
export const KEPT_AXE_IMPACTS = ['serious', 'critical'] as const;
/** The axe-core rule tags a check runs. */
export const AXE_RULE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] as const;

/** Checks that run in one run of a chat, clean or failed. */
export const ARTIFACT_CHECK_ROUNDS = 2;
/** Artifacts one boundary checks; the rest wait for the next. */
export const MAX_CHECKED_ARTIFACTS = 4;
/** main aborts a page's check this long after its load started and answers `timedOut`. */
export const ARTIFACT_CHECK_PAGE_MS = 15_000;
/**
 * Core waits this long for main's answer on one page: main's run bound, which holds the design renderer's start, the page's
 * window and ARTIFACT_CHECK_PAGE_MS, plus a grace for the state snapshot and the channel. A page answered later is not checked.
 */
export const ARTIFACT_CHECK_WAIT_MS: number = RUN_TIMEOUT_MS + 5_000;
/** A loaded page settles this long before its errors are read and it is scanned. */
export const ARTIFACT_CHECK_SETTLE_MS = 2_000;

/** Widths one ArtifactScreenshot call renders, each MIN_RENDER_WIDTH to MAX_RENDER_WIDTH (design-render.ts). */
export const MAX_SCREENSHOT_WIDTHS = 4;

export interface ArtifactViolation {
  /** Matches AXE_RULE_ID. */
  readonly id: string;
  readonly impact: (typeof KEPT_AXE_IMPACTS)[number];
  /** One line, at most MAX_AXE_HELP_CHARS. */
  readonly help: string;
  /** At most MAX_AXE_SELECTORS, each at most MAX_AXE_SELECTOR_CHARS. */
  readonly selectors: readonly string[];
}

/** `artifacts.check`'s answer: the page's console errors, uncaught exceptions and scheme 404s, and its kept violations. */
export interface ArtifactCheckResult {
  /** At most MAX_CONSOLE_ERRORS lines of MAX_CONSOLE_LINE_CHARS. */
  readonly errors: readonly string[];
  /** At most MAX_AXE_VIOLATIONS. */
  readonly violations: readonly ArtifactViolation[];
  /** The page did not finish within ARTIFACT_CHECK_PAGE_MS; what it logged until then is kept. */
  readonly timedOut?: true;
  /** A JPEG of at most 480 × 300 px and MAX_ARTIFACT_THUMBNAIL_BYTES, which core stores as the artifact's thumbnail. */
  readonly thumbnail?: Uint8Array;
}

/** One page of a check notice. */
export interface ArtifactCheckPage {
  readonly artifactId: string;
  /** One line, at most MAX_ARTIFACT_TITLE_CHARS. */
  readonly title: string;
  readonly errors: readonly string[];
  readonly violations: readonly ArtifactViolation[];
  readonly timedOut?: true;
}

/** The transcript notice of one check; the webview renders it from these fields alone. */
export interface ArtifactCheckNote {
  /** 1-based: the check of this run it was, or for a skipped one the check it would have been. */
  readonly round: number;
  /** ARTIFACT_CHECK_ROUNDS. */
  readonly rounds: number;
  /** At most MAX_CHECKED_ARTIFACTS. */
  readonly pages: readonly ArtifactCheckPage[];
  /** No check ran: no attached app loads artifacts (a remote chat with none attached, or none listing ARTIFACTS_CHECK_FEATURE). */
  readonly skipped?: 'noClient';
}

/** `artifacts.render`'s request beside the chat and artifact: one width, sized and encoded as a JPEG for the model. */
export interface ArtifactRenderRequest {
  /** MIN_RENDER_WIDTH to MAX_RENDER_WIDTH CSS px. */
  readonly width: number;
  readonly media: DesignRenderMedia;
  /** The image's longest side in device px, at most MAX_RENDER_IMAGE_SIDE. */
  readonly maxSide: number;
  /** JPEG quality, 1 to 100. */
  readonly quality: number;
  readonly maxBytes?: number;
}

/** `artifacts.render`'s answer: the top RENDER_FRAME_HEIGHT CSS px of the settled page, a JPEG. */
export interface ArtifactRender {
  readonly image: Uint8Array;
  readonly cssWidth: number;
  /** 1 to RENDER_FRAME_HEIGHT. */
  readonly cssHeight: number;
  readonly contentHeight: number;
}

/** ArtifactScreenshot's result `details`, which its card reads; its images are the result's, one per width in this order. */
export interface ArtifactScreenshotDetails {
  readonly artifactId: string;
  readonly title: string;
  /** The artifact's latest version when it was rendered; absent before its first. */
  readonly version?: number;
  readonly widths: readonly { readonly width: number; readonly cssHeight: number; readonly contentHeight: number }[];
}

/** `artifacts.fixWithAgent`'s answer: sent as the chat's own prompt, put in its composer (an imported page), or refused. */
export type ArtifactFixAnswer = { readonly sent: 'prompt' | 'composer' } | { readonly refused: LocalizedText };

/** OpenArtifact's result `details`. */
export interface OpenArtifactDetails {
  readonly artifactId: string;
  readonly title: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

type ScreenshotWidth = ArtifactScreenshotDetails['widths'][number];

const widthOf = (entry: unknown): ScreenshotWidth | undefined =>
  (isRecord(entry) && isCount(entry['width']) && isCount(entry['cssHeight']) && isCount(entry['contentHeight'])
    ? { width: entry['width'], cssHeight: entry['cssHeight'], contentHeight: entry['contentHeight'] }
    : undefined);

/** A tool result's `details` as ArtifactScreenshot wrote it, rebuilt from its known fields within the bounds, else undefined. */
export function parseArtifactScreenshotDetails(value: unknown): ArtifactScreenshotDetails | undefined {
  const opened = parseOpenArtifactDetails(value);
  if (!opened || !isRecord(value) || !Array.isArray(value['widths']) || value['widths'].length > MAX_SCREENSHOT_WIDTHS) return undefined;
  const version = value['version'];
  if (version !== undefined && !isCount(version)) return undefined;
  const widths = value['widths'].map(widthOf);
  if (widths.some((width) => width === undefined)) return undefined;
  return { ...opened, ...(version !== undefined ? { version } : {}), widths: widths as ScreenshotWidth[] };
}

/** A tool result's `details` as OpenArtifact wrote it, rebuilt from its known fields within the bounds, else undefined. */
export function parseOpenArtifactDetails(value: unknown): OpenArtifactDetails | undefined {
  if (!isRecord(value) || !isArtifactId(value['artifactId']) || typeof value['title'] !== 'string') return undefined;
  return { artifactId: value['artifactId'], title: boundedVisible(value['title'], MAX_ARTIFACT_TITLE_CHARS) };
}

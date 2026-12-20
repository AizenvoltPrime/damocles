// Artifact bundles and standalone pages: the export and import wire's shapes and bounds (docs/artifacts.md "Export and import").
import type { LocalizedText } from '../localized-text';
import type { LookKind, TokenName } from '../themes/tokens';

/** The FEATURES name of the transfer and import messages (`bundles.*`). */
export const BUNDLES_FEATURE = 'bundles';
/** The FEATURES name of `artifacts.exportStart`. */
export const ARTIFACTS_BUNDLES_FEATURE = 'artifacts.bundles';
/** The FEATURES name of `design.versions`, `design.exportStart` and the design bundle's import summary. */
export const DESIGN_BUNDLES_FEATURE = 'design.bundles';

/** Each `bundles.chunk` and `bundles.importChunk` carries at most this many bytes. */
export const BUNDLE_CHUNK_BYTES: number = 8 * 1024 * 1024;
/** The largest bundle written or read. */
export const MAX_BUNDLE_BYTES: number = 100 * 1024 * 1024;
/** The largest standalone page written. */
export const MAX_STANDALONE_HTML_BYTES: number = 32 * 1024 * 1024;
/** A core drops a transfer or import nobody touched for this long. */
export const BUNDLE_TRANSFER_IDLE_MS: number = 10 * 60 * 1000;
/** A core holds at most this many exports and this many imports; a new one past either drops the one touched longest ago. */
export const MAX_HELD_EXPORTS = 4;
export const MAX_HELD_IMPORTS = 2;
/** A bundle's tools list keeps at most this many tools, each name and server at most MAX_BUNDLE_TOOL_NAME_CHARS. */
export const MAX_BUNDLE_TOOLS = 32;
export const MAX_BUNDLE_TOOL_NAME_CHARS = 128;
/** The longest file name an import records in meta.json's `imported.file`. */
export const MAX_BUNDLE_FILE_NAME_CHARS = 255;

export const ARTIFACT_BUNDLE_EXTENSION = '.damocles-artifact';
export const DESIGN_BUNDLE_EXTENSION = '.damocles-design';
/** A design bundle's title on the wire is at most this long, and its version list at most this many versions. */
export const MAX_DESIGN_BUNDLE_TITLE_CHARS = 200;
export const MAX_DESIGN_BUNDLE_VERSIONS = 4096;

/** A transfer or import id: 16 random bytes as lowercase hex. */
export const isTransferId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);

/** The bundle kind a file's name says it holds, by its extension in any case; undefined for a file no import reads. */
export function bundleKindOfFile(fileName: string): 'artifact' | 'design' | undefined {
  const lower = fileName.toLowerCase();
  if (lower.endsWith(ARTIFACT_BUNDLE_EXTENSION)) return 'artifact';
  return lower.endsWith(DESIGN_BUNDLE_EXTENSION) ? 'design' : undefined;
}

/** A tool a page uses, which asks for approval again after an import; grants never travel. */
export type BundleTool = { readonly kind: 'model' } | { readonly kind: 'tool'; readonly name: string; readonly server?: string };

export type ArtifactExportFormat = 'bundle' | 'html';

/** The window's look for a standalone page: the palette tokens the `--damocles-*` variables read, each in its strict format. */
export interface ArtifactExportLook {
  readonly kind: LookKind;
  readonly palette: Readonly<Partial<Record<TokenName, string>>>;
}

/** `artifacts.exportStart`'s answer; undefined when the chat may not open the artifact or it is gone. */
export type ArtifactExportStart = { readonly transferId: string; readonly size: number; readonly fileName: string } | { readonly refused: LocalizedText } | undefined;

export interface ArtifactBundleSummary {
  readonly kind: 'artifact';
  readonly title: string;
  readonly versions: number;
  /** The bundle file's bytes. */
  readonly size: number;
  /** ms since the epoch. */
  readonly exportedAt: number;
  /** The Damocles version that wrote the bundle. */
  readonly appVersion: string;
  readonly includesState: boolean;
  /** At most MAX_BUNDLE_TOOLS; empty reads "Uses no tools". */
  readonly tools: readonly BundleTool[];
  /** The importing chat's id, whose folder the artifact lands in. */
  readonly chatId: string;
  /** The landing folder's name, `<slug cut to 55>-<8 random hex>`, kept for the commit. */
  readonly name: string;
  /** The landing folder on the chat's machine, for display only. */
  readonly folder: string;
}

/** The FEATURES name of `design.exportPages`, its progress event and the page facts of `design.versions`. */
export const DESIGN_EXPORT_PAGES_FEATURE = 'design.exportPages';
/** The largest pages zip written. */
export const MAX_PAGES_ZIP_BYTES: number = MAX_BUNDLE_BYTES;
/** An HTML export holds at most this many screens, and this many pages with their states. */
export const MAX_EXPORT_SCREENS = 64;
export const MAX_EXPORT_PAGES = 2048;
/** A version's sizes: design.md's checked widths (at most 16) and its primary width. */
export const MAX_EXPORT_SIZES = 17;
/** At most this many of a screen's declared states other than default export, its first ones. */
export const MAX_EXPORT_STATES = 31;
export const MAX_EXPORT_SCREEN_ID_CHARS = 512;
/** A PNG or PDF export renders at most this many pages, each a screen at one size in one state. */
export const MAX_EXPORT_UNITS = 1024;
/** One PNG of an export, and a PNG export's zip, which is written without ZIP64. */
export const MAX_EXPORT_PNG_BYTES: number = 128 * 1024 * 1024;
export const MAX_PNG_ZIP_BYTES: number = 2 * 1024 * 1024 * 1024;
/** One page of a PDF export as Chromium prints it, and the merged PDF. */
export const MAX_EXPORT_PAGE_PDF_BYTES: number = 64 * 1024 * 1024;
export const MAX_MERGED_PDF_BYTES: number = 256 * 1024 * 1024;

/** A screen as the export dialog lists it: its states other than default, each a page of its own when included. */
export interface DesignVersionScreen {
  /** Names the screen's file and facts, so one id is one title and one set of states; a key of `DesignVersionPages.screens`. */
  readonly id: string;
  /** The screen file's name without `.html`, which its exported page keeps. */
  readonly stem: string;
  readonly title: string;
  readonly states: readonly string[];
}

/** The pages a version exports: its screens' ids in design order, its sizes ascending, and the width of its primary size. */
export interface DesignVersionPages {
  readonly screens: readonly string[];
  /** name: the breakpoint the width is, `base` for 390, or empty for a width no breakpoint names. */
  readonly sizes: readonly { readonly name: string; readonly width: number }[];
  readonly mainSize: number;
}

/** A version of a design in the export dialog: exportable with its size and counts, or not, with why. */
export type DesignVersionChoice =
  | {
      readonly version: number;
      readonly finishedAt: number;
      /** The raw bytes of the files the bundle carries at that version, references and feedback left out. */
      readonly size: number;
      readonly decisions: number;
      readonly screens: number;
      /** The bytes of that version's references/ and feedback/ files, which "Include reference images and markup feedback" adds. */
      readonly referencesSize: number;
      /** That version's reference images and markup notes. */
      readonly references: number;
      readonly feedback: number;
      /** feature design.exportPages: absent when its pages cannot be read, so it exports as a bundle only. */
      readonly pages?: DesignVersionPages;
    }
  | { readonly version: number; readonly finishedAt: number; readonly unavailable: LocalizedText };

/** `design.versions`' answer. */
export interface DesignVersionList {
  /** The design's title, as the export toast names it. */
  readonly title: string;
  /** Ascending, the latest last. */
  readonly versions: readonly DesignVersionChoice[];
  /** feature design.exportPages: every screen the versions' pages name, once. */
  readonly screens?: readonly DesignVersionScreen[];
}

/**
 * `design.exportPages.progress`: pages built of `total`; page: the title of the screen built last. Every client with the
 * feature receives it, and only the main that generated `exportId` follows it.
 */
export interface DesignPagesProgress {
  readonly exportId: string;
  readonly built: number;
  readonly total: number;
  readonly page?: string;
}

export interface DesignBundleSummary {
  readonly kind: 'design';
  readonly title: string;
  /** The exported version N, after which the import's next version is numbered. */
  readonly version: number;
  /** v1 to vN as the bundle carries them; `finishedAt` in ms since the epoch. */
  readonly versions: readonly { readonly version: number; readonly finishedAt: number }[];
  /** The decisions the design chat starts with. */
  readonly decisions: number;
  /** The screens of the exported version. */
  readonly screens: number;
  /** The bundle file's bytes. */
  readonly size: number;
  /** ms since the epoch. */
  readonly exportedAt: number;
  /** The Damocles version that wrote the bundle. */
  readonly appVersion: string;
  readonly includesReferences: boolean;
  /** The importing chat's id, which the design chat is nested under. */
  readonly chatId: string;
  /** The landing folder's name, `<slug>-i<8 random hex>`, kept for the commit. */
  readonly name: string;
  /** The landing folder on the chat's machine, for display only. */
  readonly folder: string;
}

/** A bundle of a format newer than this Damocles reads. */
export interface NewerBundleSummary {
  readonly kind: 'newer';
  readonly schemaVersion: number;
  readonly supported: number;
  readonly appVersion?: string;
}

export interface BadBundleSummary {
  readonly kind: 'bad';
  readonly cause: LocalizedText;
}

/** `bundles.importPrepare`'s answer. */
export type ArtifactImportSummary = ArtifactBundleSummary | NewerBundleSummary | BadBundleSummary;
/** `design.importPrepare`'s answer. */
export type DesignImportSummary = DesignBundleSummary | NewerBundleSummary | BadBundleSummary;
/** An import's summary, of either kind. */
export type BundleSummary = ArtifactImportSummary | DesignBundleSummary;

export type BundleImportStart = { readonly importId: string } | { readonly refused: LocalizedText };

/** `bundles.importCommit`'s answer; undefined when the import is unknown, expired or was prepared for another chat. */
export type ArtifactImportCommit = { readonly artifactId: string; readonly title: string } | { readonly refused: LocalizedText } | undefined;
/** `design.importCommit`'s answer: the imported design, whose design chat core opened; undefined as for an artifact. */
export type DesignImportCommit = { readonly designId: string; readonly title: string } | { readonly refused: LocalizedText } | undefined;
/** An import's commit, of either kind. */
export type BundleImportCommit = ArtifactImportCommit | DesignImportCommit;

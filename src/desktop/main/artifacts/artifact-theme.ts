// The theme an artifact page gets: the --damocles-* variables and the theme's and the app's fonts at the reserved path
// (docs/artifacts.md). Built only from palette values in their strict token format, never from a theme's custom CSS.
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { ARTIFACT_THEME_VARS } from '../../../shared/artifact-theme-vars';
import { FONT_MIME, quoteFamily, type BundledFont } from '../../../shared/themes/fonts';
import type { ArtifactExportLook } from '../../../shared/types/bundles';
import { isValidTokenValue, type LookKind, type ThemePalette } from '../../../shared/themes/tokens';
import { DESKTOP_FONT_FILES } from '../desktop-fonts';

// The theme's and the app's font files, by content, below a page's origin: no agent file sits here, since agent files are
// index.html and assets/ only.
export const FONT_PATH_PREFIX = '_damocles/theme/fonts/';

/** What a page takes from the look the window shows. */
export interface PageLook {
  readonly kind: LookKind;
  readonly palette: ThemePalette;
  // the theme's bundled fonts, each named by its blob's SHA-256
  readonly fonts: readonly BundledFont[];
}

/** One of the app's own font files, by the SHA-256 of its bytes. */
export interface AppFontFile {
  readonly sha256: string;
  readonly family: string;
  readonly unicodeRange: string;
  readonly file: string;
}

const EXT_OF_MIME: ReadonlyMap<string, string> = new Map(Object.entries(FONT_MIME).map(([ext, mime]) => [mime, ext]));
const CSS_FORMAT: Readonly<Record<string, string>> = { woff2: 'woff2', woff: 'woff', ttf: 'truetype', otf: 'opentype' };
const SHA256 = /^[0-9a-f]{64}$/;

const fontUrl = (sha256: string, ext: string): string => `/${FONT_PATH_PREFIX}${sha256}.${ext}`;

/**
 * The page sheet: an @font-face per app font and theme font served at the reserved path, then `:root` with `color-scheme` and
 * every --damocles-* variable. Throws when a palette value is outside its token's strict format (the check `paletteCss` makes),
 * since these values reach CSS text.
 */
export function artifactThemeCss(look: PageLook, appFonts: readonly AppFontFile[]): string {
  const declarations = ARTIFACT_THEME_VARS.map(([name, token]) => {
    const value = look.palette[token];
    if (value === undefined || !isValidTokenValue(token, value)) throw new Error(`${token}: ${JSON.stringify(value)} is not a valid token value`);
    return `${name}: ${value};`;
  });
  const faces = [
    ...appFonts.map((font) => `@font-face { font-family: ${quoteFamily(font.family)}; font-style: normal; font-display: swap; font-weight: 100 900; src: url(${fontUrl(font.sha256, 'woff2')}) format('woff2-variations'); unicode-range: ${font.unicodeRange}; }`),
    ...look.fonts.flatMap((font) => {
      const ext = EXT_OF_MIME.get(font.mime);
      // bundledFonts keeps only a blob key and a family a theme may name; the key check stands for the URL built from it
      return ext !== undefined && SHA256.test(font.sha256) ? [`@font-face { font-family: ${quoteFamily(font.family)}; font-style: normal; font-display: swap; src: url(${fontUrl(font.sha256, ext)}) format('${CSS_FORMAT[ext]}'); }`] : [];
    }),
  ];
  return [...faces, `:root { color-scheme: ${look.kind === 'dark' ? 'dark' : 'light'}; ${declarations.join(' ')} }`].join('\n');
}

export interface ArtifactThemeDeps {
  readonly look: () => PageLook;
  // the app's packed files (resource-fs), under the resource root
  readonly resourceRoot: string;
  readonly readResource: (file: string) => Promise<Uint8Array>;
  // a theme blob that sniffs as `mime`, from the theme blob store; undefined otherwise
  readonly readThemeFont: (sha256: string, mime: string) => Promise<Uint8Array | undefined>;
}

/** The page sheet of the current look, and the font files it names. */
export class ArtifactTheme {
  private readonly deps: ArtifactThemeDeps;
  private appFonts: Promise<readonly AppFontFile[]> | undefined;

  constructor(deps: ArtifactThemeDeps) {
    this.deps = deps;
  }

  async css(): Promise<string> {
    return artifactThemeCss(this.deps.look(), await this.hashedAppFonts());
  }

  /**
   * The look a standalone page carries: the kind and exactly the palette tokens the page variables read. Throws on a value
   * outside its token's strict format, which core's wire parser would take as a protocol violation.
   */
  exportLook(): ArtifactExportLook {
    const look = this.deps.look();
    return {
      kind: look.kind,
      palette: Object.fromEntries(ARTIFACT_THEME_VARS.map(([, token]) => {
        const value = look.palette[token];
        if (value === undefined || !isValidTokenValue(token, value)) throw new Error(`${token}: ${JSON.stringify(value)} is not a valid token value`);
        return [token, value];
      })),
    };
  }

  /** A font the current sheet names, by SHA-256 and extension; undefined for any other. */
  async font(sha256: string, ext: string): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | undefined> {
    const app = (await this.hashedAppFonts()).find((font) => font.sha256 === sha256);
    if (app) return ext === 'woff2' ? { bytes: await this.deps.readResource(app.file), mime: FONT_MIME.woff2 } : undefined;
    const theme = this.deps.look().fonts.find((font) => font.sha256 === sha256);
    if (!theme || EXT_OF_MIME.get(theme.mime) !== ext) return undefined;
    const bytes = await this.deps.readThemeFont(sha256, theme.mime);
    return bytes ? { bytes, mime: theme.mime } : undefined;
  }

  // Hashed once per run: the packed files never change while the app runs.
  private hashedAppFonts(): Promise<readonly AppFontFile[]> {
    this.appFonts ??= Promise.all(DESKTOP_FONT_FILES.map(async (font) => {
      // where vite.shell.config.ts copies them (desktop-fonts.ts fontFaceCss)
      const file = path.join(this.deps.resourceRoot, 'dist', 'desktop-shell', 'fonts', font.output);
      const sha256 = createHash('sha256').update(await this.deps.readResource(file)).digest('hex');
      return { sha256, family: font.family, unicodeRange: font.unicodeRange, file };
    }));
    // a failed read is tried again at the next sheet
    this.appFonts.catch(() => {
      this.appFonts = undefined;
    });
    return this.appFonts;
  }
}

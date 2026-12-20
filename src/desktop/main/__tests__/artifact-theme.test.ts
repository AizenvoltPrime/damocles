import { createHash } from 'node:crypto';
import * as path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => (await import('./fake-views-electron')).fakeViewsElectron());

import { ARTIFACT_THEME_VARS } from '../../../shared/artifact-theme-vars';
import { BUILTIN_PALETTES } from '../../../shared/themes/builtin';
import { paletteCss } from '../../../shared/themes/palette-css';
import { DESKTOP_FONT_FILES } from '../desktop-fonts';
import { ArtifactTabs, ClosingArtifactViews, type ArtifactTabsDeps } from '../artifacts/artifact-tabs';
import { ArtifactTheme, artifactThemeCss, type AppFontFile, type PageLook } from '../artifacts/artifact-theme';
import { fakeWindow, type FakeView } from './fake-views-electron';

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const THEME_FONT = { sha256: 'c'.repeat(64), family: 'dt-cccccccc-Plex Sans', mime: 'font/woff2' };
const look = (overrides: Partial<PageLook> = {}): PageLook => ({ kind: 'dark', palette: BUILTIN_PALETTES.dark, fonts: [THEME_FONT], ...overrides });
const APP_FONT: AppFontFile = { sha256: 'a'.repeat(64), family: 'Geist Variable', unicodeRange: 'U+0000-00FF', file: '/app/dist/desktop-shell/fonts/geist-latin.woff2' };

describe('the artifact page sheet', () => {
  it('sets color-scheme and every --damocles-* variable from its palette token', () => {
    const css = artifactThemeCss(look(), []);
    const root = css.split('\n').at(-1)!;
    expect(root.startsWith(':root { color-scheme: dark; ')).toBe(true);
    for (const [name, token] of ARTIFACT_THEME_VARS) expect(root).toContain(`${name}: ${BUILTIN_PALETTES.dark[token]};`);
    expect(artifactThemeCss(look({ kind: 'light', palette: BUILTIN_PALETTES.light }), [])).toContain(':root { color-scheme: light; --damocles-bg: ' + BUILTIN_PALETTES.light['--d-bg']);
  });

  it("takes only palette values in their token's strict format, refusing what paletteCss refuses", () => {
    for (const [token, value] of [['--d-bg', 'red; } body { background: url(https://example.com/x) }'], ['--d-font', "'Inter'; } * { color: red"], ['--d-accent', '#FFFFFF'], ['--d-font-size', 'calc(1px)']] as const) {
      const palette = { ...BUILTIN_PALETTES.dark, [token]: value };
      expect(() => artifactThemeCss(look({ palette }), []), token).toThrow(`${token}: `);
      expect(() => paletteCss(palette, 'dark'), token).toThrow();
    }
    const missing: Record<string, string> = { ...BUILTIN_PALETTES.dark };
    delete missing['--d-info'];
    expect(() => artifactThemeCss(look({ palette: missing as PageLook['palette'] }), [])).toThrow('--d-info: undefined');
  });

  it("holds only @font-face rules and the :root rule, never the theme's custom CSS", () => {
    const shown = { ...look(), css: { chat: 'body { background: url(https://example.com/x) }' } };
    const lines = artifactThemeCss(shown, [APP_FONT]).split('\n');
    expect(lines.slice(0, -1).every((line) => line.startsWith('@font-face { '))).toBe(true);
    expect(lines.join('\n')).not.toContain('example.com');
  });

  it("names the app's and the theme's fonts at the reserved path, and skips a font of an unknown type", () => {
    const css = artifactThemeCss(look({ fonts: [THEME_FONT, { sha256: 'd'.repeat(64), family: 'dt-dddddddd-Odd', mime: 'font/collection' }] }), [APP_FONT]);
    expect(css).toContain(`@font-face { font-family: 'Geist Variable'; font-style: normal; font-display: swap; font-weight: 100 900; src: url(/_damocles/theme/fonts/${'a'.repeat(64)}.woff2) format('woff2-variations'); unicode-range: U+0000-00FF; }`);
    expect(css).toContain(`@font-face { font-family: 'dt-cccccccc-Plex Sans'; font-style: normal; font-display: swap; src: url(/_damocles/theme/fonts/${'c'.repeat(64)}.woff2) format('woff2'); }`);
    expect(css).not.toContain('Odd');
  });
});

describe("a standalone page's look", () => {
  const theme = (shown: PageLook): ArtifactTheme => new ArtifactTheme({ look: () => shown, resourceRoot: '/app', readResource: async () => new Uint8Array(), readThemeFont: async () => undefined });

  it('carries the kind and exactly the palette tokens the page variables read, never the fonts', () => {
    const exported = theme(look()).exportLook();
    expect(exported.kind).toBe('dark');
    expect(Object.keys(exported.palette).sort()).toEqual(ARTIFACT_THEME_VARS.map(([, token]) => token).sort());
    for (const [, token] of ARTIFACT_THEME_VARS) expect(exported.palette[token]).toBe(BUILTIN_PALETTES.dark[token]);
  });

  it("refuses a value outside its token's strict format before it reaches the wire", () => {
    expect(() => theme(look({ palette: { ...BUILTIN_PALETTES.dark, '--d-bg': 'red; } body {' } })).exportLook()).toThrow('--d-bg: ');
  });
});

describe('the reserved font path', () => {
  const bytes = (file: string): Uint8Array => new TextEncoder().encode(`font ${file}`);
  let current: PageLook;
  let readThemeFont: ReturnType<typeof vi.fn<(sha256: string, mime: string) => Promise<Uint8Array | undefined>>>;
  let theme: ArtifactTheme;
  beforeEach(() => {
    current = look();
    readThemeFont = vi.fn(async () => new Uint8Array([1, 2, 3]));
    theme = new ArtifactTheme({ look: () => current, resourceRoot: '/app', readResource: async (file) => bytes(file), readThemeFont });
  });

  it("serves each app font by the SHA-256 of its bytes, as woff2 only, and names it in the sheet", async () => {
    const first = DESKTOP_FONT_FILES[0]!;
    const file = path.join('/app', 'dist', 'desktop-shell', 'fonts', first.output);
    const sha256 = createHash('sha256').update(bytes(file)).digest('hex');
    expect(await theme.font(sha256, 'woff2')).toEqual({ bytes: bytes(file), mime: 'font/woff2' });
    expect(await theme.font(sha256, 'ttf')).toBeUndefined();
    expect(await theme.css()).toContain(`/_damocles/theme/fonts/${sha256}.woff2`);
  });

  it("serves a theme font only while the current look names it, with the extension of its type", async () => {
    expect(await theme.font(THEME_FONT.sha256, 'woff2')).toEqual({ bytes: new Uint8Array([1, 2, 3]), mime: 'font/woff2' });
    expect(readThemeFont).toHaveBeenCalledWith(THEME_FONT.sha256, 'font/woff2');
    expect(await theme.font(THEME_FONT.sha256, 'ttf')).toBeUndefined();
    current = look({ fonts: [] });
    expect(await theme.font(THEME_FONT.sha256, 'woff2')).toBeUndefined();
    expect(readThemeFont).toHaveBeenCalledOnce();
  });
});

describe('the sheet in a live artifact view', () => {
  async function liveView() {
    const sheet = { css: 'sheet-1' };
    const logs: string[] = [];
    const window = fakeWindow(1600);
    let active: string | null = null;
    const deps: ArtifactTabsDeps = {
      editor: {
        activeTabId: () => active,
        activateBrowserTab: (tabId) => {
          active = tabId;
          tabs.activeChanged(tabId);
        },
        leaveBrowserTab: () => {
          active = null;
        },
        browserTabsChanged: () => undefined,
        rekeyChat: () => undefined,
      },
      window: window as unknown as ArtifactTabsDeps['window'],
      onRestack: vi.fn(),
      support: () => 'yes',
      info: async () => ({ title: 'Release dashboard', path: '/home/u/.damocles/artifacts/c/release-dashboard/index.html' }),
      watch: async () => undefined,
      thumbnailPut: async () => undefined,
      themeCss: async () => sheet.css,
      setTabs: () => undefined,
      retainingStates: () => false,
      hostName: () => undefined,
      copy: async () => undefined,
      focusHost: () => undefined,
      updateServer: async () => undefined,
      focusAway: () => undefined,
      focusPart: () => undefined,
      log: (line) => void logs.push(line),
      sessionReady: async () => undefined,
      preloadPath: 'preload-artifact.js',
      stateSupported: () => false,
      stateKeys: async () => ({ bytes: 0 }),
      stateClear: async () => ({ bytes: 0 }),
      clearStateFailed: () => undefined,
      showGallery: () => undefined,
      versionsSupported: () => false,
      history: async () => undefined,
      restore: async () => 'missing',
      prune: async () => 'missing',
      userSaved: async () => undefined,
      restored: () => undefined,
      editSource: async () => undefined,
      attach: async () => undefined,
      delete: async () => undefined,
      exportArtifact: async () => undefined,
      openInBrowser: async () => undefined,
      revoke: () => undefined,
      fixWithAgent: async () => ({ sent: 'prompt' }),
      fixRefused: () => undefined,
      actionsSupported: () => false,
      access: async () => ({ grants: [] }),
      accessAnswer: async () => undefined,
      accessReset: async () => undefined,
      importedNoticeDismissed: () => false,
      dismissImportedNotice: async () => undefined,
      closing: new ClosingArtifactViews(),
    };
    const tabs = new ArtifactTabs(deps);
    const chat = { panelId: 'chat-1', authority: 'local' };
    tabs.chatSelected(chat);
    tabs.open(chat, '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard');
    await flush();
    await flush();
    return { tabs, chat, sheet, logs, contents: (window.children[0] as FakeView).webContents };
  }

  it('inserts one author sheet per document and replaces it on a theme change, the new one in before the old one goes', async () => {
    const { tabs, sheet, contents } = await liveView();
    expect(contents.insertCSS).toHaveBeenCalledWith('sheet-1', { cssOrigin: 'author' });
    sheet.css = 'sheet-2';
    tabs.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenLastCalledWith('sheet-2', { cssOrigin: 'author' });
    const firstKey = await vi.mocked(contents.insertCSS).mock.results[0]!.value;
    expect(contents.removeInsertedCSS).toHaveBeenCalledExactlyOnceWith(firstKey);
    expect(vi.mocked(contents.insertCSS).mock.invocationCallOrder[1]!).toBeLessThan(vi.mocked(contents.removeInsertedCSS).mock.invocationCallOrder[0]!);
  });

  // a focus change is a theme change, for the chats' moving wallpapers, that leaves this sheet's text as it was
  it('keeps the inserted sheet when the look changes but its text does not, and inserts it again in a new document', async () => {
    const { tabs, sheet, contents } = await liveView();
    expect(contents.insertCSS).toHaveBeenCalledOnce();
    tabs.themeChanged();
    tabs.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledOnce();
    expect(contents.removeInsertedCSS).not.toHaveBeenCalled();
    contents.reload();
    await flush();
    expect(contents.insertCSS).toHaveBeenCalledTimes(2);
    sheet.css = 'sheet-2';
    tabs.themeChanged();
    await flush();
    expect(contents.insertCSS).toHaveBeenLastCalledWith('sheet-2', { cssOrigin: 'author' });
    expect(contents.removeInsertedCSS).toHaveBeenCalledExactlyOnceWith(await vi.mocked(contents.insertCSS).mock.results[1]!.value);
  });

  it('logs a sheet the live page failed to take, but not one its view\'s close cancelled', async () => {
    const { tabs, chat, sheet, logs, contents } = await liveView();
    let look = 1;
    const pending = (): (() => void) => {
      let fail!: () => void;
      vi.mocked(contents.insertCSS).mockImplementationOnce(() => new Promise((_resolve, reject) => (fail = () => reject(new Error('Render frame was disposed before the request completed')))));
      sheet.css = `sheet-${++look}`;
      tabs.themeChanged();
      return () => fail();
    };
    let fail = pending();
    await flush();
    fail();
    await flush();
    expect(logs.filter((line) => line.includes('theming'))).toEqual(['[artifacts] theming the page of artifact 0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.release-dashboard failed: Render frame was disposed before the request completed']);
    fail = pending();
    await flush();
    tabs.chatClosed(chat);
    fail();
    await flush();
    expect(logs.filter((line) => line.includes('theming'))).toHaveLength(1);
  });
});

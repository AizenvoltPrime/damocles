import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANNER_TONE } from '@/components/banner-tone';
import { STATUS_STRIP_TINT } from '@shared/themes/contrast';

// docs/invariants.md "A wallpaper shows through pane tokens": a pane's header, toolbars and tabs never paint an opaque
// --d-panel or --d-bg, which would show as a solid strip over the pane's wallpaper.

const SRC = path.resolve(__dirname, '../../..');
const source = (file: string): string => fs.readFileSync(path.join(SRC, file), 'utf8');

/** Every file under `dir` (relative to src) with one of `extensions`, tests excluded, as a path relative to src. */
function filesUnder(dir: string, extensions: readonly string[]): string[] {
  return fs.readdirSync(path.join(SRC, dir), { recursive: true, encoding: 'utf8' })
    .map((file) => path.posix.join(dir, file.replaceAll('\\', '/')))
    .filter((file) => extensions.some((extension) => file.endsWith(extension)) && !file.includes('__tests__/'));
}

/** The parenthesized expression that opens at or after `at`, through its closing parenthesis. */
function balanced(text: string, at: number): string {
  let depth = 0;
  for (let index = text.indexOf('(', at); index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')' && --depth === 0) return text.slice(at, index + 1);
  }
  return text.slice(at);
}

const CODE = ['.vue', '.ts', '.css'];

/** The opening tag that carries `marker`, its bound classes included; it ends at the `>` after an attribute's closing quote. */
function tagOf(text: string, marker: string): string {
  const at = text.indexOf(marker);
  expect(at, marker).toBeGreaterThanOrEqual(0);
  const end = /"\s*>/.exec(text.slice(at));
  return text.slice(text.lastIndexOf('<', at), at + (end?.index ?? 0));
}

describe('pane chrome over a wallpaper', () => {
  it.each([
    ['webview/components/chat-header/ChatHeader.vue', 'data-testid="chat-header"', 'bg-(--d-pane-chat-header)'],
    ['desktop/shell/layout/LayoutGrid.vue', 'h-11.5 shrink-0 items-center justify-center', 'bg-(--d-pane-chat-header)'],
    ['desktop/shell/components/ChatPlaceholder.vue', 'flex h-11.5 shrink-0 items-center border-b', 'bg-(--d-pane-chat-header)'],
    ['desktop/shell/editor/EditorPane.vue', 'flex h-11.5 shrink-0 items-stretch', 'bg-(--d-pane-editor-header)'],
    // the focus card floats over the editor's wallpaper, so it writes alpha 1 into the pane's own color, an override included
    ['desktop/shell/editor/EditorPane.vue', 'data-testid="editor-pane"', '\'editor-focus bg-[rgb(from_var(--d-pane-editor)_r_g_b/1)]\''],
    ['desktop/shell/editor/EditorPane.vue', 'data-testid="editor-pane"', '\'editor-focus editor-focus-leave bg-[rgb(from_var(--d-pane-editor)_r_g_b/1)]\''],
    ['desktop/shell/editor/EditorPane.vue', 'flex h-11.5 shrink-0 items-stretch', ': \'bg-[rgb(from_var(--d-pane-editor-header)_r_g_b/1)]\''],
    ['desktop/shell/editor/ArtifactTab.vue', 'data-testid="artifact-toolbar"', 'bg-(--d-pane-editor-header)'],
    ['desktop/shell/editor/ArtifactTab.vue', 'data-testid="artifact-statusline"', 'bg-(--d-pane-editor-header)'],
    ['desktop/shell/editor/ArtifactTab.vue', 'data-testid="artifact-stage"', 'bg-(--d-pane-editor)'],
    ['desktop/shell/editor/ArtifactGalleryTab.vue', 'data-testid="artifact-gallery"', 'bg-(--d-pane-editor)'],
    ['desktop/shell/editor/quick-diff/QuickDiffPeekHeader.vue', 'flex h-full items-center gap-2 border-b', 'bg-(--d-pane-editor-header)'],
    ['desktop/shell/editor/merge/ConflictCompareHeader.vue', 'flex h-full items-center gap-2 border-b', 'bg-(--d-pane-editor-header)'],
    ['desktop/shell/layout/TerminalPane.vue', 'data-testid="terminal-header"', 'bg-(--d-pane-terminal-header)'],
    ['desktop/shell/terminal/TerminalList.vue', 'data-testid="terminal-list"', 'bg-(--d-pane-terminal-header)'],
    ['desktop/shell/editor/EditorTabs.vue', 'editor-tab group/tab', 'bg-(--surface-editor)'],
    ['desktop/shell/layout/TerminalPane.vue', 'data-testid="terminal-tab"', 'bg-(--surface-terminal)'],
    ['desktop/shell/editor/ConflictBar.vue', 'data-testid="conflict-bar"', 'bg-(--strip-warning)'],
    ['desktop/shell/editor/EditorPane.vue', 'flex shrink-0 items-center gap-2 border-b border-(--d-border)', 'bg-(--strip-danger)'],
    ['desktop/shell/editor/MediaViewerTab.vue', 'data-testid="media-viewer-changed"', 'bg-(--strip-warning)'],
    ['desktop/shell/editor/MediaViewerTab.vue', 'data-testid="media-viewer-deleted"', 'bg-(--strip-danger)'],
    ['desktop/shell/editor/PdfViewerTab.vue', 'data-testid="pdf-viewer-changed"', 'bg-(--strip-warning)'],
    ['desktop/shell/editor/PdfViewerTab.vue', 'data-testid="pdf-viewer-deleted"', 'bg-(--strip-danger)'],
    ['desktop/shell/editor/PdfViewerTab.vue', 'data-testid="pdf-viewer-filled"', 'bg-(--strip-info)'],
    ['desktop/shell/editor/PdfViewerTab.vue', 'data-testid="pdf-viewer-band"', 'bg-(--strip-info)'],
    ['desktop/shell/editor/PdfToolbar.vue', 'data-testid="pdf-toolbar"', 'bg-(--d-pane-editor-header)'],
    ['desktop/shell/forge/JobLogTab.vue', 'flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b', 'bg-(--strip-warning)'],
    // trusted, so the trusted palette's title bar color, which is the shown one's while the shown look passes checkPalette
    ['desktop/shell/components/TitleBar.vue', 'data-testid="title-bar-host"', 'bg-(--d-pane-titlebar)'],
    ['desktop/shell/components/WindowControls.vue', 'data-testid="window-controls"', 'bg-[rgb(from_var(--d-pane-titlebar)_r_g_b/var(--backdrop-alpha))]'],
  ])('%s (%s) paints %s', (file, marker, ground) => {
    const tag = tagOf(source(file), marker);
    expect(tag).toContain(ground);
    expect(tag).not.toContain('bg-(--d-bg)');
    expect(tag).not.toMatch(/--d-panel\b/);
  });

  // a pane override would leave a tab painted from --d-bg apart from the pane it opens onto
  it('paints an active editor or terminal tab in its pane\'s color, at the surface alpha', () => {
    const css = source('webview/style.css');
    for (const pane of ['editor', 'terminal']) {
      expect(css, pane).toContain(`--surface-${pane}: rgb(from var(--d-pane-${pane}) r g b / var(--d-surface-alpha, 1));`);
    }
  });

  // relative color keeps the token's own alpha, which is 00 while its panel shows a wallpaper
  it('states an alpha in every relative color made from a pane token', () => {
    const files = [...filesUnder('desktop/shell', CODE), ...filesUnder('webview', CODE)];
    const missing = files.flatMap((file) => {
      const text = source(file);
      return [...text.matchAll(/rgb\(from[ _]var\(--d-pane-/g)].map((match) => balanced(text, match.index)).filter((color) => !color.includes('/')).map((color) => `${file}: ${color}`);
    });
    expect(files.length).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });

  // the terminal list's root paints the header token, whose alpha is the header dim's layer: a second coat would compound it
  it('tints a drop on the terminal list over its root\'s header token, never with that token again', () => {
    const rule = /\.terminal-list\[data-drop\]\s*\{[^}]*background-color:\s*([^;]+);/.exec(source('desktop/shell/style.css'));
    expect(rule?.[1]).toBe('color-mix(in srgb, var(--d-accent-fill) 8%, transparent)');
    expect(tagOf(source('desktop/shell/terminal/TerminalList.vue'), 'data-testid="terminal-list"')).toContain('bg-(--d-pane-terminal-header)');
  });

  it('fills every status banner tone with its strip, at the tint and alpha main checks its text over', () => {
    for (const [tone, classes] of Object.entries(BANNER_TONE)) {
      expect(classes).toContain(`bg-(--strip-${tone})`);
      const strip = new RegExp(`--strip-${tone}: rgb\\(from color-mix\\(in srgb, var\\(--d-${tone}-fill\\) (\\d+)%, var\\(--d-bg\\)\\) r g b / var\\(--d-strip-alpha, 1\\)\\);`).exec(source('webview/style.css'));
      expect(Number(strip?.[1]) / 100, tone).toBe(STATUS_STRIP_TINT);
    }
  });
});

// Inside a pane a ground or strip paints its pane or header token, and a cover writes alpha 1 into the pane token's rgb. A use
// of --d-bg or --d-panel left here is a surface of its own; a new one is decided here, by what it is in the layout.
const PANE_CONTENT = ['editor', 'terminal', 'layout', 'components', 'graph', 'search'].map((dir) => `desktop/shell/${dir}`);
const KEPT: Readonly<Record<string, readonly [uses: number, reason: string]>> = {
  'desktop/shell/App.vue': [1, 'the shell root, under the wallpaper layer'],
  'desktop/shell/style.css': [1, 'the image preview\'s transparency checkerboard'],
  'desktop/shell/components/PortsSection.vue': [1, 'an icon box'],
  'desktop/shell/components/PrivateHomeBanner.vue': [1, 'a list box on the trusted card'],
  'desktop/shell/components/sidebar-section.ts': [3, 'the project rail\'s translucent tint over the sidebar ground, that ground as its pips\' ring color, and made opaque as its safety marks\' ground'],
  'desktop/shell/editor/ArtifactGalleryCard.vue': [3, 'the card, its hover fill and its thumbnail well'],
  'desktop/shell/editor/ArtifactGalleryTab.vue': [4, 'the loading card and the state icon boxes'],
  'desktop/shell/editor/ArtifactTab.vue': [2, 'the state icon box and the reconnecting card'],
  'desktop/shell/editor/BrowserTab.vue': [2, 'the page card and the icon box in it'],
  'desktop/shell/editor/ChangesTab.vue': [2, 'state icon boxes'],
  'desktop/shell/editor/DesignPreviewTab.vue': [6, 'the size pill, segmented control wells, the page frame, the state icon box and the state label over the last frame'],
  'desktop/shell/editor/EditorPane.vue': [1, 'an icon box'],
  'desktop/shell/editor/FocusOverlay.vue': [1, 'a card'],
  'desktop/shell/editor/HtmlPreviewTab.vue': [2, 'the page card and the icon box in it'],
  'desktop/shell/editor/MediaViewerTab.vue': [2, 'the media card and the state icon box in it'],
  'desktop/shell/editor/PdfViewerTab.vue': [2, 'the PDF card and the state icon box in it'],
  'desktop/shell/editor/markup-flatten.ts': [1, 'a note pin\'s fill, drawn into the page image'],
  'desktop/shell/editor/MarkupLayer.vue': [4, 'pins over the page with their halo, the popover\'s pin badge and its segmented control well'],
  'desktop/shell/editor/MarkupToolbar.vue': [1, 'a segmented control well'],
  'desktop/shell/editor/NotDisplayedNotice.vue': [1, 'an icon box'],
  'desktop/shell/editor/TimelineTab.vue': [2, 'state icon boxes'],
  'desktop/shell/editor/TweaksPanel.vue': [1, 'a segmented control well'],
  'desktop/shell/terminal/terminal-theme.ts': [1, 'the glyph under xterm\'s block cursor'],
  'desktop/shell/terminal/TerminalLinkHover.vue': [1, 'a key chip in the hover card'],
  'desktop/shell/terminal/TerminalPanel.vue': [1, 'an icon box'],
};

describe('--d-bg and --d-panel in pane content', () => {
  it('appear only on the listed surfaces of their own', () => {
    const files = [...PANE_CONTENT.flatMap((dir) => filesUnder(dir, CODE)), 'desktop/shell/style.css', 'desktop/shell/App.vue'];
    const uses = files.map((file) => [file, source(file).match(/--d-(?:bg|panel)(?![\w-])/g)?.length ?? 0] as const).filter(([, count]) => count > 0);
    expect(Object.fromEntries(uses)).toEqual(Object.fromEntries(Object.entries(KEPT).map(([file, [count]]) => [file, count])));
  });
});

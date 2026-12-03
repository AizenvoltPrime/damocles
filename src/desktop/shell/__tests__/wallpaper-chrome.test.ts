import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { BANNER_TONE } from '@/components/banner-tone';
import { STATUS_STRIP_TINT } from '@shared/themes/contrast';

// docs/invariants.md "A wallpaper shows through pane tokens": a pane's header, toolbars and tabs never paint an opaque
// --d-panel or --d-bg, which would show as a solid strip over the pane's wallpaper.

const SRC = path.resolve(__dirname, '../../..');
const source = (file: string): string => fs.readFileSync(path.join(SRC, file), 'utf8');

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
    ['desktop/shell/layout/TerminalPane.vue', 'data-testid="terminal-header"', 'bg-(--d-pane-terminal-header)'],
    ['desktop/shell/terminal/TerminalList.vue', 'data-testid="terminal-list"', 'bg-(--d-pane-terminal-header)'],
    ['desktop/shell/editor/EditorTabs.vue', 'editor-tab group/tab', 'bg-(--surface-bg)'],
    ['desktop/shell/layout/TerminalPane.vue', 'data-testid="terminal-tab"', 'bg-(--surface-bg)'],
    ['desktop/shell/editor/ConflictBar.vue', 'data-testid="conflict-bar"', 'bg-(--strip-warning)'],
    ['desktop/shell/editor/EditorPane.vue', 'flex shrink-0 items-center gap-2 border-b border-(--d-border)', 'bg-(--strip-danger)'],
    ['desktop/shell/forge/JobLogTab.vue', 'flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b', 'bg-(--strip-warning)'],
  ])('%s (%s) paints %s', (file, marker, ground) => {
    const tag = tagOf(source(file), marker);
    expect(tag).toContain(ground);
    expect(tag).not.toContain('bg-(--d-bg)');
  });

  it('fills every status banner tone with its strip, at the tint and alpha main checks its text over', () => {
    for (const [tone, classes] of Object.entries(BANNER_TONE)) {
      expect(classes).toContain(`bg-(--strip-${tone})`);
      const strip = new RegExp(`--strip-${tone}: rgb\\(from color-mix\\(in srgb, var\\(--d-${tone}-fill\\) (\\d+)%, var\\(--d-bg\\)\\) r g b / var\\(--d-strip-alpha, 1\\)\\);`).exec(source('webview/style.css'));
      expect(Number(strip?.[1]) / 100, tone).toBe(STATUS_STRIP_TINT);
    }
  });
});

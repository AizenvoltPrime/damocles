// @vitest-environment happy-dom
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HOST_THEME_STYLE_ID } from '@shared/host-theme';

const editor = vi.hoisted(() => ({
  defineTheme: vi.fn(),
  setTheme: vi.fn(),
  onDidCreateEditor: vi.fn(),
  remeasureFonts: vi.fn(),
}));

// Every monaco-editor module useMonaco imports, stubbed: the real ones need a browser and Vite's worker plugin.
const source = fs.readFileSync(path.resolve(import.meta.dirname, '../useMonaco.ts'), 'utf8');
const monacoImports = [...source.matchAll(/^import (?:[^'\n]* from )?'(monaco-editor\/[^']+)';$/gm)].map((match) => match[1]!);

// The page root and the editor panel compute different text colors, as a panel's adapted rules make them.
const ROOT_TEXT = '#101010';
const PANEL_TEXT = '#202020';
// The preload's host theme <style>, which must exist when the page first asks for Monaco.
const hostStyle = document.createElement('style');
hostStyle.id = HOST_THEME_STYLE_ID;

beforeAll(() => {
  for (const specifier of monacoImports) {
    vi.doMock(specifier, () => {
      if (specifier === 'monaco-editor/editor/editor.api') return { editor };
      if (specifier.endsWith('?worker')) return { default: class {} };
      if (specifier === 'monaco-editor/languages/features/json/register') return { jsonDefaults: {} };
      return {};
    });
  }
  document.head.append(hostStyle);
  Object.defineProperty(document, 'fonts', { value: { addEventListener: () => undefined }, configurable: true });
  vi.stubGlobal('getComputedStyle', (element: Element) => ({
    getPropertyValue: (name: string) => (name === '--d-text' ? (element.closest('[data-wallpaper-panel="editor"]') ? PANEL_TEXT : ROOT_TEXT) : ''),
  }));
});

afterEach(() => document.body.replaceChildren());

const lastText = (): unknown => editor.defineTheme.mock.calls.at(-1)![1].colors['editor.foreground'];
const editorPanel = (): HTMLElement => {
  const panel = document.createElement('div');
  panel.dataset.wallpaperPanel = 'editor';
  document.body.append(panel);
  return panel;
};
// The preload switches themes by rewriting the host theme <style> and the body class; happy-dom delivers the records in a later task.
const settle = (): Promise<unknown> => new Promise((resolve) => setTimeout(resolve));

describe('useMonaco theme root', () => {
  it('reads the root again when an editor is created and the root resolves to another element', async () => {
    expect(monacoImports).toContain('monaco-editor/editor/editor.api');
    const { setMonacoThemeRoot, useMonaco } = await import('../useMonaco');
    setMonacoThemeRoot(() => document.querySelector('[data-wallpaper-panel="editor"]'));
    useMonaco();
    expect(lastText()).toBe(ROOT_TEXT);

    const panel = document.createElement('div');
    panel.dataset.wallpaperPanel = 'editor';
    document.body.append(panel);
    const created = editor.onDidCreateEditor.mock.calls[0]![0] as () => void;
    created();
    expect(lastText()).toBe(PANEL_TEXT);
    expect(editor.setTheme).toHaveBeenLastCalledWith(editor.defineTheme.mock.calls.at(-1)![0]);

    const defined = editor.defineTheme.mock.calls.length;
    created();
    expect(editor.defineTheme).toHaveBeenCalledTimes(defined);
  });

  it('reads the theme on the editor panel again when the host theme style or the body class changes', async () => {
    const { setMonacoThemeRoot, useMonaco } = await import('../useMonaco');
    setMonacoThemeRoot(() => document.querySelector('[data-wallpaper-panel="editor"]'));
    useMonaco();
    document.body.classList.add('vscode-dark');
    await settle();
    expect(lastText()).toBe(ROOT_TEXT);

    editorPanel();
    hostStyle.textContent = ':root { --d-text: #202020 }';
    await settle();
    expect(lastText()).toBe(PANEL_TEXT);
    expect(editor.setTheme).toHaveBeenLastCalledWith(editor.defineTheme.mock.calls.at(-1)![0]);

    document.body.replaceChildren();
    document.body.classList.replace('vscode-dark', 'vscode-high-contrast');
    await settle();
    expect(lastText()).toBe(ROOT_TEXT);
  });

  // Monaco repaints every editor for each setTheme, which a Dim drag would run on every step.
  it('defines and sets no theme when a host theme change leaves its colors unchanged', async () => {
    const { setMonacoThemeRoot, useMonaco } = await import('../useMonaco');
    setMonacoThemeRoot(() => document.querySelector('[data-wallpaper-panel="editor"]'));
    useMonaco();
    editorPanel();
    hostStyle.textContent = ':root { --d-text: #303030 }';
    await settle();
    expect(lastText()).toBe(PANEL_TEXT);
    const [defined, set] = [editor.defineTheme.mock.calls.length, editor.setTheme.mock.calls.length];
    hostStyle.textContent = ':root { --d-text: #404040 }';
    document.body.classList.add('dragging');
    await settle();
    expect(editor.defineTheme).toHaveBeenCalledTimes(defined);
    expect(editor.setTheme).toHaveBeenCalledTimes(set);
  });
});

// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setEditorPaneElement } from '../editor/editor-pane-element';

const { setMonacoThemeRoot } = vi.hoisted(() => ({ setMonacoThemeRoot: vi.fn() }));
const defaults = (): unknown => ({ modeConfiguration: {}, setDiagnosticsOptions: () => undefined, setModeConfiguration: () => undefined });

// The real Monaco needs a browser and Vite's worker plugin; the shell's setup only configures it.
vi.mock('monaco-editor/languages/features/typescript/register', () => ({
  getJavaScriptWorker: () => undefined, getTypeScriptWorker: () => undefined, javascriptDefaults: defaults(), typescriptDefaults: defaults(),
}));
vi.mock('monaco-editor/languages/features/typescript/ts.worker?worker', () => ({ default: class {} }));
vi.mock('monaco-editor/languages/features/json/register', () => ({ getWorker: () => undefined }));
vi.mock('@/components/editor/useMonaco', () => ({
  addLanguageWorker: () => undefined,
  baseEditorOptions: () => ({}),
  jsonDefaults: defaults(),
  setMonacoThemeRoot,
  useMonaco: () => ({ languages: { register: () => undefined, setMonarchTokensProvider: () => undefined }, editor: { registerLinkOpener: () => undefined } }),
}));

afterEach(() => {
  document.body.replaceChildren();
  setEditorPaneElement(null);
});

describe('the shell Monaco theme root', () => {
  // A sample or preview carrying the same panel marker may come first in the page.
  it('is the editor pane the layout grid hands over, not the first editor marker in the page', async () => {
    await import('../editor/monaco');
    const root = setMonacoThemeRoot.mock.calls[0]![0] as () => Element | null;
    const sample = document.createElement('div');
    sample.dataset.wallpaperPanel = 'editor';
    const pane = document.createElement('div');
    pane.dataset.wallpaperPanel = 'editor';
    document.body.append(sample, pane);
    setEditorPaneElement(pane);
    expect(root()).toBe(pane);
    setEditorPaneElement(null);
    expect(root()).toBeNull();
  });
});

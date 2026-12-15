import * as monaco from 'monaco-editor/editor/editor.api';
import 'monaco-editor/features/register.all';
import { jsonDefaults } from 'monaco-editor/languages/features/json/register';
import EditorWorker from 'monaco-editor/editor/editor.worker?worker';
import JsonWorker from 'monaco-editor/language/json/json.worker?worker';
// Must match the languageId values src/desktop/main/platform/editor-document.ts sends; cpp also registers 'c', protobuf registers 'proto'.
import 'monaco-editor/languages/definitions/bat/register';
import 'monaco-editor/languages/definitions/cpp/register';
import 'monaco-editor/languages/definitions/csharp/register';
import 'monaco-editor/languages/definitions/css/register';
import 'monaco-editor/languages/definitions/dart/register';
import 'monaco-editor/languages/definitions/dockerfile/register';
import 'monaco-editor/languages/definitions/elixir/register';
import 'monaco-editor/languages/definitions/fsharp/register';
import 'monaco-editor/languages/definitions/go/register';
import 'monaco-editor/languages/definitions/graphql/register';
import 'monaco-editor/languages/definitions/hcl/register';
import 'monaco-editor/languages/definitions/html/register';
import 'monaco-editor/languages/definitions/ini/register';
import 'monaco-editor/languages/definitions/java/register';
import 'monaco-editor/languages/definitions/javascript/register';
import 'monaco-editor/languages/definitions/kotlin/register';
import 'monaco-editor/languages/definitions/less/register';
import 'monaco-editor/languages/definitions/lua/register';
import 'monaco-editor/languages/definitions/markdown/register';
import 'monaco-editor/languages/definitions/perl/register';
import 'monaco-editor/languages/definitions/php/register';
import 'monaco-editor/languages/definitions/powershell/register';
import 'monaco-editor/languages/definitions/protobuf/register';
import 'monaco-editor/languages/definitions/python/register';
import 'monaco-editor/languages/definitions/r/register';
import 'monaco-editor/languages/definitions/ruby/register';
import 'monaco-editor/languages/definitions/rust/register';
import 'monaco-editor/languages/definitions/scala/register';
import 'monaco-editor/languages/definitions/scss/register';
import 'monaco-editor/languages/definitions/shell/register';
import 'monaco-editor/languages/definitions/sql/register';
import 'monaco-editor/languages/definitions/swift/register';
import 'monaco-editor/languages/definitions/typescript/register';
import 'monaco-editor/languages/definitions/vb/register';
import 'monaco-editor/languages/definitions/xml/register';
import 'monaco-editor/languages/definitions/yaml/register';
import { HOST_THEME_STYLE_ID } from '@shared/host-theme';
import { monacoThemeData } from './monaco-theme';

export type Monaco = typeof monaco;
export { jsonDefaults };

// MonacoEnvironment.getWorker takes precedence over a language service's own worker, so every label a page's language
// services start must be listed; the chat page registers only JSON's.
const languageWorkers = new Map<string, () => Worker>([['json', () => new JsonWorker()]]);
self.MonacoEnvironment = {
  getWorker: (_workerId: string, label: string) => languageWorkers.get(label)?.() ?? new EditorWorker(),
};

/** Starts `create`'s worker for a language service's labels; a page registering that service calls it before any editor opens. */
export function addLanguageWorker(labels: readonly string[], create: () => Worker): void {
  for (const label of labels) languageWorkers.set(label, create);
}

const THEME_NAME = 'damocles';

let themeRoot: () => Element | null = () => null;
// The element the current theme was read on; an editor created after the root resolves to another element reads the theme again.
let readRoot: Element | undefined;
// Monaco repaints every editor for each setTheme, so a theme with the same colors is not set again.
let appliedTheme: string | undefined;

/** Where the theme's tokens are read: a page whose editors all sit in one wallpaper panel names that panel's element. */
export function setMonacoThemeRoot(root: () => Element | null): void {
  themeRoot = root;
}

const resolvedRoot = (): Element => themeRoot() ?? document.documentElement;

function applyHostTheme(): void {
  readRoot = resolvedRoot();
  const style = getComputedStyle(readRoot);
  const data = monacoThemeData((variable) => style.getPropertyValue(variable).trim(), document.body.classList.contains('vscode-light'));
  const serialized = JSON.stringify(data);
  if (serialized === appliedTheme) return;
  appliedTheme = serialized;
  monaco.editor.defineTheme(THEME_NAME, data);
  monaco.editor.setTheme(THEME_NAME);
}

let themeObserver: MutationObserver | undefined;

// The panel preload switches themes by rewriting the host theme <style> and the body's vscode-dark/vscode-light class.
function followHostTheme(): void {
  if (themeObserver) return;
  applyHostTheme();
  themeObserver = new MutationObserver(applyHostTheme);
  themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-vscode-theme-kind'] });
  const hostStyle = document.getElementById(HOST_THEME_STYLE_ID);
  if (hostStyle) themeObserver.observe(hostStyle, { childList: true, characterData: true, subtree: true });
  // The root may not exist yet when the page first asks for Monaco, so an editor's creation reads the theme where it now resolves.
  monaco.editor.onDidCreateEditor(() => {
    if (resolvedRoot() !== readRoot) applyHostTheme();
  });
  // Monaco measures glyph widths once per font, so an editor created before the webfont loaded measured a fallback.
  document.fonts.addEventListener('loadingdone', () => monaco.editor.remeasureFonts());
}

/** Options every Damocles Monaco editor shares: the host's editor font, read-only unless the caller overrides it. */
export function baseEditorOptions(): monaco.editor.IEditorOptions & { automaticLayout: boolean } {
  const style = getComputedStyle(document.documentElement);
  const fontFamily = style.getPropertyValue('--d-mono').trim();
  const fontSize = Number.parseInt(style.getPropertyValue('--d-mono-size'), 10);
  return {
    ...(fontFamily ? { fontFamily } : {}),
    ...(Number.isNaN(fontSize) ? {} : { fontSize }),
    readOnly: true,
    automaticLayout: true,
    minimap: { enabled: false },
  };
}

/** Monaco with the host theme applied and followed; call from a component's setup. */
export function useMonaco(): Monaco {
  followHostTheme();
  return monaco;
}

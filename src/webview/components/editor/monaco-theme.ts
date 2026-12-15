import type * as monaco from 'monaco-editor/editor/editor.api';
import type { TokenName } from '@shared/themes/tokens';
import { TRUSTED_SURFACE_FLOOR } from '@shared/themes/wallpapers';

// Monaco color id -> the design token the desktop host injects (palettes in src/desktop/theme-palettes.ts).
const THEME_COLORS: Readonly<Record<string, TokenName>> = {
  // The editor pane's token: its background at alpha 00 while that pane shows a wallpaper.
  'editor.background': '--d-pane-editor',
  // An explicit minimap background, so the minimap paints over the text its column overlaps.
  'minimap.background': '--d-pane-editor',
  'editorGutter.background': '--d-pane-editor',
  // Monaco turns it into the default rule, which colors the empty token.
  'editor.foreground': '--d-text',
  'editorLineNumber.foreground': '--d-faint',
  'editorLineNumber.activeForeground': '--d-muted',
  'editorWidget.background': '--d-card',
  'editorWidget.border': '--d-border2',
  'editorHoverWidget.background': '--d-card',
  'editorSuggestWidget.background': '--d-card',
  'focusBorder': '--d-accent-fill',
  'input.background': '--d-input',
  'list.hoverBackground': '--d-hover',
  'diffEditor.insertedTextBackground': '--d-add',
  'diffEditor.removedTextBackground': '--d-del',
  'editorError.foreground': '--d-danger',
  'editorWarning.foreground': '--d-warning',
  'editorInfo.foreground': '--d-info',
  'textLink.foreground': '--d-accent',
  'editorLink.activeForeground': '--d-accent',
  // Monaco's own light code lens grey is about 3:1 on --d-bg; the conflict lenses read at AA
  'editorCodeLens.foreground': '--d-muted',
  // Bracket pair colorization cycles through the first three; four to six are transparent by default.
  'editorBracketHighlight.foreground1': '--s-kw',
  'editorBracketHighlight.foreground2': '--s-fn',
  'editorBracketHighlight.foreground3': '--s-type',
  'editorBracketHighlight.unexpectedBracket.foreground': '--d-danger',
};

// One rule per token path the vs and vs-dark base themes color: Monaco takes the deepest matching rule, so a base rule deeper
// than every rule here would keep its own color (monaco-theme.test.ts).
const SYNTAX_RULES: ReadonlyArray<readonly [string, TokenName]> = [
  ['comment', '--s-com'],
  ...[
    'string', 'string.html', 'string.sql', 'string.yaml', 'string.value.json', 'regexp',
    'attribute.value', 'attribute.value.html', 'attribute.value.xml', 'metatag.content.html',
  ].map((token) => [token, '--s-str'] as const),
  ...[
    'number', 'number.hex', 'constant', 'keyword.json', 'attribute.value.number', 'attribute.value.unit',
    'attribute.value.number.css', 'attribute.value.unit.css', 'attribute.value.hex.css',
  ].map((token) => [token, '--s-num'] as const),
  ...[
    'keyword', 'keyword.flow', 'keyword.flow.scss', 'tag', 'tag.id.pug', 'tag.class.pug',
    'metatag', 'metatag.html', 'metatag.xml', 'meta.tag', 'meta.scss',
  ].map((token) => [token, '--s-kw'] as const),
  ...['predefined', 'predefined.sql', 'variable.predefined', 'attribute.name', 'key', 'string.key.json', 'annotation'].map((token) => [token, '--s-fn'] as const),
  ['type', '--s-type'],
  ['variable', '--d-text'],
  ['variable.parameter', '--d-text'],
  ...['delimiter', 'delimiter.html', 'delimiter.xml', 'operator.scss', 'operator.sql', 'operator.swift'].map((token) => [token, '--d-muted'] as const),
  ['invalid', '--d-danger'],
];

// Monaco parses only hex colors; a value in any other form is left to the base theme.
const HEX_COLOR = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
// A token rule takes six hex digits without the #.
const RULE_COLOR = /^#([0-9a-f]{6})$/i;
// Every Monaco color that paints a ground over code or beside it and would otherwise fall back to the see-through editor background.
const FLOATING = [
  'editorWidget.background',
  'editorHoverWidget.background',
  'editorSuggestWidget.background',
  'editorStickyScroll.background',
  'editorStickyScrollHover.background',
  'editorStickyScrollGutter.background',
  'editorMarkerNavigation.background',
];

/** Monaco's theme from the design tokens `read` returns, as they compute on the element the editor sits in. */
export function monacoThemeData(read: (variable: TokenName) => string, light: boolean): monaco.editor.IStandaloneThemeData {
  const colors: Record<string, string> = {};
  for (const [id, variable] of Object.entries(THEME_COLORS)) {
    const value = read(variable);
    if (HEX_COLOR.test(value)) colors[id] = value;
  }
  // what floats over code stays readable over a wallpaper: the card color at the surface alpha, never below the trusted floor
  const card = read('--d-card');
  if (/^#[0-9a-f]{6}00$/i.test(colors['editor.background'] ?? '') && /^#[0-9a-f]{6}$/i.test(card)) {
    const alpha = Math.max(TRUSTED_SURFACE_FLOOR, Math.min(1, Number.parseFloat(read('--d-surface-alpha')) || 1));
    const floating = `${card}${Math.round(alpha * 255).toString(16).padStart(2, '0')}`;
    for (const id of FLOATING) colors[id] = floating;
  }
  const rules = SYNTAX_RULES.flatMap(([token, variable]) => {
    const hex = RULE_COLOR.exec(read(variable))?.[1];
    return hex === undefined ? [] : [{ token, foreground: hex }];
  });
  return { base: light ? 'vs' : 'vs-dark', inherit: true, rules, colors };
}

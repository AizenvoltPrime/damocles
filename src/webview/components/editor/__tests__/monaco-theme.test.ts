import * as fs from 'node:fs';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { BUILTIN_PALETTES } from '@shared/themes/builtin';
import type { LookKind, TokenName } from '@shared/themes/tokens';
import { TRUSTED_SURFACE_FLOOR } from '@shared/themes/wallpapers';
import { monacoThemeData } from '../monaco-theme';

// The vs and vs-dark rules as the installed monaco-editor ships them, so a version bump that colors a new token path fails here.
const themesSource = fs.readFileSync(createRequire(import.meta.url).resolve('monaco-editor/editor/standalone/common/themes'), 'utf8');

function baseRules(name: 'vs' | 'vs_dark'): Array<{ token: string; foreground: string | undefined }> {
  const body = new RegExp(`const ${name} = \\{[\\s\\S]*?rules: \\[([\\s\\S]*?)\\]`).exec(themesSource)?.[1];
  if (body === undefined) throw new Error(`no ${name} theme in monaco-editor's themes.js`);
  return [...body.matchAll(/\{\s*token:\s*'([^']*)'([^}]*)\}/g)].map(([, token, rest]) => ({
    token: token!,
    foreground: /foreground:\s*'([0-9a-f]+)'/i.exec(rest!)?.[1],
  }));
}

const LOOKS: ReadonlyArray<readonly [LookKind, 'vs' | 'vs_dark']> = [['light', 'vs'], ['dark', 'vs_dark']];

// Every palette token as a distinct hex, so a rule's color names the one token it was read from.
const tokenNames = Object.keys(BUILTIN_PALETTES.dark) as TokenName[];
const hexOf = (index: number): string => `#${(index + 1).toString(16).padStart(6, '0')}`;
const byIndex = (variable: TokenName): string => {
  const index = tokenNames.indexOf(variable);
  return index === -1 ? '' : hexOf(index);
};
const tokenOf = (foreground: string): TokenName | undefined => tokenNames[Number.parseInt(foreground, 16) - 1];

describe('monacoThemeData', () => {
  it('has a rule of exactly each token path the base theme colors, since Monaco takes the deepest matching rule', () => {
    for (const [kind, base] of LOOKS) {
      const rules = baseRules(base);
      expect(rules.length).toBeGreaterThan(30);
      const own = new Set(monacoThemeData((variable) => BUILTIN_PALETTES[kind][variable] ?? '', kind === 'light').rules.map((rule) => rule.token));
      const uncovered = rules.filter((rule) => rule.foreground !== undefined && rule.token !== '' && !own.has(rule.token)).map((rule) => rule.token);
      expect(uncovered, base).toEqual([]);
    }
  });

  it('covers the empty token through editor.foreground, which Monaco makes the default rule', () => {
    for (const [kind, base] of LOOKS) {
      expect(baseRules(base).find((rule) => rule.token === '')?.foreground).toBeDefined();
      const data = monacoThemeData((variable) => BUILTIN_PALETTES[kind][variable] ?? '', kind === 'light');
      expect(data.colors['editor.foreground']).toBe(BUILTIN_PALETTES[kind]['--d-text']);
      expect(data.base).toBe(kind === 'light' ? 'vs' : 'vs-dark');
    }
  });

  it('reads every rule color from a palette token', () => {
    const { rules } = monacoThemeData(byIndex, false);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(tokenOf(rule.foreground!), rule.token).toBeDefined();
    const colorOf = (token: string): TokenName | undefined => tokenOf(rules.find((rule) => rule.token === token)!.foreground!);
    expect(colorOf('comment')).toBe('--s-com');
    expect(colorOf('string.key.json')).toBe('--s-fn');
    expect(colorOf('attribute.name')).toBe('--s-fn');
    expect(colorOf('string.sql')).toBe('--s-str');
    expect(colorOf('keyword.json')).toBe('--s-num');
    expect(colorOf('variable')).toBe('--d-text');
    expect(colorOf('delimiter.xml')).toBe('--d-muted');
    expect(colorOf('operator.sql')).toBe('--d-muted');
    expect(colorOf('invalid')).toBe('--d-danger');
  });

  it('draws bracket pairs in syntax colors, an unmatched bracket in danger and an active link in the accent', () => {
    const { colors } = monacoThemeData(byIndex, false);
    expect(colors['editorBracketHighlight.foreground1']).toBe(byIndex('--s-kw'));
    expect(colors['editorBracketHighlight.foreground2']).toBe(byIndex('--s-fn'));
    expect(colors['editorBracketHighlight.foreground3']).toBe(byIndex('--s-type'));
    expect(colors['editorBracketHighlight.unexpectedBracket.foreground']).toBe(byIndex('--d-danger'));
    expect(colors['editorLink.activeForeground']).toBe(byIndex('--d-accent'));
  });

  it('drops a value Monaco cannot parse, leaving that color to the base theme', () => {
    const read = (variable: TokenName): string => ({ '--s-com': 'oklch(0.7 0.1 140)', '--d-text': 'rgb(1 2 3)', '--s-kw': '#abc' } as Record<string, string>)[variable] ?? '';
    const data = monacoThemeData(read, false);
    expect(data.colors['editor.foreground']).toBeUndefined();
    expect(data.rules.find((rule) => rule.token === 'comment')).toBeUndefined();
    // a rule takes six digits only; a color id takes any hex form
    expect(data.rules.find((rule) => rule.token === 'keyword')).toBeUndefined();
    expect(data.colors['editorBracketHighlight.foreground1']).toBe('#abc');
  });

  it('gives what floats over code the card color at the surface alpha while the editor shows a wallpaper', () => {
    const tokens: Record<string, string> = { '--d-pane-editor': '#11223300', '--d-card': '#445566', '--d-surface-alpha': '0.5' };
    const floating = monacoThemeData((variable) => tokens[variable] ?? '', false).colors;
    const alpha = Math.round(TRUSTED_SURFACE_FLOOR * 255).toString(16).padStart(2, '0');
    expect(floating['editorWidget.background']).toBe(`#445566${alpha}`);
    expect(floating['editorStickyScroll.background']).toBe(`#445566${alpha}`);
    const opaqueTokens: Record<string, string> = { ...tokens, '--d-pane-editor': '#112233' };
    const opaque = monacoThemeData((variable) => opaqueTokens[variable] ?? '', false).colors;
    expect(opaque['editorWidget.background']).toBe('#445566');
    expect(opaque['editorStickyScroll.background']).toBeUndefined();
  });
});

import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AVATAR_TOKENS } from '@shared/themes/tokens';
import { coloredText, NEUTRAL_TEXT } from '@shared/themes/wallpaper-text';

// A custom property set on a root-like element from var(--d-x) is computed there and inherited resolved, so it ignores the
// per-panel --d-x a wallpapered panel sets (D124). Every such alias of a token that adapts, or of such an alias, must be
// declared again on the panel marker.
const SRC = path.resolve(__dirname, '..', '..', '..');
const STYLES = path.join(SRC, 'webview', 'styles');
const SHELL = path.join(SRC, 'desktop', 'shell');
const STYLESHEETS = [
  path.join(SRC, 'webview', 'style.css'),
  ...fs.readdirSync(STYLES).filter((name) => name.endsWith('.css') && name !== 'tokens.css').map((name) => path.join(STYLES, name)),
  path.join(SHELL, 'style.css'),
  path.join(SHELL, 'overlay', 'overlay.css'),
  path.join(SHELL, 'theme-render', 'style.css'),
];

function sfcs(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sfcs(full);
    return entry.name.endsWith('.vue') ? [full] : [];
  });
}

const ADAPTIVE: ReadonlySet<string> = new Set([...NEUTRAL_TEXT, ...coloredText('dark'), ...coloredText('light'), ...AVATAR_TOKENS]);
// The page roots and the scopes on them (the look classes, a trusted region); each alias declared there is declared again on
// the panels under it.
const ROOTS = new Set([':root', 'html', 'body', '@theme']);
const SCOPES = new Set(['.vscode-dark', '.vscode-light', '[data-trusted]']);
const PANEL = '[data-wallpaper-panel]';
const panelSelector = (selector: string): string => (ROOTS.has(selector) ? PANEL : `${selector} ${PANEL}`);

interface Block { readonly selectors: readonly string[]; readonly declarations: ReadonlyMap<string, string>; readonly where: string }

/** Splits a selector list at its top-level commas. */
function selectorList(prelude: string): string[] {
  const out: string[] = [];
  let [depth, start] = [0, 0];
  for (let i = 0; i < prelude.length; i++) {
    if (prelude[i] === '(') depth++;
    else if (prelude[i] === ')') depth--;
    else if (prelude[i] === ',' && depth === 0) {
      out.push(prelude.slice(start, i));
      start = i + 1;
    }
  }
  return [...out, prelude.slice(start)].map((selector) => selector.trim().replace(/\s+/g, ' '));
}

/** Every block of `css` with its selectors and custom property declarations; @theme counts as its own selector, other at-rules as none. */
function blocksOf(css: string, file: string): Block[] {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, ' '));
  const out: Block[] = [];
  const open: Array<{ selectors: string[]; declarations: Map<string, string>; line: number }> = [];
  let start = 0;
  const declare = (end: number): void => {
    const match = /^\s*(--[\w-]+)\s*:([\s\S]*)$/.exec(text.slice(start, end));
    if (match && open.length > 0) open[open.length - 1]!.declarations.set(match[1]!, match[2]!.trim());
  };
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      const prelude = text.slice(start, i).trim();
      const selectors = prelude.startsWith('@theme') ? ['@theme'] : prelude.startsWith('@') ? [] : selectorList(prelude);
      open.push({ selectors, declarations: new Map(), line: text.slice(0, i).split('\n').length });
      start = i + 1;
    } else if (text[i] === ';') {
      declare(i);
      start = i + 1;
    } else if (text[i] === '}') {
      declare(i);
      const block = open.pop();
      if (block) out.push({ selectors: block.selectors, declarations: block.declarations, where: `${file}:${block.line}` });
      start = i + 1;
    }
  }
  return out;
}

/** An SFC's `<style>` blocks, with every other character but line breaks blanked so lines keep their numbers. */
function sfcStyles(source: string): string {
  let out = '';
  let at = 0;
  for (const match of source.matchAll(/(<style[^>]*>)([\s\S]*?)<\/style>/g)) {
    const bodyStart = match.index + match[1]!.length;
    out += source.slice(at, bodyStart).replace(/[^\n]/g, ' ') + match[2]!;
    at = bodyStart + match[2]!.length;
  }
  return out + source.slice(at).replace(/[^\n]/g, ' ');
}

const reads = (value: string, tokens: ReadonlySet<string>): boolean => [...value.matchAll(/var\((--[\w-]+)/g)].some((match) => tokens.has(match[1]!));

interface Alias { readonly selector: string; readonly property: string; readonly value: string; readonly where: string }

/** The root-like declarations that read an adaptive token, or a root-like alias of one. */
function aliasesIn(all: readonly Block[]): Alias[] {
  const rootLike = (selector: string): boolean => ROOTS.has(selector) || SCOPES.has(selector);
  const of = (tokens: ReadonlySet<string>): Alias[] => all.flatMap((block) => block.selectors.filter(rootLike).flatMap((selector) =>
    [...block.declarations].filter(([, value]) => reads(value, tokens)).map(([property, value]) => ({ selector, property, value, where: block.where }))));
  return of(new Set([...ADAPTIVE, ...of(ADAPTIVE).map((alias) => alias.property)]));
}

function missingIn(all: readonly Block[]): string[] {
  return aliasesIn(all)
    .filter(({ selector, property, value }) => !all.some((block) => block.selectors.includes(panelSelector(selector)) && block.declarations.get(property) === value))
    .map(({ selector, property, where }) => `${where} ${selector} ${property}`);
}

describe('aliases of tokens that adapt per panel', () => {
  const all = [
    ...STYLESHEETS.flatMap((file) => blocksOf(fs.readFileSync(file, 'utf8'), path.relative(SRC, file))),
    ...[...sfcs(path.join(SRC, 'webview')), ...sfcs(SHELL)].flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return source.includes('<style') ? blocksOf(sfcStyles(source), path.relative(SRC, file)) : [];
    }),
  ];
  const aliases = aliasesIn(all);

  it('finds the root aliases of adaptive tokens at all', () => {
    // guards the scan: the terminal tints read ANSI tokens on :root and .vscode-light
    expect(aliases.filter((alias) => alias.property.startsWith('--terminal-tint-')).map((alias) => alias.selector).sort()).toEqual([...Array<string>(8).fill('.vscode-light'), ...Array<string>(8).fill(':root')]);
  });

  it('reads every root-like selector, an SFC style block and one level of chained alias', () => {
    const [token] = ADAPTIVE;
    const fixture = (css: string): string[] => missingIn(blocksOf(css, 'fixture.css'));
    for (const selector of ['html', 'body', ':root', '.vscode-dark', '.vscode-light', '[data-trusted]']) {
      expect(fixture(`${selector} { --x: var(${token}); }`)).toEqual([`fixture.css:1 ${selector} --x`]);
      expect(fixture(`${selector} { --x: var(${token}); } ${panelSelector(selector)} { --x: var(${token}); }`)).toEqual([]);
    }
    expect(fixture(`:root { --a: var(${token}); --b: var(--a); } ${PANEL} { --a: var(${token}); }`)).toEqual(['fixture.css:1 :root --b']);
    const sfc = `<template><div /></template>\n<style>\n@layer app {\n  html { --x: var(${token}); }\n}\n</style>\n`;
    expect(missingIn(blocksOf(sfcStyles(sfc), 'Fixture.vue'))).toEqual(['Fixture.vue:4 html --x']);
  });

  it('declares each again on the panel marker, with the same value', () => {
    expect(missingIn(all)).toEqual([]);
  });
});

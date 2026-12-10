import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// WCAG 2.4.7 and 1.4.11 under forced colors (docs/invariants.md "Design tokens"): Windows High Contrast drops box-shadow and
// author colors, so a control that removes its outline and draws a ring or a fill instead shows no focus there.

const ROOT = join(__dirname, '..', '..', '..');
const TREES = ['src/webview', 'src/desktop', 'src/shared', 'src/vscode'];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (name === '__tests__' || name === 'node_modules' || stat.isSymbolicLink()) return [];
    if (stat.isDirectory()) return files(path);
    return /\.(css|vue|ts|html)$/.test(name) ? [path] : [];
  });
}

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
let cached: [string, string][] | undefined;
const sources = (): [string, string][] => {
  cached ??= TREES.flatMap((tree) => files(join(ROOT, tree))).map((path) => [relative(ROOT, path), readFileSync(path, 'utf8')]);
  return cached;
};

const ZERO = String.raw`0(?:px|rem|em)?`;
// The Tailwind class under any variants; outline-hidden keeps an outline that forced colors paint.
const OUTLINE_NONE = new RegExp(String.raw`(?<![\w-])outline-(?:none|0|\[${ZERO}\])(?![\w.-])`);
// A CSS declaration or style key that removes the outline.
const OUTLINE_REMOVED = new RegExp(String.raw`(?<![\w-])outline(?:-style|-width|Style|Width)?\s*:\s*['"]?(?:none|${ZERO})(?![\w.%])`);
// An outline shorthand with no style sets the style to none.
const OUTLINE_SHORTHAND = /(?<![\w-])outline\s*:\s*['"`]?((?:\.?\d|#|var\(|rgba?\(|hsla?\(|color-mix\(|transparent|currentcolor)[^;'"`}]*)/i;
const OUTLINE_STYLE_WORD = /(?<![\w-])(?:auto|solid|dashed|dotted|double|groove|ridge|inset|outset)(?![\w-])/;
const STYLE_WRITE = new RegExp(String.raw`\.style\.outline(?:Style|Width)?\s*=\s*['"\`](?:none|${ZERO})['"\`]`);
const PROPERTY_WRITE = new RegExp(String.raw`setProperty\(\s*['"\`]outline(?:-style|-width)?['"\`]\s*,\s*['"\`](?:none|${ZERO})['"\`]`);
const removesOutline = (line: string): boolean => {
  const shorthand = OUTLINE_SHORTHAND.exec(line)?.[1];
  return OUTLINE_NONE.test(line) || OUTLINE_REMOVED.test(line) || STYLE_WRITE.test(line) || PROPERTY_WRITE.test(line)
    || (shorthand !== undefined && !OUTLINE_STYLE_WORD.test(shorthand));
};

// outline-hidden sets --tw-outline-style: none, which an outline width utility on the same element reads, so the pair draws
// nothing; a pseudo-element has its own --tw-outline-style, which does not inherit. Bare `outline` is the 1px width.
const HIDDEN = /^(?:[^:]+:)*outline-hidden$/;
const WIDTH = /^(?!(?:[^:]+:)*(?:before|after):)(?:[^:]+:)*outline(?:-(?:\d|\[[\d.]+(?:px|rem)\]))?$/;
const STYLE = /^(?:[^:]+:)*outline-(?:solid|dashed|dotted|double)$/;
// An attribute other than a class binding (`variant="outline"`) holds no class.
const classText = (text: string): string => text.replace(/(?<![\w:@.-])([\w:@.-]+)="[^"]*"/g, (whole, name: string) => (/(?:^|:)class$/.test(name) ? whole : ''));
const drawsNothing = (text: string): boolean => {
  const tokens = classText(text).split(/[\s"'`]+/);
  return tokens.some((token) => HIDDEN.test(token)) && tokens.some((token) => WIDTH.test(token)) && !tokens.some((token) => STYLE.test(token));
};

// The 1-based start line of each cn(...) call and class binding, over any number of lines, whose classes draw nothing.
const splitPairs = (text: string): number[] => {
  const lines: number[] = [];
  for (const match of text.matchAll(/(?<![\w.])cn\(|(?<![\w-])(?:v-bind)?:?class="/g)) {
    const start = match.index + match[0].length;
    let end = start;
    if (match[0].endsWith('"')) end = text.indexOf('"', start);
    else for (let depth = 1; end < text.length && depth > 0; end += 1) depth += text[end] === '(' ? 1 : text[end] === ')' ? -1 : 0;
    if (end >= 0 && drawsNothing(text.slice(start, end))) lines.push(text.slice(0, match.index).split('\n').length);
  }
  return lines;
};

const offenders = (test: (line: string) => boolean): string[] => sources()
  .flatMap(([path, text]) => text.split('\n').flatMap((line, index) => (test(line) ? [`${path}:${index + 1}`] : [])));

// Spacing made uniform as motion-source.test.ts does, so a reformat of the stylesheet changes nothing here.
const squeezed = (path: string): string => read(path).replace(/\s+/g, ' ').replace(/ ?([{};,]) ?/g, '$1').replace(/([:(]) /g, '$1').replace(/ \)/g, ')');

describe('focus under forced colors', () => {
  it('removes no outline in a renderer source: a hidden focus ring uses focus-visible:outline-hidden', () => {
    expect(offenders(removesOutline)).toEqual([]);
  });

  it('never pairs outline-hidden with an outline width, which then draws no outline', () => {
    expect(offenders(drawsNothing)).toEqual([]);
    expect(sources().flatMap(([path, text]) => splitPairs(text).map((line) => `${path}:${line}`))).toEqual([]);
  });

  // The app layer ranks above the utilities' outline-hidden offset; a vendor !important still wins.
  it('draws every focus-visible element a system-color outline in the app layer, inset on a full-width row, and outlines a pointer-focused or open menu row', () => {
    const rows = ':where([role="option"],[role="treeitem"],[role="row"],[role="tablist"][aria-orientation="vertical"] > [role="tab"]):focus-visible{outline-offset:-2px;}';
    const menu = ':where([role^="menuitem"]:focus,[role^="menuitem"][aria-haspopup][aria-expanded="true"]){outline:2px solid Highlight;outline-offset:-2px;}';
    expect(squeezed('src/webview/style.css')).toContain(`@layer app{@media (forced-colors:active){:focus-visible{outline:2px solid Highlight;}${rows}${menu}}}`);
    expect(read('src/desktop/shell/style.css')).toContain('@import "../../webview/style.css";');
    expect(read('src/desktop/shell/overlay/overlay.css')).toContain('@import "../style.css";');
    expect(read('src/desktop/shell/overlay/main.ts')).toContain("import './overlay.css';");
  });

  it('outlines selection and virtual focus in the base layer, under any outline a component draws', () => {
    const selected = ':where([aria-selected="true"],[aria-current]:not([aria-current="false"]),[aria-pressed="true"],[role="radio"][aria-checked="true"],[role="switch"][aria-checked="true"])';
    expect(squeezed('src/webview/style.css')).toContain(`@layer base{@media (forced-colors:active){${selected}{outline:2px solid CanvasText;outline-offset:-2px;}:where([data-highlighted]){outline:2px solid Highlight;outline-offset:-2px;}}}`);
  });

  it('gives each switch thumb a system color, since forced colors paint thumb and track alike', () => {
    expect(read('src/webview/components/ui/switch/Switch.vue')).toContain('forced-colors:bg-[CanvasText]');
    expect(read('src/webview/components/ToggleSwitch.vue')).toContain('forced-colors:bg-[CanvasText]');
  });

  // A narrow sidebar hides a row's tag name, so the dot, and the badge's border kept under forced colors, mark the tag there.
  it('paints a tag dot a system color, and keeps a narrow tag badge its border, so a tag stays visible', () => {
    expect(read('src/desktop/shell/components/TagDot.vue')).toContain('forced-colors:bg-[CanvasText]');
    expect(read('src/desktop/shell/components/TagDot.vue')).not.toContain('forced-color-adjust');
    const badge = read('src/desktop/shell/components/ChatRow.vue').split('\n').find((line) => line.includes('@max-[17rem]/sb:sr-only') || line.includes('@max-[17rem]/sb:p-0'))!;
    expect(badge).toContain('@max-[17rem]/sb:not-forced-colors:border-0');
    expect(badge).not.toMatch(/@max-\[17rem\]\/sb:border-0/);
  });

  it('catches the forms it forbids and passes the ones it keeps', () => {
    for (const line of [
      'class="outline-none"', 'focus-visible:outline-none', 'focus:outline-none px-2', 'outline: none;', 'outline:0;', "outline: '0'", 'outline-style: none;', 'outline-width: 0px;',
      'class="focus:outline-0"', 'outline-0 px-2', 'focus-visible:outline-[0px]', "'outline-[0rem]'", 'outline: 2px transparent;', 'outline: 1px;', "outline: '2px var(--d-accent-fill)'",
      "outlineStyle: 'none'", 'outlineWidth: 0,', "{ outlineWidth: '0px' }", "el.style.outline = 'none';", 'el.style.outlineStyle = "none"', "button.style.outlineWidth = '0'",
      "el.style.setProperty('outline', 'none')", 'style.setProperty("outline-style", "none", "important")', "style.setProperty('outline-width', '0px')",
    ]) {
      expect(removesOutline(line), line).toBe(true);
    }
    for (const line of [
      'focus-visible:outline-hidden', 'outline: 2px solid transparent;', 'outline-offset: 0;', 'outline-width: 0.5px;', 'outline: 1px solid;', 'outline-offset-0', 'outline-2',
      'outline-[0.5px]', 'outline: 2px auto;', "outlineStyle: 'solid'", 'outlineWidth: 2,', "el.style.outline = '2px solid red'", "style.setProperty('outline-offset', '0')",
      'outline: "text-foreground",', 'outline: boolean;', 'outline: opt(str(MAX))',
    ]) {
      expect(removesOutline(line), line).toBe(false);
    }
    expect(drawsNothing('class="focus-visible:outline-hidden focus-visible:outline-2 focus-visible:outline-(--d-accent-fill)"')).toBe(true);
    expect(drawsNothing("'focus-visible:outline-hidden outline-[1.5px]'")).toBe(true);
    expect(drawsNothing('class="focus-visible:outline-hidden focus-visible:outline"')).toBe(true);
    expect(drawsNothing('focus-visible:outline-hidden focus-visible:outline-2 focus-visible:outline-solid')).toBe(false);
    expect(drawsNothing('focus-visible:outline-hidden focus-visible:after:outline-2 -outline-offset-2 outline-(--d-accent-fill)')).toBe(false);
    expect(drawsNothing('focus-visible:outline-hidden variant="outline"')).toBe(false);
    expect(splitPairs("cn(\n  'px-2 focus-visible:outline-hidden',\n  props.class,\n  'focus-visible:outline-2',\n)")).toEqual([1]);
    expect(splitPairs('<div\n  :class="[\n    \'focus-visible:outline-hidden\',\n    active && \'focus-visible:outline\',\n  ]"\n/>')).toEqual([2]);
    expect(splitPairs('<div\n  class="focus-visible:outline-hidden\n    focus-visible:outline-[1.5px]"\n/>')).toEqual([2]);
    expect(splitPairs("cn(\n  'focus-visible:outline-hidden',\n  'focus-visible:outline-2 focus-visible:outline-solid',\n)")).toEqual([]);
    expect(splitPairs("cn('focus-visible:outline-hidden')\nconst width = 'outline-2';")).toEqual([]);
  });
});

// A theme's custom CSS, cut to what may restyle its content areas (docs/invariants.md "Theme CSS and trusted regions").
// Pure: core, main and the renderers import it. Only css-tree's tokenizer, parser, walker and generator entries: the root
// entry loads the lexer's data through createRequire, which a bundled copy cannot run.
import parse from 'css-tree/parser';
import walk from 'css-tree/walker';
import generate from 'css-tree/generator';
import { tokenize, tokenTypes } from 'css-tree/tokenizer';
import type { Atrule, AttributeSelector, CssNode, Declaration, FunctionNode, MediaQuery, PseudoClassSelector, Rule, Selector } from 'css-tree';
import { isStillDataImage } from './data-image';
import { formatHex, parseHex, type Rgba } from './color';
import { bundledFamily } from './fonts';
import { CSS_REGIONS, type CssRegion, type ThemeFile } from './schema';
import { CSS_NAMED_COLORS } from './schemes/css-colors';
import { isColorToken, TRANSLUCENT_TOKENS, type TokenName } from './tokens';
import {
  CSS_DROPPED_TEXT_CHARS, CSS_MAX_DATA_URL_CHARS, CSS_MAX_HELD_BACKGROUNDS, CSS_MAX_LITERAL_COLORS, CSS_MAX_RULES, CSS_MAX_SELECTOR_CHARS, CSS_MIN_TEXT_ALPHA, CSS_REGION_LIMIT_BYTES,
  CSS_TOTAL_LIMIT_BYTES, type CssBackground, type CssDropReason, type CssDroppedPart, type CssUnadaptedReason, type CssUnadaptedRegion,
} from './css-types';

export {
  CSS_DROP_REASONS, CSS_MAX_DATA_URL_CHARS, CSS_MAX_HELD_BACKGROUNDS, CSS_MAX_LITERAL_COLORS, CSS_MAX_RULES, CSS_MAX_SELECTOR_CHARS, CSS_REGION_LIMIT_BYTES, CSS_TOTAL_LIMIT_BYTES,
  type CssBackground, type CssDropReason, type CssDroppedPart, type CssUnadaptedReason, type CssUnadaptedRegion,
} from './css-types';

export interface SanitizedThemeCss {
  // each region's source with the dropped parts cut out: what core stores in theme.json
  readonly kept: Partial<Record<CssRegion, string>>;
  // each region's rules wrapped in the user layer and its scope: what a page paints
  readonly scoped: Partial<Record<CssRegion, string>>;
  // the first CSS_MAX_DROPPED dropped parts
  readonly dropped: readonly CssDroppedPart[];
  // how many more parts were dropped than `dropped` lists
  readonly droppedMore: number;
}

// Open blocks, functions, parentheses and brackets at any one point; the parser, walker and generator recurse once per level.
export const CSS_MAX_NESTING = 32;
export const CSS_MAX_DROPPED = 100;
// Comma-separated layers of one background or shadow declaration.
export const CSS_MAX_LAYERS = 8;

// Must match the protected layer's selectors in src/webview/style.css and the scope roots' attributes; data-theme-stop is on
// what stacks above a safety mark in its root (the rail's drag feedback), which a theme must not paint.
const SCOPE_LIMIT = '[data-trusted], [data-trusted-mark], [data-theme-stop], .monaco-editor, .xterm';
// An unprefixed selector in @scope also matches the root, whose own shadow or outline would paint outside its paint clip.
const SCOPE_DESCENDANT = ':where(:scope) ';

/** The font families a theme's CSS may name besides Damocles' own tokens and the generic families: the ones its style declares. */
export function themeCssFamilies(theme: Pick<ThemeFile, 'style'>): string[] {
  return Object.values(theme.style?.fonts ?? {}).flatMap((choice) => {
    if (choice === undefined) return [];
    return ['installed' in choice ? choice.installed : bundledFamily(choice.asset, choice.family)];
  });
}

/**
 * Keeps what the allowlist admits of each region and lists the rest. Never throws, and one input has one answer. `scoped` is
 * regenerated from the kept source and painted only when it parses back into the nodes that were checked, so sanitizing `kept`
 * drops nothing and yields the same `scoped`; a region where that would not hold is dropped whole. The limits count `kept`.
 */
export function sanitizeThemeCss(css: Partial<Record<CssRegion, string | null>>, options: { readonly families: readonly string[] }): SanitizedThemeCss {
  const checked = checkThemeCss(css, options);
  return { kept: checked.kept, scoped: scopeThemeCss(checked), dropped: checked.dropped, droppedMore: checked.droppedMore };
}

/** sanitizeThemeCss without `scoped`: what scopeThemeCss writes a page's CSS from, as often as it is asked, without parsing again. */
export interface CheckedThemeCss extends Omit<SanitizedThemeCss, 'scoped'> {
  // the literal colors a recolor may replace, each counted once per region it is in; past CSS_MAX_LITERAL_COLORS none is replaced
  readonly literalColors: number;
  // in region order, each region with a literal color a recolor would replace but for its backgrounds, so none of its colors is replaced
  readonly unadaptedRegions: readonly CssUnadaptedRegion[];
}

/** A literal text color of `region` as a page paints it; `backgrounds` are every color the region's rules paint as a background. */
export type CssRecolor = (region: CssRegion, color: Rgba, backgrounds: readonly CssBackground[]) => Rgba;

// What each region of a CheckedThemeCss paints, in region order, and its literal color count, which the limit reads from here
// alone; only scopeThemeCss reads it.
const PAINTED = new WeakMap<CheckedThemeCss, { readonly regions: ReadonlyMap<CssRegion, PaintedRegion>; readonly literalColors: number }>();

// A region's blocks and the colors its backgrounds paint, frozen; undefined when one of them cannot be told or there are more than
// CSS_MAX_HELD_BACKGROUNDS, and then none of its colors is replaced.
interface PaintedRegion { readonly blocks: readonly PaintedBlock[]; readonly backgrounds: readonly CssBackground[] | undefined }

// One @scope block of a region: its root, the checked rules it paints, and the allowlist they were checked against.
interface PaintedBlock { readonly root: string; readonly nodes: readonly PaintedNode[]; readonly properties: ReadonlyMap<string, ValueCheck> }

/** The checking half of sanitizeThemeCss, with every check and limit it makes. */
export function checkThemeCss(css: Partial<Record<CssRegion, string | null>>, options: { readonly families: readonly string[] }): CheckedThemeCss {
  const kept: Partial<Record<CssRegion, string>> = {};
  const blocks = new Map<CssRegion, readonly PaintedBlock[]>();
  const dropped: CssDroppedPart[] = [];
  let droppedMore = 0;
  const families = new Set(options.families.map(asciiLower));
  let rules = CSS_MAX_RULES;
  let total = 0;
  for (const region of CSS_REGIONS) {
    const source = css[region];
    if (typeof source !== 'string' || source.trim() === '') continue;
    const properties = allowlistOf(region);
    const result = sanitizeRegion(source, { families, properties }, rules, CSS_TOTAL_LIMIT_BYTES - total);
    for (const part of result.drops) {
      if (dropped.length < CSS_MAX_DROPPED) dropped.push({ region, ...part });
      else droppedMore += 1;
    }
    if (result.kept === undefined) continue;
    rules -= result.rules;
    total += utf8Bytes(result.kept);
    kept[region] = result.kept;
    if (result.css === '') continue;
    const root = `[data-theme-scope~="${region}"]`;
    if (!PAINT_ROOT_REGIONS.has(region)) {
      blocks.set(region, [{ root, nodes: result.nodes, properties }]);
      continue;
    }
    // what a paint-only root paints is checked as a region of its own from the kept text, so it reads back as checked too
    const paint = sanitizeRegion(result.kept, { families, properties: PAINT_ALLOWLIST }, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    blocks.set(region, [
      { root: `${root}:not(${PAINT_ROOT})`, nodes: result.nodes, properties },
      ...(paint.kept !== undefined && paint.css !== '' ? [{ root: `${root}${PAINT_ROOT}`, nodes: paint.nodes, properties: PAINT_ALLOWLIST }] : []),
    ]);
  }
  const painted = new Map<CssRegion, PaintedRegion>();
  const literals = new Set<string>();
  const unadaptedRegions: CssUnadaptedRegion[] = [];
  for (const [region, regionBlocks] of blocks) {
    const backgrounds = backgroundsOf(regionBlocks);
    const held = typeof backgrounds === 'string' ? undefined : backgrounds;
    painted.set(region, { blocks: regionBlocks, backgrounds: held });
    const regionLiterals = new Set<string>();
    for (const { nodes } of regionBlocks) addLiterals(region, nodes, regionLiterals);
    if (typeof backgrounds === 'string') {
      if (regionLiterals.size > 0) unadaptedRegions.push({ region, reason: backgrounds });
    } else for (const literal of regionLiterals) literals.add(literal);
  }
  const checked: CheckedThemeCss = { kept, dropped, droppedMore, literalColors: literals.size, unadaptedRegions };
  PAINTED.set(checked, { regions: painted, literalColors: literals.size });
  return checked;
}

/**
 * Each region's checked rules in the user layer and its scope: what a page paints. `recolor` may replace a literal `color` of a
 * rule painting no background, in a region with at most CSS_MAX_HELD_BACKGROUNDS known background colors, once per region and
 * hex, written only as a hex the color rule keeps; a region with one it refuses is left out whole.
 */
export function scopeThemeCss(checked: CheckedThemeCss, recolor?: CssRecolor): Partial<Record<CssRegion, string>> {
  const painted = PAINTED.get(checked);
  if (painted === undefined) throw new Error('scopeThemeCss takes only what checkThemeCss returned');
  const scoped: Partial<Record<CssRegion, string>> = {};
  for (const [region, { blocks, backgrounds }] of painted.regions) {
    const recoloring = recolor === undefined || backgrounds === undefined || painted.literalColors > CSS_MAX_LITERAL_COLORS ? undefined
      : (color: Rgba): Rgba => recolor(region, color, backgrounds);
    const recolored = new Map<string, string>();
    const css: string[] = [];
    for (const { root, nodes, properties } of blocks) {
      const replaced = new Map<string, string | undefined>();
      const text = write(nodes, ({ text: declared, important, literal }) => {
        if (literal === undefined || recoloring === undefined) return declared;
        let hex = recolored.get(literal.hex);
        if (hex === undefined) recolored.set(literal.hex, (hex = formatHex(recoloring(literal.color))));
        if (hex === literal.hex) return declared;
        const key = important ? `${hex}!` : hex;
        if (!replaced.has(key)) replaced.set(key, checkedColor(hex, important, properties));
        return replaced.get(key);
      });
      if (text === undefined) break;
      css.push(scopeBlock(root, text));
    }
    if (css.length === blocks.length) scoped[region] = `@layer damocles-user { ${css.join(' ')} }`;
  }
  return scoped;
}

const scopeBlock = (root: string, css: string): string => `@scope (${root}) to (${SCOPE_LIMIT}) { ${css} }`;

/** Every color the blocks' rules paint as a background, each once; else why they cannot be held, an unknown color first. */
function backgroundsOf(blocks: readonly PaintedBlock[]): readonly CssBackground[] | CssUnadaptedReason {
  const found = new Map<string, CssBackground>();
  const known = (nodes: readonly PaintedNode[]): boolean => nodes.every((node) => {
    if ('at' in node) return known(node.children);
    return node.declarations.every(({ background }) => {
      if (background === undefined) return true;
      for (const color of background.colors ?? []) found.set('token' in color ? color.token : color.color.join(' '), color);
      return background.colors !== undefined;
    });
  });
  if (!blocks.every(({ nodes }) => known(nodes))) return 'backgroundUnknown';
  return found.size <= CSS_MAX_HELD_BACKGROUNDS ? Object.freeze([...found.values()]) : 'tooManyBackgrounds';
}

function addLiterals(region: CssRegion, nodes: readonly PaintedNode[], into: Set<string>): void {
  for (const node of nodes) {
    if ('at' in node) addLiterals(region, node.children, into);
    else for (const { literal } of node.declarations) if (literal !== undefined) into.add(`${region} ${literal.hex}`);
  }
}

/** The text of checked rules, each declaration as `text` writes it; undefined once it gives undefined for one. */
function write(nodes: readonly PaintedNode[], text: (declaration: PaintedDeclaration) => string | undefined): string | undefined {
  let out = '';
  for (const node of nodes) {
    if ('at' in node) {
      const inner = write(node.children, text);
      if (inner === undefined) return undefined;
      out += `${node.at}{${inner}}`;
      continue;
    }
    const declarations: string[] = [];
    for (const declaration of node.declarations) {
      const written = text(declaration);
      if (written === undefined) return undefined;
      declarations.push(written);
    }
    out += `${node.selectors}{${declarations.join(';')}}`;
  }
  return out;
}

/** `color:<hex>` when the region's color rule keeps `hex` as a hash and writes it back as given; else undefined. */
function checkedColor(hex: string, important: boolean, properties: ReadonlyMap<string, ValueCheck>): string | undefined {
  const check = properties.get('color');
  const node: CssNode = { type: 'Hash', value: hex.slice(1) };
  if (check === undefined || check([node], new Set()) !== undefined || generate(node) !== hex) return undefined;
  return `color:${hex}${important ? '!important' : ''}`;
}

interface Drop { readonly reason: CssDropReason; readonly text: string; readonly line?: number }
interface Edit { readonly start: number; readonly end: number; readonly text: string }
type RegionResult =
  | { readonly drops: readonly Drop[]; readonly kept?: undefined }
  | { readonly drops: readonly Drop[]; readonly kept: string; readonly css: string; readonly nodes: readonly PaintedNode[]; readonly rules: number };

function sanitizeRegion(source: string, allowed: Allowed, rules: number, room: number): RegionResult {
  const whole = (reason: CssDropReason): RegionResult => ({ drops: [{ reason, text: excerpt(source) }] });
  if (utf8Bytes(source) > CSS_REGION_LIMIT_BYTES) return whole('regionTooLarge');
  if (tooDeep(source)) return whole('parseError');
  try {
    const first = analyze(source, allowed, rules);
    const cleaned = applyEdits(source, first.edits);
    if (cleaned.trim() === '') return { drops: first.drops };
    const bytes = utf8Bytes(cleaned);
    if (bytes > CSS_REGION_LIMIT_BYTES) return whole('regionTooLarge');
    if (bytes > room) return whole('totalTooLarge');
    const second = first.edits.length === 0 ? first : analyze(cleaned, allowed, Number.POSITIVE_INFINITY);
    if (second.drops.length > 0 || second.edits.length > 0) return whole('parseError');
    // The painted text must read back as the checked nodes and can never close its style element.
    const painted = analyze(second.plain, allowed, Number.POSITIVE_INFINITY);
    const same = painted.drops.length === 0 && painted.edits.length === 0 && painted.plain === second.plain && painted.signature === second.signature;
    const css = write(painted.nodes, (declaration) => declaration.text)!;
    if (!same || css.includes('</')) return whole('parseError');
    return { drops: first.drops, kept: cleaned, css, nodes: painted.nodes, rules: second.rules };
  } catch {
    return whole('parseError');
  }
}

const CLOSERS: ReadonlyMap<number, number> = new Map([
  [tokenTypes.Function, tokenTypes.RightParenthesis],
  [tokenTypes.LeftParenthesis, tokenTypes.RightParenthesis],
  [tokenTypes.LeftSquareBracket, tokenTypes.RightSquareBracket],
  [tokenTypes.LeftCurlyBracket, tokenTypes.RightCurlyBracket],
]);

/** Whether `source` nests past CSS_MAX_NESTING. Reads tokens only, so its own work does not depend on the nesting. */
function tooDeep(source: string): boolean {
  const open: number[] = [];
  let deep = false;
  tokenize(source, (type) => {
    const closer = CLOSERS.get(type);
    if (closer !== undefined) {
      open.push(closer);
      if (open.length > CSS_MAX_NESTING) deep = true;
    } else if (open.length > 0 && open[open.length - 1] === type) open.pop();
  });
  return deep;
}

// What a kept part paints: its text, its rules with every selector made a descendant of the scope root, and the nodes it was
// checked as, which the painted text must read back as.
interface Painted { readonly plain: string; readonly nodes: readonly PaintedNode[]; readonly signature: unknown }
interface Analysis { readonly drops: Drop[]; readonly edits: Edit[]; readonly plain: string; readonly nodes: readonly PaintedNode[]; readonly signature: string; readonly rules: number }

// A checked style rule or at-rule as a page gets it, every name already written from its decoded value.
type PaintedNode =
  | { readonly selectors: string; readonly declarations: readonly PaintedDeclaration[] }
  | { readonly at: string; readonly children: readonly PaintedNode[] };
// `literal` is the literal text color a recolor may replace, with its hex: set only in a rule that paints no background of its own.
// `background` is what a background or box-shadow declaration paints under its element's content.
interface PaintedDeclaration {
  readonly text: string;
  readonly important: boolean;
  readonly literal?: { readonly color: Rgba; readonly hex: string };
  readonly background?: BackgroundPaint;
}

// The theme's font families and the region's property allowlist.
interface Allowed { readonly families: ReadonlySet<string>; readonly properties: ReadonlyMap<string, ValueCheck> }

function analyze(source: string, allowed: Allowed, budget: number): Analysis {
  // css-tree does not throw on bad input: it keeps what it could not read as Raw nodes, which are dropped
  const ast = parse(source, { positions: true, parseCustomProperty: false });
  const ctx: Ctx = { source, ...allowed, rulesLeft: budget, rules: 0, drops: [], edits: [] };
  const out = ast.type === 'StyleSheet' ? block(ctx, ast.children.toArray(), undefined) : { plain: '', nodes: [], signature: [] };
  return { drops: ctx.drops, edits: ctx.edits, plain: out.plain, nodes: out.nodes, signature: JSON.stringify(out.signature), rules: ctx.rules };
}

interface Ctx extends Allowed {
  readonly source: string;
  rulesLeft: number;
  // the style rules kept
  rules: number;
  readonly drops: Drop[];
  readonly edits: Edit[];
}

const span = (node: CssNode): { start: number; end: number } => ({ start: node.loc?.start.offset ?? 0, end: node.loc?.end.offset ?? 0 });

function drop(ctx: Ctx, node: CssNode, reason: CssDropReason, text?: string): void {
  const { start, end } = span(node);
  ctx.drops.push({ reason, text: excerpt(text ?? ctx.source.slice(start, end)), ...(node.loc ? { line: node.loc.start.line } : {}) });
}

// A dropped part is cut up to the next part, so its semicolon and the space after it go with it, but never a comment.
function cut(ctx: Ctx, node: CssNode, to: number): void {
  const { start, end } = span(node);
  const comment = ctx.source.slice(end, to).indexOf('/*');
  ctx.edits.push({ start, end: comment < 0 ? Math.max(end, to) : end + comment, text: '' });
}

/** What a list of top-level or at-rule block children paints; `end` is the block's closing brace. */
function block(ctx: Ctx, children: CssNode[], end: number | undefined): Painted {
  let plain = '';
  const nodes: PaintedNode[] = [];
  const signature: unknown[] = [];
  children.forEach((child, i) => {
    const next = children[i + 1];
    let out: Painted | undefined;
    switch (child.type) {
      case 'Comment':
      case 'CDO':
      case 'CDC':
        return;
      case 'Rule':
        out = rule(ctx, child);
        break;
      case 'Atrule':
        out = atrule(ctx, child);
        break;
      default:
        drop(ctx, child, 'parseError');
    }
    if (out === undefined) {
      cut(ctx, child, next ? span(next).start : end ?? span(child).end);
      return;
    }
    plain += out.plain;
    nodes.push(...out.nodes);
    signature.push(out.signature);
  });
  return { plain, nodes, signature };
}

const blockEnd = (ctx: Ctx, node: CssNode): number => {
  const { end } = span(node);
  return ctx.source[end - 1] === '}' ? end - 1 : end;
};

function rule(ctx: Ctx, node: Rule): Painted | undefined {
  if (node.prelude.type !== 'SelectorList') {
    drop(ctx, node, 'parseError');
    return undefined;
  }
  const items = node.prelude.children.toArray();
  const keptItems: Array<Canonical & { readonly source: string; readonly focus: boolean }> = [];
  for (const item of items) {
    if (item.type !== 'Selector') {
      drop(ctx, item, 'parseError');
      continue;
    }
    const reason = selectorReason(item);
    const focus = reason === undefined && showsFocus(item);
    const written = reason === undefined ? canonical(item) : undefined;
    if (reason !== undefined) drop(ctx, item, reason);
    else if (written === undefined) drop(ctx, item, 'parseError');
    else if (written.text.length > CSS_MAX_SELECTOR_CHARS) drop(ctx, item, 'selectorTooLong');
    else keptItems.push({ ...written, source: ctx.source.slice(span(item).start, span(item).end), focus });
  }
  const focus = keptItems.some((item) => item.focus);
  if (keptItems.length === 0) return undefined;
  if (ctx.rulesLeft <= 0) {
    drop(ctx, node, 'tooManyRules', ctx.source.slice(span(node).start, span(node.block).start));
    return undefined;
  }
  ctx.rulesLeft -= 1;
  ctx.rules += 1;
  // joined without a space, so the kept source is never longer than what it was cut from
  if (keptItems.length < items.length) ctx.edits.push({ ...span(node.prelude), text: keptItems.map((item) => item.source).join(',') });
  const children = node.block.children.toArray();
  const parts = children.flatMap((child, i) => {
    const next = children[i + 1];
    // an empty declaration (`;;`) is nothing to Chromium either
    if (child.type === 'Comment' || (child.type === 'Raw' && /^[\s;]*$/.test(child.value))) return [];
    return [{ child, to: next ? span(next).start : blockEnd(ctx, node.block), checked: child.type === 'Declaration' ? declaration(ctx, child) : undefined }];
  });
  const hiding = focus ? focusHiders(parts.flatMap(({ checked }) => (checked !== undefined && 'kept' in checked ? [checked] : []))) : new Set<Checked>();
  const declarations: KeptDeclaration[] = [];
  for (const { child, to, checked } of parts) {
    if (checked !== undefined && 'kept' in checked && !hiding.has(checked)) {
      declarations.push(checked);
      continue;
    }
    if (checked === undefined) drop(ctx, child, child.type === 'Raw' && !child.value.includes('{') ? 'parseError' : 'nestedRule');
    else drop(ctx, child, 'kept' in checked ? 'hidesFocus' : checked.reason);
    cut(ctx, child, to);
  }
  // a rule that paints its own background pairs its color with it, which is the author's to keep
  const ownBackground = declarations.some(({ background }) => background?.paints === true);
  return {
    plain: `${keptItems.map((item) => item.text).join(',')}{${declarations.map((item) => item.kept.text).join(';')}}`,
    nodes: [{
      selectors: keptItems.map((item) => `${SCOPE_DESCENDANT}${item.text}`).join(','),
      declarations: declarations.map(({ kept, important, literal, background }) => ({
        text: kept.text,
        important,
        ...(literal === undefined || ownBackground ? {} : { literal: { color: literal, hex: formatHex(literal) } }),
        ...(background === undefined ? {} : { background }),
      })),
    }],
    signature: ['rule', keptItems.map((item) => item.signature), declarations.map((item) => item.kept.signature)],
  };
}

function atrule(ctx: Ctx, node: Atrule): Painted | undefined {
  const name = asciiLower(decodeCssEscapes(node.name));
  const prelude = node.prelude;
  const head = (): string => ctx.source.slice(span(node).start, node.block ? span(node.block).start : span(node).end);
  if ((name !== 'media' && name !== 'supports' && name !== 'container') || node.block === null) {
    drop(ctx, node, 'atRule', head());
    return undefined;
  }
  const reason = prelude === null || prelude.type === 'Raw' ? 'parseError' : preludeReason(prelude) ?? (name === 'media' && !mediaAllowed(prelude) ? 'mediaFeature' : undefined);
  const written = reason === undefined && prelude !== null ? canonical(prelude) : undefined;
  if (written === undefined) {
    drop(ctx, node, reason ?? 'parseError', head());
    return undefined;
  }
  const inner = block(ctx, node.block.children.toArray(), blockEnd(ctx, node.block));
  return {
    plain: `@${name} ${written.text}{${inner.plain}}`,
    nodes: [{ at: `@${name} ${written.text}`, children: inner.nodes }],
    signature: ['at', name, written.signature, inner.signature],
  };
}

// A condition is only tested, never painted, yet the page receives its text: nothing unread and no URL may ride in it.
function preludeReason(prelude: CssNode): CssDropReason | undefined {
  let reason: CssDropReason | undefined;
  walk(prelude, (child) => {
    if (child.type === 'Raw' || child.type === 'GeneralEnclosed') reason ??= 'parseError';
    else if (child.type === 'Url' || (child.type === 'Function' && URL_FUNCTIONS.has(fnName(child)))) reason ??= 'url';
  });
  return reason;
}

const MEDIA_FEATURES: ReadonlySet<string> = new Set(['prefers-reduced-motion', 'prefers-contrast', 'forced-colors', 'hover', 'pointer']);
const MEDIA_TYPES: ReadonlySet<string> = new Set(['all', 'screen', 'print']);

function mediaAllowed(prelude: CssNode): boolean {
  let ok = true;
  walk(prelude, (node) => {
    switch (node.type) {
      case 'AtrulePrelude':
      case 'MediaQueryList':
      case 'Condition':
      case 'Identifier':
        return;
      case 'MediaQuery': {
        const type = (node as MediaQuery).mediaType;
        if (type !== null && !MEDIA_TYPES.has(asciiLower(decodeCssEscapes(type)))) ok = false;
        return;
      }
      case 'Feature':
        if (!MEDIA_FEATURES.has(asciiLower(decodeCssEscapes(node.name))) || (node.value !== null && node.value.type !== 'Identifier')) ok = false;
        return;
      default:
        ok = false;
    }
  });
  return ok;
}

const BANNED_TYPES: ReadonlySet<string> = new Set(['html', 'body']);
// The pseudo-classes of Selectors Level 4 that take no argument and that Chromium reads, sorted. `:root` and `:scope` are
// left out on purpose, as `:host`, `:host-context()` and `:has()` are below: each reaches outside the content. Chromium
// ignores a whole rule for one name it does not read, so a name is added only with a run of themes-css-safety.spec.ts.
export const ALLOWED_CSS_PSEUDO_CLASSES: readonly string[] = [
  'active', 'any-link', 'autofill', 'checked', 'default', 'defined', 'disabled', 'empty', 'enabled', 'first-child', 'first-of-type', 'focus', 'focus-visible',
  'focus-within', 'fullscreen', 'hover', 'in-range', 'indeterminate', 'invalid', 'last-child', 'last-of-type', 'link', 'modal', 'only-child', 'only-of-type',
  'open', 'optional', 'out-of-range', 'picture-in-picture', 'placeholder-shown', 'popover-open', 'read-only', 'read-write', 'required', 'target', 'user-invalid',
  'user-valid', 'valid', 'visited',
];
const PLAIN_PSEUDO_CLASSES: ReadonlySet<string> = new Set(ALLOWED_CSS_PSEUDO_CLASSES);
// The functional ones, by what Chromium takes as the argument: a selector list, An+B with an optional `of` selector list,
// An+B alone, or one identifier (it refuses a string and a list in `:lang()`).
const PSEUDO_CLASS_FUNCTIONS: ReadonlyMap<string, 'selectors' | 'nthOf' | 'nth' | 'identifier'> = new Map([
  ['is', 'selectors'], ['where', 'selectors'], ['not', 'selectors'],
  ['nth-child', 'nthOf'], ['nth-last-child', 'nthOf'], ['nth-of-type', 'nth'], ['nth-last-of-type', 'nth'],
  ['dir', 'identifier'], ['lang', 'identifier'],
] as const);
// Chromium reads these four with one colon as the pseudo-elements they were in CSS 2.
const LEGACY_PSEUDO_ELEMENTS: ReadonlySet<string> = new Set(['before', 'after', 'first-line', 'first-letter']);
const ALLOWED_PSEUDO_ELEMENTS: ReadonlySet<string> = new Set(['selection', 'placeholder', 'marker']);
const BANNED_CLASS_PREFIXES = ['monaco', 'mtk', 'view-line', 'xterm'] as const;
const BANNED_ATTRIBUTE_PREFIXES = ['data-theme-scope', 'data-theme-stop', 'data-trusted'] as const;
const COMBINATORS: ReadonlySet<string> = new Set([' ', '>', '+', '~']);

/**
 * A type or attribute name as written, split at its namespace bar (`svg|a`, `*|html`, `|a`). No namespace can be declared
 * here, so Chromium voids a whole rule for any prefix but `*` and the empty one: `allowed` is false for those.
 */
function qualified(raw: string): { readonly allowed: boolean; readonly prefix: string; readonly local: string } {
  let bar = -1;
  for (let at = 0; at < raw.length && bar < 0; at += 1) {
    if (raw[at] === '\\') at += 1;
    else if (raw[at] === '|') bar = at;
  }
  if (bar < 0) return { allowed: true, prefix: '', local: raw };
  const prefix = raw.slice(0, bar + 1);
  return { allowed: prefix === '|' || prefix === '*|', prefix, local: raw.slice(bar + 1) };
}

const localName = (raw: string): string => asciiLower(decodeCssEscapes(qualified(raw).local));

// An empty `:is()` or `:where()` is refused too, though Chromium reads it: it is what Chromium makes of an argument it cut.
function pseudoClassAllowed(node: PseudoClassSelector): boolean {
  const name = asciiLower(decodeCssEscapes(node.name));
  if (node.children === null) return PLAIN_PSEUDO_CLASSES.has(name);
  const takes = PSEUDO_CLASS_FUNCTIONS.get(name);
  const argument = node.children.size === 1 ? node.children.first : null;
  if (takes === undefined || argument === null) return false;
  if (takes === 'selectors') return argument.type === 'SelectorList' && !argument.children.isEmpty;
  if (takes === 'identifier') return argument.type === 'Identifier';
  if (argument.type !== 'Nth') return false;
  return argument.selector === null || (takes === 'nthOf' && argument.selector.type === 'SelectorList' && !argument.selector.children.isEmpty);
}

function selectorReason(selector: Selector): CssDropReason | undefined {
  let reason: CssDropReason | undefined;
  const fail = (next: CssDropReason): void => {
    reason ??= next;
  };
  // how many functional pseudo-classes hold the node: Chromium reads a pseudo-element only outside every one
  let nested = 0;
  const leave = (node: CssNode): void => {
    if (node.type === 'PseudoClassSelector') nested -= 1;
  };
  const enter = (node: CssNode): void => {
    switch (node.type) {
      case 'SelectorList':
      case 'IdSelector':
      case 'Nth':
      case 'AnPlusB':
      case 'Identifier':
      case 'String':
        return;
      case 'Selector': {
        // A leading combinator is relative to the scope root inside @scope, and `+ p` or `~ p` would name the root's siblings.
        // A type selector anywhere but first in its compound is two names css-tree read where Chromium reads none.
        // Chromium reads nothing after a pseudo-element but `:window-inactive`, which no specification names.
        let first = true;
        let open = true;
        let ended = false;
        node.children.forEach((child) => {
          const combinator = child.type === 'Combinator';
          if ((combinator && open) || (child.type === 'TypeSelector' && !first)) fail('selector');
          if (ended) fail('selector');
          first = combinator;
          open = combinator;
          ended = child.type === 'PseudoElementSelector';
        });
        if (open) fail('selector');
        return;
      }
      case 'Combinator':
        if (!COMBINATORS.has(node.name)) fail('selector');
        return;
      case 'TypeSelector':
        if (!qualified(node.name).allowed || BANNED_TYPES.has(localName(node.name))) fail('selector');
        return;
      case 'ClassSelector': {
        const name = asciiLower(decodeCssEscapes(node.name));
        if (BANNED_CLASS_PREFIXES.some((prefix) => name.startsWith(prefix))) fail('selector');
        return;
      }
      case 'AttributeSelector':
        if (attributeBanned(node)) fail('selector');
        return;
      case 'PseudoClassSelector': {
        nested += 1;
        if (LEGACY_PSEUDO_ELEMENTS.has(asciiLower(decodeCssEscapes(node.name)))) fail('pseudoElement');
        else if (!pseudoClassAllowed(node)) fail('selector');
        return;
      }
      case 'PseudoElementSelector':
        if (!ALLOWED_PSEUDO_ELEMENTS.has(asciiLower(decodeCssEscapes(node.name))) || node.children !== null) fail('pseudoElement');
        else if (nested > 0) fail('selector');
        return;
      default:
        fail(node.type === 'Raw' ? 'parseError' : 'selector');
    }
  };
  walk(selector, { enter, leave });
  return reason;
}

// Any `class` attribute selector is dropped: a substring match (`[class*="onaco"]`) reaches the classes the selector bans.
// css-tree reads a second name with no matcher before it as flags (`[data-t\72/**/usted]`), which Chromium reads as the name.
function attributeBanned(node: AttributeSelector): boolean {
  const name = localName(node.name.name);
  if (!qualified(node.name.name).allowed || name === 'class' || BANNED_ATTRIBUTE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return node.flags !== null && (node.matcher === null || !ATTRIBUTE_FLAGS.has(asciiLower(decodeCssEscapes(node.flags))));
}

const ATTRIBUTE_FLAGS: ReadonlySet<string> = new Set(['i', 's']);

const FOCUS_PSEUDO_CLASSES: ReadonlySet<string> = new Set(['focus', 'focus-visible', 'focus-within']);

// What a compound asks of focus: the states its own element must be in, the ones a `:not()` rules out for it, and whether
// another element must be in one (an ancestor or sibling named in a selector nested in it).
interface FocusDemand { readonly own: Set<string>; readonly excluded: Set<string>; elsewhere: boolean }

const pseudoName = (node: PseudoClassSelector): string => asciiLower(decodeCssEscapes(node.name));

function compoundsOf(selector: Selector): CssNode[][] {
  const compounds: CssNode[][] = [[]];
  selector.children.forEach((child) => {
    if (child.type === 'Combinator') compounds.push([]);
    else compounds[compounds.length - 1]!.push(child);
  });
  return compounds;
}

function nestedSelectors(node: PseudoClassSelector): Selector[] {
  const argument = node.children?.first;
  const list = argument?.type === 'Nth' ? argument.selector : argument;
  return list?.type === 'SelectorList' ? list.children.toArray().filter((item): item is Selector => item.type === 'Selector') : [];
}

// Reads every positive mention as a demand, however the pseudo-classes around it combine, and as an exclusion only a
// `:not()` item of the compound itself that is the focus pseudo-class alone (`:is(:focus, .x:not(:focus-visible))` still
// matches a visibly focused element): an unread case makes the rule a focus rule, never the other way.
function readCompound(compound: readonly CssNode[], positive: boolean, own: boolean, top: boolean, demand: FocusDemand): void {
  for (const node of compound) {
    if (node.type !== 'PseudoClassSelector') continue;
    const name = pseudoName(node);
    if (FOCUS_PSEUDO_CLASSES.has(name)) {
      if (positive && own) demand.own.add(name);
      else if (positive) demand.elsewhere = true;
      continue;
    }
    const negates = name === 'not';
    for (const item of nestedSelectors(node)) {
      const parts = compoundsOf(item);
      const only = parts.length === 1 && parts[0]!.length === 1 ? parts[0]![0] : undefined;
      if (negates && top && only?.type === 'PseudoClassSelector' && FOCUS_PSEUDO_CLASSES.has(pseudoName(only))) demand.excluded.add(pseudoName(only));
      parts.forEach((part, at) => readCompound(part, negates ? !positive : positive, own && at === parts.length - 1, false, demand));
    }
  }
}

/**
 * Whether a rule with this selector can reach a focus indicator the browser shows. `:focus` alone may be ruled out by a
 * negated focus state (`:focus:not(:focus-visible)`, focus the browser shows no ring for). `:focus-within` never is: it
 * matches the focused element itself, and the app draws a text field's ring on its container. A focus state of another
 * element never is: a focused list draws its ring on the active row.
 */
function showsFocus(selector: Selector): boolean {
  return compoundsOf(selector).some((compound) => {
    const demand: FocusDemand = { own: new Set(), excluded: new Set(), elsewhere: false };
    readCompound(compound, true, true, true, demand);
    if (demand.elsewhere || demand.own.has('focus-visible') || demand.own.has('focus-within')) return true;
    return demand.own.has('focus') && demand.excluded.size === 0;
  });
}

interface KeptDeclaration {
  readonly property: string;
  readonly kept: Canonical;
  readonly important: boolean;
  readonly focus: FocusEffects | undefined;
  // a `color` value's literal color (literalColor)
  readonly literal: Rgba | undefined;
  readonly background: BackgroundPaint | undefined;
}
type Checked = { readonly reason: CssDropReason } | KeptDeclaration;

function declaration(ctx: Ctx, node: Declaration): Checked {
  const property = asciiLower(decodeCssEscapes(node.property));
  const check = ctx.properties.get(property);
  // css-tree keeps any other spelling of `!important` as the word itself; Chromium folds its case and drops anything else
  const important = node.important === true || (typeof node.important === 'string' && asciiLower(decodeCssEscapes(node.important)) === 'important');
  const nodes = node.value.type === 'Raw' ? [] : node.value.children.toArray().filter((child) => child.type !== 'WhiteSpace');
  let reason: CssDropReason | undefined;
  if (check === undefined) reason = 'property';
  // Chromium discards a declaration with no value
  else if (nodes.length === 0 || (typeof node.important === 'string' && !important)) reason = 'parseError';
  else reason = check(nodes, ctx.families);
  // read before canonical() rewrites the names
  const focus = reason === undefined ? focusEffects(property, nodes) : undefined;
  const literal = reason === undefined && property === 'color' ? literalColor(nodes) : undefined;
  const background = reason === undefined ? backgroundOf(property, nodes) : undefined;
  const written = reason === undefined ? canonical(node.value) : undefined;
  if (written === undefined) return { reason: reason ?? 'parseError' };
  // !important is kept: a theme rule needs it against inline styles, and it still loses to an earlier layer's `!important`, the protected layer's first
  const kept = { text: `${property}:${written.text}${important ? '!important' : ''}`, signature: ['declaration', property, important, written.signature] };
  return { property, kept, important, focus, literal, background };
}

// The properties besides box-shadow (insetShadowPaint) that paint a color text may sit on.
const BACKGROUND_PROPERTIES: ReadonlySet<string> = new Set(['background', 'background-color', 'background-image']);
// The background shorthand's and the gradients' own keywords, which name no color.
const NO_COLOR_KEYWORDS: ReadonlySet<string> = new Set([
  'none', 'repeat', 'repeat-x', 'repeat-y', 'no-repeat', 'space', 'round', 'scroll', 'fixed', 'local', 'border-box', 'padding-box', 'content-box', 'text',
  'left', 'right', 'top', 'bottom', 'center', 'auto', 'cover', 'contain', 'to', 'at', 'circle', 'ellipse', 'closest-side', 'closest-corner', 'farthest-side',
  'farthest-corner', 'from', 'in', 'srgb', 'srgb-linear', 'display-p3', 'a98-rgb', 'prophoto-rgb', 'rec2020', 'lab', 'oklab', 'xyz', 'xyz-d50', 'xyz-d65',
  'hsl', 'hwb', 'lch', 'oklch', 'shorter', 'longer', 'increasing', 'decreasing', 'hue',
]);

// What a background or box-shadow declaration paints: whether it paints at all (a color with alpha, a gradient, an image or an
// inset shadow), and the colors text may sit on, each gradient stop and inset shadow included; `colors` is undefined when one
// cannot be told, so nothing is assumed of it.
interface BackgroundPaint { readonly paints: boolean; readonly colors: readonly CssBackground[] | undefined }
const PAINTS_NOTHING: BackgroundPaint = { paints: false, colors: [] };
const UNKNOWN_PAINT: BackgroundPaint = { paints: true, colors: undefined };
// a blend mode paints a color no background declares, so its region's colors cannot be told
const BLENDED: BackgroundPaint = { paints: false, colors: undefined };
const NO_BLEND: ReadonlySet<string> = new Set(['normal', 'initial', 'unset']);

function backgroundOf(property: string, nodes: readonly CssNode[]): BackgroundPaint | undefined {
  if (BACKGROUND_PROPERTIES.has(property)) return wide(nodes) ? widePaint(nodes) : backgroundPaint(nodes);
  if (property === 'box-shadow') return wide(nodes) ? widePaint(nodes) : insetShadowPaint(nodes);
  if (property !== 'background-blend-mode') return undefined;
  return nodes.every((node) => isOperator(node, ',') || NO_BLEND.has(ident(node) ?? '')) ? PAINTS_NOTHING : BLENDED;
}

const widePaint = (nodes: readonly CssNode[]): BackgroundPaint => (ident(nodes[0]) === 'initial' ? PAINTS_NOTHING : UNKNOWN_PAINT);

// An inset shadow paints inside the padding box, over the background and under the content (CSS Backgrounds 3), so text may sit
// on it; an outer one paints outside the border box. A layer with no color paints currentcolor, which cannot be told.
function insetShadowPaint(nodes: readonly CssNode[]): BackgroundPaint {
  const colors: CssBackground[] = [];
  for (const layer of splitCommas(nodes)) {
    const shape = shadowShape(layer);
    if (!shape.inset) continue;
    if (!shape.shaped) return UNKNOWN_PAINT;
    if (!shape.reaches) continue;
    const color = shape.colors.length === 0 ? 'unknown' : backgroundColor(shape.colors[0]!);
    if (color === 'unknown') return UNKNOWN_PAINT;
    if (color !== 'nothing') colors.push(color);
  }
  return { paints: colors.length > 0, colors };
}

function backgroundPaint(nodes: readonly CssNode[]): BackgroundPaint {
  const colors: CssBackground[] = [];
  let paints = false;
  for (const node of nodes) {
    // a data: image's colors cannot be told
    if (node.type === 'Url') return UNKNOWN_PAINT;
    const gradient = node.type === 'Function' && GRADIENTS.has(fnName(node));
    for (const part of gradient ? node.children.toArray() : [node]) {
      const color = backgroundColor(part);
      if (color === 'unknown') return UNKNOWN_PAINT;
      if (color !== 'nothing') colors.push(color);
    }
    paints ||= gradient || colors.length > 0;
  }
  return { paints, colors };
}

/** The color a part of a background value paints, frozen; `nothing` for a part that paints none, `unknown` where it cannot be told. */
function backgroundColor(node: CssNode): CssBackground | 'nothing' | 'unknown' {
  switch (node.type) {
    case 'WhiteSpace':
    case 'Number':
    case 'Dimension':
    case 'Percentage':
    case 'Operator':
      return 'nothing';
    case 'Identifier':
      if (NO_COLOR_KEYWORDS.has(ident(node)!)) return 'nothing';
      break;
    case 'Function': {
      const [name] = node.children.toArray().filter((child) => child.type !== 'WhiteSpace');
      if (fnName(node) === 'var') return tokenVar(node) && name?.type === 'Identifier' ? Object.freeze({ token: decodeCssEscapes(name.name) as TokenName }) : 'unknown';
      break;
    }
    default:
  }
  // currentcolor, a system color, a color function other than plain rgb() or hsl(), and anything else unread are unknown
  const color = literalColor([node]);
  if (color === undefined) return 'unknown';
  return color[3] === 0 ? 'nothing' : Object.freeze({ color: Object.freeze(color) });
}

/** The sRGB color a value names as written: a hex, a named color, or rgb() or hsl() as provenColor reads them; else undefined. */
function literalColor(nodes: readonly CssNode[]): Rgba | undefined {
  const node = nodes.length === 1 ? nodes[0]! : undefined;
  if (node?.type === 'Hash') {
    if (!HEX_COLOR.test(node.value)) return undefined;
    const digits = node.value.length <= 4 ? [...node.value].map((digit) => digit + digit).join('') : node.value;
    return parseHex(`#${digits}`);
  }
  const name = ident(node);
  if (name !== undefined) {
    const hex = CSS_NAMED_COLORS.get(name);
    return hex === undefined ? undefined : parseHex(hex);
  }
  if (node?.type !== 'Function' || !PLAIN_COLOR_FUNCTIONS.has(fnName(node)) || !plainColorFunction(node)) return undefined;
  const args = node.children.toArray().filter((child) => child.type !== 'WhiteSpace');
  const values = args.some((child) => isOperator(child, ',')) ? splitCommas(args).map((group) => group[0]!) : args.filter((child) => !isOperator(child, '/'));
  const [a, b, c, alphaNode] = values as [CssNode, CssNode, CssNode, CssNode | undefined];
  const alpha = alphaNode === undefined ? 1 : alphaValue(alphaNode, undefined)!;
  const unit = (value: CssNode, scale: number): number => Math.min(1, Math.max(0, num((value as { readonly value: string }).value) / (value.type === 'Percentage' ? 100 : scale)));
  if (!fnName(node).startsWith('hsl')) return [unit(a, 255), unit(b, 255), unit(c, 255), alpha];
  // CSS Color 4 hsl-to-rgb
  const degrees = a.type === 'Dimension' ? num(a.value) * ANGLE_DEG[asciiLower(decodeCssEscapes(a.unit))]! : num((a as { readonly value: string }).value);
  const hue = ((degrees % 360) + 360) % 360;
  const [s, l] = [unit(b, 100), unit(c, 100)];
  const channel = (n: number): number => {
    const k = (n + hue / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  const color: Rgba = [channel(0), channel(8), channel(4), alpha];
  // a hue past the largest double reads as Infinity, which leaves every channel NaN
  return color.every(Number.isFinite) ? color : undefined;
}

interface Canonical { readonly text: string; readonly signature: unknown }

// The fields css-tree keeps as written that hold an identifier.
const NAME_FIELDS: Readonly<Record<string, readonly string[]>> = {
  Identifier: ['name'], ClassSelector: ['name'], IdSelector: ['name'], PseudoClassSelector: ['name'], PseudoElementSelector: ['name'],
  Function: ['name'], Feature: ['name'], FeatureFunction: ['feature'], MediaQuery: ['modifier', 'mediaType'], Declaration: ['property'],
};
// Nodes whose own fields are punctuation and numbers, which hold no escape.
const PLAIN_NODES: ReadonlySet<string> = new Set([
  'Selector', 'SelectorList', 'Combinator', 'Nth', 'AnPlusB', 'Value', 'Number', 'Percentage', 'Hash', 'Operator', 'WhiteSpace',
  'AtrulePrelude', 'MediaQueryList', 'Condition', 'FeatureRange', 'SupportsDeclaration', 'Ratio', 'Parentheses', 'Brackets',
]);

/**
 * A checked selector, value or at-rule condition as a page gets it, or undefined when it holds a node this does not know.
 * css-tree keeps names as written and its generator spaces two names apart, which after a hex escape joins them (`n\6f ne` is
 * `none`), so every name is written again from its decoded value: the names painted are the names that were checked.
 */
function canonical(root: CssNode): Canonical | undefined {
  let known = true;
  const stack: unknown[][] = [[]];
  const attributeNames = new Set<CssNode>();
  walk(root, {
    enter(node: CssNode) {
      const entry: unknown[] = [node.type];
      stack[stack.length - 1]!.push(entry);
      stack.push(entry);
      if (!canonicalNode(node, attributeNames)) known = false;
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'type' && key !== 'loc' && (value === null || typeof value !== 'object')) entry.push(key, value);
      }
    },
    leave() {
      stack.pop();
    },
  });
  return known ? { text: generate(root), signature: stack[0] } : undefined;
}

function canonicalNode(node: CssNode, attributeNames: Set<CssNode>): boolean {
  const fields = node as unknown as Record<string, unknown>;
  switch (node.type) {
    case 'TypeSelector': {
      const { prefix, local } = qualified(node.name);
      node.name = `${prefix}${local === '*' ? local : serializeIdentifier(decodeCssEscapes(local))}`;
      return true;
    }
    case 'AttributeSelector': {
      const { prefix, local } = qualified(node.name.name);
      node.name.name = `${prefix}${serializeIdentifier(decodeCssEscapes(local))}`;
      attributeNames.add(node.name);
      if (node.flags !== null) node.flags = asciiLower(decodeCssEscapes(node.flags));
      return true;
    }
    case 'Identifier':
      if (!attributeNames.has(node)) node.name = serializeIdentifier(decodeCssEscapes(node.name));
      return true;
    case 'String':
      Object.assign(node, { type: 'Raw', value: serializeString(node.value) });
      return true;
    case 'Url':
      Object.assign(node, { type: 'Raw', value: `url(${serializeString(node.value)})` });
      return true;
    case 'Dimension': {
      // any other unit is no CSS unit, and one of digits would read back as part of the number
      const unit = decodeCssEscapes(node.unit);
      node.unit = unit;
      return /^[A-Za-z]+$/.test(unit);
    }
    default:
  }
  if (node.type === 'Declaration' && typeof node.important === 'string') return false;
  const names = NAME_FIELDS[node.type];
  if (names === undefined) return PLAIN_NODES.has(node.type) && !Object.values(fields).some((value) => typeof value === 'string' && value.includes('\\'));
  for (const key of names) if (typeof fields[key] === 'string') fields[key] = serializeIdentifier(decodeCssEscapes(fields[key]));
  return true;
}

/** CSSOM's "serialize an identifier": the one spelling of a name, which reads back as that name whatever follows it. */
function serializeIdentifier(name: string): string {
  const chars = [...name];
  let out = '';
  chars.forEach((char, at) => {
    const code = char.codePointAt(0)!;
    const digit = code >= 0x30 && code <= 0x39;
    if (code === 0) out += '\uFFFD';
    else if (code <= 0x1f || code === 0x7f || (digit && (at === 0 || (at === 1 && chars[0] === '-')))) out += `\\${code.toString(16)} `;
    else if (at === 0 && char === '-' && chars.length === 1) out += '\\-';
    else if (code >= 0x80 || digit || char === '-' || char === '_' || /^[A-Za-z]$/.test(char)) out += char;
    else out += `\\${char}`;
  });
  return out;
}

/** CSSOM's "serialize a string", with `</` written `<\/`, the same text, so no string or url can close a style element. */
function serializeString(value: string): string {
  let out = '"';
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code === 0) out += '\uFFFD';
    else if (code <= 0x1f || code === 0x7f) out += `\\${code.toString(16)} `;
    else if (char === '"' || char === '\\') out += `\\${char}`;
    else out += char;
  }
  return `${out}"`.replace(/<\//g, '<\\/');
}

type ValueCheck = (nodes: CssNode[], families: ReadonlySet<string>) => CssDropReason | undefined;

const CSS_WIDE: ReadonlySet<string> = new Set(['inherit', 'initial', 'unset', 'revert', 'revert-layer']);
const ident = (node: CssNode | undefined): string | undefined => (node?.type === 'Identifier' ? asciiLower(decodeCssEscapes(node.name)) : undefined);
const fnName = (node: FunctionNode): string => asciiLower(decodeCssEscapes(node.name));
const num = (raw: string): number => Number(raw);

// px per unit; font-relative units count as their largest likely size so a bound in rem also holds for them.
const LENGTH_PX: Readonly<Record<string, number>> = {
  px: 1, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6, in: 96, pc: 16, pt: 4 / 3,
  em: 16, rem: 16, ex: 16, rex: 16, ch: 16, rch: 16, cap: 16, rcap: 16, ic: 16, ric: 16, lh: 40, rlh: 40,
};
const TIME_MS: Readonly<Record<string, number>> = { s: 1000, ms: 1 };
const ANGLE_DEG: Readonly<Record<string, number>> = { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 };

/** A length in px; undefined for anything that is not one (viewport and container units included). */
function lengthPx(node: CssNode): number | undefined {
  if (node.type === 'Number') return num(node.value) === 0 ? 0 : undefined;
  if (node.type !== 'Dimension') return undefined;
  const factor = LENGTH_PX[asciiLower(decodeCssEscapes(node.unit))];
  return factor === undefined ? undefined : num(node.value) * factor;
}

function timeMs(node: CssNode): number | undefined {
  if (node.type !== 'Dimension') return undefined;
  const factor = TIME_MS[asciiLower(decodeCssEscapes(node.unit))];
  return factor === undefined ? undefined : num(node.value) * factor;
}

interface Grammar {
  // inclusive px bounds of every length; no lengths when absent
  readonly lengths?: { readonly min: number; readonly max: number };
  readonly percentMax?: number;
  // any length, percentage or angle, unbounded (backgrounds)
  readonly anyDimension?: boolean;
  readonly idents?: ReadonlySet<string> | 'any';
  readonly bannedIdents?: ReadonlySet<string>;
  readonly colors?: boolean;
  readonly images?: boolean;
  readonly operators?: string;
  readonly angles?: { readonly min: number; readonly max: number };
  // the most comma-separated layers; unbounded when absent
  readonly layers?: number;
}

const COLOR_FUNCTIONS: ReadonlySet<string> = new Set(['rgb', 'rgba', 'hsl', 'hsla', 'hwb', 'lab', 'lch', 'oklab', 'oklch', 'color', 'color-mix', 'light-dark']);
const GRADIENTS: ReadonlySet<string> = new Set(['linear-gradient', 'radial-gradient', 'conic-gradient', 'repeating-linear-gradient', 'repeating-radial-gradient', 'repeating-conic-gradient']);
const EASING_FUNCTIONS: ReadonlySet<string> = new Set(['cubic-bezier', 'steps', 'linear']);
const URL_FUNCTIONS: ReadonlySet<string> = new Set(['url', 'src']);

/**
 * A var() naming one of Damocles' color tokens, with no fallback: a fallback is never parsed, so it could hide anything. A
 * var() is valid wherever it stands until it is computed, so the token is what is typed: a color in a length's place paints
 * nothing, where a length token would pass every length bound.
 */
function tokenVar(node: FunctionNode, allowed: (name: string) => boolean = isColorToken): boolean {
  const args = node.children.toArray().filter((child) => child.type !== 'WhiteSpace');
  return args.length === 1 && args[0]?.type === 'Identifier' && allowed(decodeCssEscapes(args[0].name));
}

// Every node of a value the grammar admits; nested functions are checked through the same rules.
function checkNodes(nodes: readonly CssNode[], grammar: Grammar): CssDropReason | undefined {
  for (const node of nodes) {
    const reason = checkNode(node, grammar);
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function checkNode(node: CssNode, grammar: Grammar): CssDropReason | undefined {
  switch (node.type) {
    case 'WhiteSpace':
      return undefined;
    case 'Identifier': {
      const name = ident(node)!;
      if (grammar.bannedIdents?.has(name)) return 'valueOutOfRange';
      if (grammar.idents === 'any' || grammar.idents?.has(name) || grammar.colors) return undefined;
      return 'valueOutOfRange';
    }
    case 'Number':
    case 'Dimension': {
      if (grammar.anyDimension) return undefined;
      const px = lengthPx(node);
      if (px !== undefined && grammar.lengths) return px >= grammar.lengths.min && px <= grammar.lengths.max ? undefined : 'valueOutOfRange';
      if (node.type === 'Dimension' && grammar.angles) {
        const factor = ANGLE_DEG[asciiLower(decodeCssEscapes(node.unit))];
        const deg = factor === undefined ? undefined : num(node.value) * factor;
        return deg !== undefined && deg >= grammar.angles.min && deg <= grammar.angles.max ? undefined : 'valueOutOfRange';
      }
      return 'valueOutOfRange';
    }
    case 'Percentage':
      if (grammar.anyDimension) return undefined;
      return grammar.percentMax !== undefined && num(node.value) >= 0 && num(node.value) <= grammar.percentMax ? undefined : 'valueOutOfRange';
    case 'Hash':
      return grammar.colors && HEX_COLOR.test(node.value) ? undefined : 'valueOutOfRange';
    case 'Operator':
      return grammar.operators?.includes(node.value) ? undefined : 'valueOutOfRange';
    case 'Url':
      return grammar.images && node.value.length <= CSS_MAX_DATA_URL_CHARS && isStillDataImage(node.value) ? undefined : 'url';
    case 'Function': {
      const name = fnName(node);
      if (URL_FUNCTIONS.has(name)) return 'url';
      if (name === 'var') return grammar.colors && tokenVar(node) ? undefined : 'function';
      if (grammar.colors && COLOR_FUNCTIONS.has(name)) return checkNodes(node.children.toArray(), COLOR_ARGS);
      if (grammar.images && GRADIENTS.has(name)) return checkNodes(node.children.toArray(), COLOR_ARGS);
      return 'function';
    }
    case 'Raw':
      return 'parseError';
    default:
      return 'valueOutOfRange';
  }
}

const HEX_COLOR = /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

// Channel values, keywords of relative and mixed colors (from, in, r, none, srgb, ...), nested colors and token vars; a
// gradient's arguments are the same.
const COLOR_ARGS: Grammar = { anyDimension: true, idents: 'any', colors: true, operators: ',/' };

/** The alpha a color value paints with, as far as the source fixes it; undefined when it cannot be told. */
function alphaOf(node: CssNode | undefined): number | undefined {
  if (node === undefined) return undefined;
  switch (node.type) {
    case 'Identifier':
      return ident(node) === 'transparent' ? 0 : 1;
    case 'Hash': {
      const hex = node.value;
      if (!HEX_COLOR.test(hex)) return undefined;
      if (hex.length === 4) return parseInt(hex[3]! + hex[3]!, 16) / 255;
      if (hex.length === 8) return parseInt(hex.slice(6), 16) / 255;
      return 1;
    }
    case 'Function':
      return functionAlpha(node);
    default:
      return undefined;
  }
}

const alphaValue = (node: CssNode | undefined, origin: number | undefined): number | undefined => {
  if (node?.type === 'Number') return Math.min(1, Math.max(0, num(node.value)));
  if (node?.type === 'Percentage') return Math.min(1, Math.max(0, num(node.value) / 100));
  if (node?.type === 'Identifier') return ident(node) === 'alpha' ? origin : ident(node) === 'none' ? 0 : undefined;
  return undefined;
};

function splitCommas(nodes: readonly CssNode[]): CssNode[][] {
  const groups: CssNode[][] = [[]];
  for (const node of nodes) {
    if (node.type === 'Operator' && node.value === ',') groups.push([]);
    else if (node.type !== 'WhiteSpace') groups[groups.length - 1]!.push(node);
  }
  return groups;
}

function functionAlpha(node: FunctionNode): number | undefined {
  const name = fnName(node);
  const args = node.children.toArray().filter((child) => child.type !== 'WhiteSpace');
  // a translucent token as a text color shows the wallpaper or page through the text
  if (name === 'var') return tokenVar(node, (token) => isColorToken(token) && !TRANSLUCENT_TOKENS.has(token)) ? 1 : undefined;
  if (name === 'light-dark') {
    const [a, b, ...rest] = splitCommas(args);
    if (rest.length > 0 || a?.length !== 1 || b?.length !== 1) return undefined;
    const alphas = [alphaOf(a[0]), alphaOf(b[0])];
    return alphas.some((alpha) => alpha === undefined) ? undefined : Math.min(...(alphas as number[]));
  }
  if (name === 'color-mix') return mixAlpha(args);
  if (!COLOR_FUNCTIONS.has(name)) return undefined;
  let origin: number | undefined;
  let channels = args;
  if (ident(args[0]) === 'from') {
    origin = alphaOf(args[1]);
    if (origin === undefined) return undefined;
    channels = args.slice(2);
  }
  const slash = channels.findIndex((child) => child.type === 'Operator' && child.value === '/');
  if (slash >= 0) return channels.length === slash + 2 ? alphaValue(channels[slash + 1], origin) : undefined;
  const commas = splitCommas(channels);
  if (commas.length === 4) return commas[3]!.length === 1 ? alphaValue(commas[3]![0], origin) : undefined;
  return origin ?? 1;
}

// color-mix(in <space>, a p1?, b p2?): alpha mixes by the normalized weights, scaled down when they sum below 100%.
function mixAlpha(args: readonly CssNode[]): number | undefined {
  const [method, ...parts] = splitCommas(args);
  if (ident(method?.[0]) !== 'in' || parts.length !== 2) return undefined;
  const mixed = parts.map((part) => {
    const colors = part.filter((child) => child.type !== 'Percentage');
    const weights = part.filter((child) => child.type === 'Percentage');
    if (colors.length !== 1 || weights.length > 1) return undefined;
    return { alpha: alphaOf(colors[0]), weight: weights[0]?.type === 'Percentage' ? num(weights[0].value) : undefined };
  });
  const [a, b] = mixed;
  if (a?.alpha === undefined || b?.alpha === undefined) return undefined;
  const wa = a.weight ?? (b.weight === undefined ? 50 : 100 - b.weight);
  const wb = b.weight ?? 100 - wa;
  const sum = wa + wb;
  if (sum <= 0 || wa < 0 || wb < 0) return undefined;
  return ((a.alpha * wa + b.alpha * wb) / sum) * Math.min(1, sum / 100);
}

const wide = (nodes: readonly CssNode[]): boolean => nodes.length === 1 && CSS_WIDE.has(ident(nodes[0]) ?? '');
const grammar = (rules: Grammar): ValueCheck => (nodes) => {
  if (wide(nodes)) return undefined;
  if (rules.layers !== undefined && splitCommas(nodes).length > rules.layers) return 'valueOutOfRange';
  return checkNodes(nodes, rules);
};
const keywords = (...names: string[]): ValueCheck => grammar({ idents: new Set(names) });
const anyKeywords: ValueCheck = grammar({ idents: 'any' });

const textColor: ValueCheck = (nodes) => {
  if (wide(nodes)) return undefined;
  if (nodes.length !== 1) return 'valueOutOfRange';
  const shape = checkNode(nodes[0]!, { colors: true });
  if (shape !== undefined) return shape;
  const alpha = alphaOf(nodes[0]);
  return alpha !== undefined && alpha >= CSS_MIN_TEXT_ALPHA ? undefined : 'colorAlpha';
};
const anyColor: ValueCheck = grammar({ colors: true });
const BORDER_PX = 4;
const borderWidth = grammar({ lengths: { min: 0, max: BORDER_PX }, idents: new Set(['thin', 'medium']) });
// thick is 5px in Chromium, above the border bound
const borderLine = grammar({ lengths: { min: 0, max: BORDER_PX }, colors: true, bannedIdents: new Set(['thick']) });
const radius = grammar({ lengths: { min: 0, max: 32 }, percentMax: 50, operators: '/' });
const spacing = grammar({ lengths: { min: 0, max: 64 } });
const margin = grammar({ lengths: { min: 0, max: 64 }, idents: new Set(['auto']) });
const gap = grammar({ lengths: { min: 0, max: 64 }, idents: new Set(['normal']) });
const shadow = grammar({ lengths: { min: -24, max: 24 }, colors: true, operators: ',', layers: CSS_MAX_LAYERS });
const background = grammar({ anyDimension: true, idents: 'any', colors: true, images: true, operators: ',/', layers: CSS_MAX_LAYERS });
const outlineOffset = grammar({ lengths: { min: -BORDER_PX, max: BORDER_PX } });

// The theme layer outranks the app's focus rings, so a focus rule is judged on what its declarations leave the focused element
// (docs/invariants.md "Theme CSS and trusted regions"). Each declaration sets each longhand it covers to a value that:
// - paints: Chromium reads it and it shows, at an alpha of at least CSS_MIN_TEXT_ALPHA;
// - restyles: shows if Chromium reads it, and leaves the app's value if it does not (a color this file cannot prove valid);
// - hides: may paint nothing (none, zero size, a see-through color, a CSS-wide keyword, whose value is not this rule's to prove).
type FocusEffect = 'paints' | 'restyles' | 'hides';
type FocusLonghand = 'outline-style' | 'outline-width' | 'outline-color' | 'box-shadow';
type FocusEffects = ReadonlyMap<FocusLonghand, FocusEffect>;
const OUTLINE_LONGHANDS: readonly FocusLonghand[] = ['outline-style', 'outline-width', 'outline-color'];
const EFFECT_ORDER: readonly FocusEffect[] = ['paints', 'restyles', 'hides'];
const weakest = (effects: readonly FocusEffect[]): FocusEffect => EFFECT_ORDER[Math.max(0, ...effects.map((effect) => EFFECT_ORDER.indexOf(effect)))]!;

const OUTLINE_STYLES: ReadonlySet<string> = new Set(['auto', 'none', 'hidden', 'dotted', 'dashed', 'solid', 'double', 'groove', 'ridge', 'inset', 'outset']);
const PAINTED_OUTLINE_STYLES: ReadonlySet<string> = new Set([...OUTLINE_STYLES].filter((style) => style !== 'none' && style !== 'hidden'));
const OUTLINE_WIDTHS: ReadonlySet<string> = new Set(['thin', 'medium', 'thick']);
const PLAIN_COLOR_FUNCTIONS: ReadonlySet<string> = new Set(['rgb', 'rgba', 'hsl', 'hsla']);

const isOperator = (node: CssNode, value: string): boolean => node.type === 'Operator' && node.value === value;
const isAlphaValue = (node: CssNode | undefined): boolean => node?.type === 'Number' || node?.type === 'Percentage';
const isHue = (node: CssNode): boolean => node.type === 'Number' || (node.type === 'Dimension' && ANGLE_DEG[asciiLower(decodeCssEscapes(node.unit))] !== undefined);
const sameKind = (nodes: readonly CssNode[]): boolean => nodes.every((node) => node.type === 'Number') || nodes.every((node) => node.type === 'Percentage');

// rgb() and hsl() as every Chromium reads them: three channels of one kind (hsl: a hue and two percentages) and an optional
// alpha, space-separated with `/` or comma-separated. `none`, relative colors and mixed kinds are left unproven.
function plainColorFunction(node: FunctionNode): boolean {
  const name = fnName(node);
  const args = node.children.toArray().filter((child) => child.type !== 'WhiteSpace');
  const slash = args.findIndex((child) => isOperator(child, '/'));
  const legacy = args.some((child) => isOperator(child, ','));
  if (legacy && slash >= 0) return false;
  const groups = legacy ? splitCommas(args) : [...(slash < 0 ? args : args.slice(0, slash)).map((child) => [child]), ...(slash < 0 ? [] : [args.slice(slash + 1)])];
  if (groups.length !== 3 && groups.length !== 4) return false;
  if (groups.some((group) => group.length !== 1) || (!legacy && slash >= 0 && groups.length !== 4)) return false;
  const [a, b, c, alpha] = groups.map((group) => group[0]!);
  if (alpha !== undefined && !isAlphaValue(alpha)) return false;
  return name.startsWith('hsl') ? isHue(a!) && b!.type === 'Percentage' && c!.type === 'Percentage' : sameKind([a!, b!, c!]);
}

/** Whether Chromium reads the node as a color: a hex, a named color, currentcolor, a color token or a plain rgb() or hsl(). */
function provenColor(node: CssNode): boolean {
  if (node.type === 'Hash') return HEX_COLOR.test(node.value);
  const name = ident(node);
  if (name !== undefined) return name === 'currentcolor' || CSS_NAMED_COLORS.has(name);
  if (node.type !== 'Function') return false;
  if (fnName(node) === 'var') return tokenVar(node);
  return PLAIN_COLOR_FUNCTIONS.has(fnName(node)) && plainColorFunction(node);
}

function colorEffect(node: CssNode): FocusEffect {
  const alpha = alphaOf(node);
  if (alpha === undefined || alpha < CSS_MIN_TEXT_ALPHA) return 'hides';
  return provenColor(node) ? 'paints' : 'restyles';
}

const widthPaints = (node: CssNode): boolean => {
  const px = lengthPx(node);
  return px === undefined ? OUTLINE_WIDTHS.has(ident(node) ?? '') : px > 0;
};

function outlineEffects(nodes: readonly CssNode[]): FocusEffects {
  const styles = nodes.filter((node) => OUTLINE_STYLES.has(ident(node) ?? ''));
  const widths = nodes.filter((node) => lengthPx(node) !== undefined || OUTLINE_WIDTHS.has(ident(node) ?? ''));
  const colors = nodes.filter((node) => !styles.includes(node) && !widths.includes(node));
  // the shorthand sets a style it omits to none, a width to medium and a color to currentcolor
  const effects: Array<[FocusLonghand, FocusEffect]> = [
    ['outline-style', styles.length === 1 && PAINTED_OUTLINE_STYLES.has(ident(styles[0])!) ? 'paints' : 'hides'],
    ['outline-width', widths.every(widthPaints) ? 'paints' : 'hides'],
    ['outline-color', weakest(colors.map(colorEffect))],
  ];
  // a shorthand Chromium may not read proves none of its longhands: it would leave all three as they were
  const read = styles.length <= 1 && widths.length <= 1 && colors.length <= 1 && colors.every(provenColor);
  return new Map(read ? effects : effects.map(([longhand, effect]) => [longhand, effect === 'paints' ? 'restyles' : effect]));
}

// A shadow layer as written: whether it is inset, its color nodes (none for currentcolor), whether its shadow reaches past the
// box that clips it, and whether its lengths, keyword and color are each one Chromium reads in that shape.
interface ShadowShape { readonly inset: boolean; readonly colors: readonly CssNode[]; readonly reaches: boolean; readonly shaped: boolean }

// A shadow reaches past its clip (CSS Backgrounds 3, box-shadow): an outer one outside the border box, where a negative spread
// may shrink the shadow to nothing on a small box; an inset one inside the padding box, where a negative spread grows the hole
// past the box unless the offset outreaches it.
function shadowShape(layer: readonly CssNode[]): ShadowShape {
  const lengths = layer.flatMap((node, at) => (lengthPx(node) === undefined ? [] : [{ px: lengthPx(node)!, at }]));
  const insets = layer.filter((node) => ident(node) === 'inset');
  const colors = layer.filter((node) => lengthPx(node) === undefined && ident(node) !== 'inset');
  const [x = 0, y = 0, blur = 0, spread = 0] = lengths.map((length) => length.px);
  const offset = Math.max(Math.abs(x), Math.abs(y));
  const reaches = blur >= 0 && ((spread >= 0 && offset + blur + spread > 0) || (insets.length > 0 && offset + spread > 0));
  const contiguous = lengths.every((length, i) => i === 0 || length.at === lengths[i - 1]!.at + 1);
  const shaped = lengths.length >= 2 && lengths.length <= 4 && contiguous && insets.length <= 1 && colors.length <= 1;
  return { inset: insets.length > 0, colors, reaches, shaped };
}

// A layer paints a focus ring when its color shows and its shadow reaches past its clip.
function shadowLayer(layer: readonly CssNode[]): { readonly paints: boolean; readonly read: boolean; readonly color: FocusEffect } {
  const { colors, reaches, shaped } = shadowShape(layer);
  const color = weakest(colors.map(colorEffect));
  return { paints: reaches && color !== 'hides', read: shaped && colors.every(provenColor), color };
}

function shadowEffect(nodes: readonly CssNode[]): FocusEffect {
  if (ident(nodes[0]) === 'none') return 'hides';
  const layers = splitCommas(nodes).map(shadowLayer);
  if (!layers.some((layer) => layer.paints)) return 'hides';
  // Chromium reads every layer of the value or none
  return layers.every((layer) => layer.read) && layers.some((layer) => layer.paints && layer.color === 'paints') ? 'paints' : 'restyles';
}

/** What a declaration of a focus property sets each longhand it covers to; undefined for any other property. */
function focusEffects(property: string, nodes: readonly CssNode[]): FocusEffects | undefined {
  const all = (longhands: readonly FocusLonghand[], effect: FocusEffect): FocusEffects => new Map(longhands.map((longhand) => [longhand, effect]));
  const one = nodes.length === 1 ? nodes[0]! : undefined;
  switch (property) {
    case 'outline':
      return wide(nodes) ? all(OUTLINE_LONGHANDS, 'hides') : outlineEffects(nodes);
    case 'outline-style':
      return all([property], one !== undefined && PAINTED_OUTLINE_STYLES.has(ident(one) ?? '') ? 'paints' : 'hides');
    case 'outline-width':
      return all([property], one !== undefined && !wide(nodes) && widthPaints(one) ? 'paints' : 'hides');
    case 'outline-color':
      return all([property], one !== undefined && !wide(nodes) ? colorEffect(one) : 'hides');
    case 'box-shadow':
      return all([property], wide(nodes) ? 'hides' : shadowEffect(nodes));
    default:
      return undefined;
  }
}

/**
 * The declarations a focus rule loses: none when, resolved as the cascade resolves them within the rule, they hide neither
 * the outline nor the shadow, or paint one of the two whole (all three outline longhands, or the shadow) at no lower an
 * importance than what they hide; else every declaration that hides. Why one rule at a time suffices: docs/invariants.md
 * "Theme CSS and trusted regions".
 */
function focusHiders<T extends { readonly important: boolean; readonly focus: FocusEffects | undefined }>(declarations: readonly T[]): ReadonlySet<T> {
  const winners = new Map<FocusLonghand, { readonly effect: FocusEffect; readonly important: boolean }>();
  for (const { important, focus } of declarations) {
    for (const [longhand, effect] of focus ?? []) if (important || !winners.get(longhand)?.important) winners.set(longhand, { effect, important });
  }
  const hidden = [...winners.values()].filter((winner) => winner.effect === 'hides');
  if (hidden.length === 0) return new Set();
  const importantHidden = hidden.some((winner) => winner.important);
  const proves = (longhands: readonly FocusLonghand[]): boolean => longhands.every((longhand) => {
    const winner = winners.get(longhand);
    return winner?.effect === 'paints' && (winner.important || !importantHidden);
  });
  if (proves(OUTLINE_LONGHANDS) || proves(['box-shadow'])) return new Set();
  return new Set(declarations.filter(({ focus }) => [...(focus?.values() ?? [])].includes('hides')));
}

const lineHeight: ValueCheck = (nodes) => {
  if (wide(nodes) || (nodes.length === 1 && ident(nodes[0]) === 'normal')) return undefined;
  const value = nodes.length === 1 ? nodes[0] : undefined;
  return value?.type === 'Number' && num(value.value) >= 1 && num(value.value) <= 2.5 ? undefined : 'valueOutOfRange';
};

// 0.2em at the 16px em the length bounds count with
const letterSpacing = grammar({ lengths: { min: -3.2, max: 3.2 }, idents: new Set(['normal']) });

const fontWeight: ValueCheck = (nodes) => {
  if (wide(nodes)) return undefined;
  const value = nodes.length === 1 ? nodes[0] : undefined;
  if (value?.type === 'Number') return num(value.value) >= 1 && num(value.value) <= 1000 ? undefined : 'valueOutOfRange';
  return checkNodes(nodes, { idents: new Set(['normal', 'bold', 'bolder', 'lighter']) }) ?? (nodes.length === 1 ? undefined : 'valueOutOfRange');
};

const fontStyle = grammar({ idents: new Set(['normal', 'italic', 'oblique']), angles: { min: -90, max: 90 } });

const fontFeatureSettings: ValueCheck = (nodes) => {
  if (wide(nodes) || (nodes.length === 1 && ident(nodes[0]) === 'normal')) return undefined;
  for (const group of splitCommas(nodes)) {
    const [tag, value, ...rest] = group;
    if (tag?.type !== 'String' || !/^[\x20-\x7e]{4}$/.test(tag.value) || rest.length > 0) return 'valueOutOfRange';
    if (value === undefined) continue;
    const ok = value.type === 'Number' ? Number.isInteger(num(value.value)) && num(value.value) >= 0 : ['on', 'off'].includes(ident(value) ?? '');
    if (!ok) return 'valueOutOfRange';
  }
  return undefined;
};

const GENERIC_FAMILIES: ReadonlySet<string> = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong']);

const fontFamily: ValueCheck = (nodes, families) => {
  if (wide(nodes)) return undefined;
  for (const group of splitCommas(nodes)) {
    const [first] = group;
    if (group.length === 1 && first?.type === 'Function') {
      if (fnName(first) === 'var' && tokenVar(first, (name) => name === '--d-font' || name === '--d-mono')) continue;
      return 'fontFamily';
    }
    if (group.length === 1 && first?.type === 'String') {
      if (families.has(asciiLower(first.value))) continue;
      return 'fontFamily';
    }
    if (group.length === 0 || !group.every((node) => node.type === 'Identifier')) return 'fontFamily';
    const name = group.map((node) => decodeCssEscapes((node as { name: string }).name)).join(' ');
    if (group.length === 1 && GENERIC_FAMILIES.has(asciiLower(name))) continue;
    if (!families.has(asciiLower(name))) return 'fontFamily';
  }
  return undefined;
};

const decorationThickness = grammar({ lengths: { min: 0, max: BORDER_PX }, idents: new Set(['auto', 'from-font']) });
const textDecoration = grammar({ lengths: { min: 0, max: BORDER_PX }, colors: true });
const cursor: ValueCheck = grammar({ idents: 'any', bannedIdents: new Set(['none']) });

// Properties a transition may animate: colors only.
const COLOR_PROPERTIES: ReadonlySet<string> = new Set([
  'color', 'background-color', 'border-color', 'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
  'border-block-color', 'border-inline-color', 'border-block-start-color', 'border-block-end-color', 'border-inline-start-color',
  'border-inline-end-color', 'outline-color', 'text-decoration-color', 'caret-color', 'accent-color', 'fill', 'stroke',
]);
const EASING_KEYWORDS: ReadonlySet<string> = new Set(['ease', 'linear', 'ease-in', 'ease-out', 'ease-in-out', 'step-start', 'step-end']);
const MAX_TRANSITION_MS = 300;

const easing = (node: CssNode): boolean => {
  if (node.type === 'Identifier') return EASING_KEYWORDS.has(ident(node)!);
  if (node.type !== 'Function' || !EASING_FUNCTIONS.has(fnName(node))) return false;
  return checkNodes(node.children.toArray(), { anyDimension: true, idents: new Set(['jump-start', 'jump-end', 'jump-none', 'jump-both', 'start', 'end']), operators: ',' }) === undefined;
};
const time = (node: CssNode): boolean => {
  const ms = timeMs(node);
  return ms !== undefined && ms >= 0 && ms <= MAX_TRANSITION_MS;
};

// Only the shorthand: it sets the property with the times, where a longhand alone leaves the property at `all` and the
// longhands of two rules combine. inherit, revert and revert-layer could bring in the app's own transition of every property.
const TRANSITION_KEYWORDS: ReadonlySet<string> = new Set(['none', 'initial', 'unset']);
const transition: ValueCheck = (nodes) => {
  if (nodes.length === 1 && TRANSITION_KEYWORDS.has(ident(nodes[0]) ?? '')) return undefined;
  for (const group of splitCommas(nodes)) {
    let property = 0;
    let times = 0;
    for (const node of group) {
      if (node.type === 'Identifier' && COLOR_PROPERTIES.has(ident(node)!)) property += 1;
      else if (node.type === 'Dimension' && time(node)) times += 1;
      else if (node.type === 'Function' && !EASING_FUNCTIONS.has(fnName(node))) return 'function';
      else if (!easing(node)) return 'valueOutOfRange';
    }
    // without a property the transition animates all
    if (property !== 1 || times > 2) return 'valueOutOfRange';
  }
  return undefined;
};

const sides = (base: string, suffix = ''): string[] => [
  `${base}${suffix}`,
  ...['top', 'right', 'bottom', 'left', 'block', 'inline', 'block-start', 'block-end', 'inline-start', 'inline-end'].map((side) => `${base}-${side}${suffix}`),
];

// The allowlist: every property a theme's CSS may set, with the values it may take (docs/themes.md "Allowed properties").
const PROPERTIES: ReadonlyMap<string, ValueCheck> = new Map<string, ValueCheck>([
  ['color', textColor],
  ...['background', 'background-color', 'background-image', 'background-position', 'background-position-x', 'background-position-y', 'background-size',
    'background-repeat', 'background-origin', 'background-clip', 'background-attachment', 'background-blend-mode'].map((name): [string, ValueCheck] => [name, background]),
  ...sides('border').map((name): [string, ValueCheck] => [name, borderLine]),
  ...sides('border', '-width').map((name): [string, ValueCheck] => [name, borderWidth]),
  ...sides('border', '-style').map((name): [string, ValueCheck] => [name, anyKeywords]),
  ...sides('border', '-color').map((name): [string, ValueCheck] => [name, anyColor]),
  ...['border-radius', 'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
    'border-start-start-radius', 'border-start-end-radius', 'border-end-start-radius', 'border-end-end-radius'].map((name): [string, ValueCheck] => [name, radius]),
  ['border-collapse', keywords('collapse', 'separate')],
  ['border-spacing', grammar({ lengths: { min: 0, max: BORDER_PX } })],
  ['outline', borderLine],
  ['outline-width', borderWidth],
  ['outline-style', anyKeywords],
  ['outline-color', anyColor],
  ['outline-offset', outlineOffset],
  ['box-shadow', shadow],
  ['text-shadow', shadow],
  ...sides('padding').map((name): [string, ValueCheck] => [name, spacing]),
  ...sides('margin').map((name): [string, ValueCheck] => [name, margin]),
  ['gap', gap],
  ['row-gap', gap],
  ['column-gap', gap],
  ['font-weight', fontWeight],
  ['font-style', fontStyle],
  ...['font-variant', 'font-variant-caps', 'font-variant-numeric', 'font-variant-ligatures', 'font-variant-east-asian', 'font-variant-alternates',
    'font-variant-position', 'font-variant-emoji'].map((name): [string, ValueCheck] => [name, anyKeywords]),
  ['font-feature-settings', fontFeatureSettings],
  ['font-family', fontFamily],
  ['letter-spacing', letterSpacing],
  ['line-height', lineHeight],
  ['text-decoration', textDecoration],
  ['text-decoration-line', anyKeywords],
  ['text-decoration-style', anyKeywords],
  ['text-decoration-color', anyColor],
  ['text-decoration-thickness', decorationThickness],
  ['text-decoration-skip-ink', keywords('auto', 'none', 'all')],
  ['text-transform', anyKeywords],
  ['text-align', keywords('start', 'end', 'left', 'right', 'center', 'justify', 'match-parent')],
  ['list-style-type', anyKeywords],
  ['cursor', cursor],
  ['caret-color', anyColor],
  ['accent-color', anyColor],
  ['scrollbar-color', anyColor],
  ['scrollbar-width', keywords('auto', 'thin', 'none')],
  ['transition', transition],
]);

/** Every property the allowlist admits, for docs and the editor. */
export const ALLOWED_CSS_PROPERTIES: readonly string[] = [...PROPERTIES.keys()];

// The allowed properties that change no box's size or position: all a paint-only region may set.
const PAINT_PROPERTIES: ReadonlySet<string> = new Set([
  'color', ...ALLOWED_CSS_PROPERTIES.filter((name) => name.startsWith('background') || (name.startsWith('border') && (name.endsWith('-color') || name.endsWith('-radius')))),
  'outline', 'outline-width', 'outline-style', 'outline-color', 'outline-offset', 'box-shadow', 'text-shadow', 'text-decoration', 'text-decoration-line',
  'text-decoration-style', 'text-decoration-color', 'text-decoration-thickness', 'text-decoration-skip-ink', 'text-align', 'cursor', 'caret-color',
  'accent-color', 'scrollbar-color', 'transition',
]);
const PAINT_ALLOWLIST: ReadonlyMap<string, ValueCheck> = new Map([...PROPERTIES].filter(([name]) => PAINT_PROPERTIES.has(name)));
/** The allowed properties a paint-only region keeps. */
export const PAINT_CSS_PROPERTIES: readonly string[] = [...PAINT_ALLOWLIST.keys()];
// Regions whose themed content shares room with trusted UI, so no themed size there may decide a trusted element's room
// (docs/themes.md "Custom CSS").
const PAINT_ONLY_REGIONS: ReadonlySet<CssRegion> = new Set(['chatChrome']);
// A scope root that holds a safety mark in a box its own layout sizes (the project rail's list) paints only the paint
// declarations of its region's kept CSS; the attribute starts with a banned prefix, so no theme selector names it.
const PAINT_ROOT = '[data-theme-scope-paint]';
// Must list every region a root carrying PAINT_ROOT belongs to (src/desktop/shell/__tests__/trusted-regions.test.ts).
const PAINT_ROOT_REGIONS: ReadonlySet<CssRegion> = new Set(['sidebar']);
const allowlistOf = (region: CssRegion): ReadonlyMap<string, ValueCheck> => (PAINT_ONLY_REGIONS.has(region) ? PAINT_ALLOWLIST : PROPERTIES);

/** A CSS name or string with its escapes decoded as CSS Syntax 3 consumes them (4.3.7), so `\64 isplay` reads as display. */
export function decodeCssEscapes(raw: string): string {
  const chars = [...raw];
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const char = chars[i]!;
    if (char === '\0') {
      out += '\uFFFD';
      continue;
    }
    if (char !== '\\') {
      out += char;
      continue;
    }
    i += 1;
    if (i >= chars.length) {
      out += '\uFFFD';
      break;
    }
    let hex = '';
    while (hex.length < 6 && i < chars.length && /^[0-9a-fA-F]$/.test(chars[i]!)) {
      hex += chars[i];
      i += 1;
    }
    if (hex === '') {
      out += chars[i];
      continue;
    }
    if (chars[i] === '\r' && chars[i + 1] === '\n') i += 1;
    else if (i < chars.length && !/^[ \t\n\r\f]$/.test(chars[i]!)) i -= 1;
    const code = parseInt(hex, 16);
    out += code === 0 || (code >= 0xd800 && code <= 0xdfff) || code > 0x10ffff ? '\uFFFD' : String.fromCodePoint(code);
  }
  return out;
}

// CSS names fold ASCII only: a non-ASCII letter never becomes an ASCII one (Kelvin sign, dotted I).
const asciiLower = (value: string): string => value.replace(/[A-Z]/g, (char) => char.toLowerCase());

const utf8 = new TextEncoder();
const utf8Bytes = (value: string): number => utf8.encode(value).length;

function excerpt(text: string): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  const chars = [...collapsed];
  return chars.length <= CSS_DROPPED_TEXT_CHARS ? collapsed : `${chars.slice(0, CSS_DROPPED_TEXT_CHARS - 1).join('')}…`;
}

function applyEdits(source: string, edits: readonly Edit[]): string {
  let out = '';
  let at = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start)) {
    if (edit.start < at) continue;
    out += source.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + source.slice(at);
}

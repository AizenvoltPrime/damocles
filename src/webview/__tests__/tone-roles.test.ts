import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

// A tone's fills, borders, rings, outlines, shadows and tints take --d-<tone>-fill, the user's exact color at 3:1;
// its text takes --d-<tone>, derived from the fill at 4.5:1. tokens.css maps both to one VS Code color, so it is skipped.
const SRC = path.resolve(__dirname, '..', '..');
const ROOTS = ['webview', path.join('desktop', 'shell'), 'shared'].map((root) => path.join(SRC, root));
const SKIP = [path.join(SRC, 'webview', 'styles', 'tokens.css')];
const EXTENSIONS = new Set(['.vue', '.ts', '.css', '.html']);
const TONES = '(?:accent|success|warning|danger|info|design)';
// A token inside var() or a Tailwind v4 short form such as bg-(--d-accent); `-fill` marks the fill token.
const OCCURRENCE = new RegExp(`(var\\(|-\\()--d-${TONES}(-fill)?(?![\\w-])`, 'g');
const HUE_OCCURRENCE = /(var\(|-\()--d-(?:hue|safety)-(?:blue|green|amber|red|indigo|purple|gray)(-text)?(?![\w-])/g;
const FAINT_OCCURRENCE = /(var\(|-\()--d-faint(-fill)?(?![\w-])/g;

const FILL_UTILITIES = /^(bg|border(-[trblxyse])?|ring(-offset)?|inset-ring|outline|stroke|fill|from|via|to|decoration|divide(-[xy])?|shadow|inset-shadow|drop-shadow|accent)$/;
const TEXT_UTILITIES = /^(text|caret|placeholder)$/;
// CSS properties, JS style keys (kebab-cased), SVG attributes and the custom properties that carry a fill.
const FILL_PROPS = /^(background(-color|-image)?|border(-[a-z]+)*|outline(-color)?|box-shadow|fill|stroke|stop-color|text-decoration(-color)?|accent-color|column-rule(-color)?|scrollbar-color|--tone|--qd-color|--qd-peek-color|--qd-merge|--attention-ring|--ring|--primary|--destructive|--chart-\d+|--color-(success|warning|error|info))$/;
const TEXT_PROPS = /^(color|caret-color|-webkit-text-fill-color|foreground)$/;

// d-ring, d-sweep-bar and d-sheen (motion.css) and SlidingIndicator paint a fill from --tone.
const HELPER = /(?<![\w-])(d-ring|d-sweep-bar|d-sheen)(?![\w-])/g;
const INDICATOR = /<SlidingIndicator(?![\w-])|(?<![\w-])indicator-class=|(?<![\w-])indicatorClass:\s*['"`]/g;
const TONE_TEXT = new RegExp(`(?<![\\w-])text-(\\(|\\[[^\\]]*var\\()--d-${TONES}(-text)?(?![\\w-])`);

type Role = 'fill' | 'text' | 'other';

/** The line holding `at`, widened to its opening tag when that tag spans lines. */
function elementAround(source: string, at: number): string {
  const lineStart = source.lastIndexOf('\n', at) + 1;
  const lineEnd = source.indexOf('\n', at) === -1 ? source.length : source.indexOf('\n', at);
  const open = [...source.slice(0, lineEnd).matchAll(/^[ \t]*<[A-Za-z]/gm)].at(-1)?.index ?? lineStart;
  const closed = /\/?>[ \t]*\r?$/m.exec(source.slice(open));
  const close = closed ? open + closed.index + closed[0].length : lineEnd;
  return close >= at ? source.slice(Math.min(open, lineStart), Math.max(close, lineEnd)) : source.slice(lineStart, lineEnd);
}

const readBack = (s: string, end: number, chars: RegExp): string => {
  let start = end;
  while (start > 0 && chars.test(s[start - 1]!)) start--;
  return s.slice(start, end);
};

function classify(name: string, utility: boolean): Role {
  if (utility) return FILL_UTILITIES.test(name) ? 'fill' : TEXT_UTILITIES.test(name) ? 'text' : 'other';
  const prop = name.startsWith('--') ? name : name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  return FILL_PROPS.test(prop) ? 'fill' : TEXT_PROPS.test(prop) ? 'text' : 'other';
}

/**
 * The role of the token at `at`: a short form's utility, or, walking back from a var() out of any enclosing function, the
 * arbitrary-value utility (`bg-[...]`), arbitrary property (`[--x:...]`), declaration or style key (`prop:`) or attribute (`attr=`).
 */
function roleAt(s: string, at: number, shortForm: boolean): Role {
  if (shortForm) return classify(readBack(s, at, /[a-z0-9-]/), true);
  let depth = 0;
  for (let j = at - 1; j >= 0; j--) {
    const c = s[j]!;
    if (c === ')' || c === ']') depth++;
    else if (c === '(') depth = Math.max(0, depth - 1);
    else if (c === '[') {
      if (depth > 0) depth--;
      else return s[j - 1] === '-' ? classify(readBack(s, j - 1, /[a-z0-9-]/), true) : 'other';
    } else if (depth === 0 && (c === ':' || c === '=')) {
      let k = j;
      while (k > 0 && /[\s'"]/.test(s[k - 1]!)) k--;
      return classify(readBack(s, k, /[A-Za-z0-9-]/), false);
    } else if (depth === 0 && /[;{}\n]/.test(c)) return 'other';
  }
  return 'other';
}

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sourceFiles(full);
    return EXTENSIONS.has(path.extname(entry.name)) && !SKIP.includes(full) ? [full] : [];
  });
}

interface Use { readonly where: string; readonly token: string; readonly fill: boolean; readonly role: Role }

function uses(): Use[] {
  return ROOTS.flatMap(sourceFiles).flatMap((file) => {
    const source = fs.readFileSync(file, 'utf8');
    return [...source.matchAll(OCCURRENCE)].map((match) => {
      const line = source.slice(0, match.index).split('\n').length;
      return { where: `${path.relative(SRC, file)}:${line}`, token: match[0], fill: match[2] !== undefined, role: roleAt(source, match.index, match[1] === '-(') };
    });
  });
}

// A round `bg-current` dot paints the text color its nearest colored ancestor sets, which a tone class or a script value
// bound to `:class` may hold; a faint one would paint adapted faint text (D124).
const FAINT_TEXT = /(?<![\w-])text-\(--d-faint(?:-text)?\)|(?<![\w-])d-tone-faint(?![\w-])/;
const TEXT_COLOR = /(?<![\w-])text-[([]|(?<![\w-])d-(?:tone|hue)-[a-z]/;
const TAG = /<(\/?)([A-Za-z][\w.-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const VOID_TAGS = new Set(['area', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);

interface Tag { readonly attrs: string; readonly name: string }

const attribute = (attrs: string, name: string): string => new RegExp(`(?<![\\w:-])${name}="([^"]*)"`).exec(attrs)?.[1] ?? '';

/** The top-level declaration of `name` in `script`, up to its `;` or its closing brace at the end of a line. */
function declaration(script: string, name: string): string {
  const found = new RegExp(`(?:const|let|function)\\s+${name.replaceAll('$', '\\$')}(?![\\w$])`).exec(script);
  if (!found) return '';
  let depth = 0;
  for (let i = found.index; i < script.length; i++) {
    const c = script[i]!;
    if ('({['.includes(c)) depth++;
    else if (')}]'.includes(c)) {
      depth--;
      if (depth === 0 && c === '}' && /^[ \t]*\r?\n/.test(script.slice(i + 1))) return script.slice(found.index, i + 1);
    } else if (depth === 0 && c === ';') return script.slice(found.index, i);
  }
  return script.slice(found.index);
}

/** A tag's static class and its `:class` binding, with the script declarations the binding names. */
function classText(tag: Tag, script: string): string {
  const bound = attribute(tag.attrs, ':class');
  const names = new Set(bound.match(/[A-Za-z_$][\w$]*/g) ?? []);
  return [attribute(tag.attrs, 'class'), bound, ...[...names].map((name) => declaration(script, name))].join('\n');
}

/** Each round `bg-current` element of an SFC's template, with its own tag and those enclosing it, innermost first. */
function currentDots(source: string): Array<{ readonly at: number; readonly chain: readonly Tag[] }> {
  const start = source.indexOf('<template>');
  const end = source.lastIndexOf('</template>');
  if (start === -1 || end === -1) return [];
  const template = source.slice(0, end).replace(/<!--[\s\S]*?-->/g, (comment) => ' '.repeat(comment.length));
  const stack: Tag[] = [];
  const dots: Array<{ at: number; chain: Tag[] }> = [];
  const tags = new RegExp(TAG.source, 'g');
  tags.lastIndex = start + '<template>'.length;
  for (let match = tags.exec(template); match; match = tags.exec(template)) {
    const [, close, name, attrs] = match as unknown as [string, string, string, string];
    if (close) {
      const open = stack.map((tag) => tag.name).lastIndexOf(name);
      if (open >= 0) stack.length = open;
      continue;
    }
    const tag = { name, attrs };
    const own = attribute(attrs, 'class');
    if (/(?<![\w-])bg-current(?![\w-])/.test(own) && /(?<![\w-])rounded-(?:full|9)(?![\w-])/.test(own)) dots.push({ at: match.index, chain: [tag, ...[...stack].reverse()] });
    if (!attrs.trimEnd().endsWith('/') && !VOID_TAGS.has(name)) stack.push(tag);
  }
  return dots;
}

/** Where a round `bg-current` element sits under a faint text color. */
function dotsUnderFaint(source: string): number[] {
  const script = [...source.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((match) => match[1]).join('\n');
  return currentDots(source).flatMap(({ at, chain }) => {
    const colored = chain.map((tag) => classText(tag, script)).find((text) => TEXT_COLOR.test(text));
    return colored !== undefined && FAINT_TEXT.test(colored) ? [at] : [];
  });
}

describe('tone roles', () => {
  const found = uses();

  it('finds the renderer uses at all', () => {
    // Guards the scan itself: a moved root or a broken classifier would otherwise pass vacuously.
    expect(found.filter((use) => use.fill && use.role === 'fill').length).toBeGreaterThan(500);
    expect(found.filter((use) => !use.fill && use.role === 'text').length).toBeGreaterThan(300);
  });

  it('classifies the forms a tone token takes', () => {
    const role = (s: string): Role => roleAt(s, s.indexOf('--d-') - (s.includes('var(--d-') ? 4 : 2), !s.includes('var(--d-'));
    expect(role('hover:bg-(--d-accent)/15')).toBe('fill');
    expect(role('focus-visible:ring-(--d-accent)')).toBe('fill');
    expect(role('border-[color-mix(in_srgb,var(--d-warning)_45%,var(--d-border))]')).toBe('fill');
    expect(role('shadow-[inset_0_0_0_1px_var(--d-accent)]')).toBe('fill');
    expect(role('[--attention-ring:var(--d-accent)]')).toBe('fill');
    expect(role('[--tone:var(--d-accent-fill)]')).toBe('fill');
    expect(role('[--tone:color-mix(in_srgb,var(--d-accent-fill)_16%,var(--d-card))]')).toBe('fill');
    expect(role('  background-color: color-mix(in srgb, var(--d-accent) 12%, transparent);')).toBe('fill');
    expect(role(':style="{ borderColor: `color-mix(in srgb, var(--d-info) 45%, var(--d-border))` }"')).toBe('fill');
    expect(role('<circle stroke="var(--d-accent)"')).toBe('fill');
    expect(role('text-(--d-accent)')).toBe('text');
    expect(role('placeholder:text-[color-mix(in_srgb,var(--d-danger)_70%,var(--d-text))]')).toBe('text');
    expect(role("{ color: 'var(--d-accent)' }")).toBe('text');
    expect(role('  --primary: var(--d-accent);')).toBe('fill');
    expect(role('  --chart-2: var(--d-success);')).toBe('fill');
    expect(role('  --color-warning: var(--d-warning);')).toBe('fill');
  });

  it('puts no plain tone token in a fill position', () => {
    expect(found.filter((use) => !use.fill && use.role === 'fill').map((use) => `${use.where} ${use.token}`)).toEqual([]);
  });

  it('puts no -fill token in a text position', () => {
    expect(found.filter((use) => use.fill && use.role === 'text').map((use) => `${use.where} ${use.token}`)).toEqual([]);
  });

  // A hue's mark is --d-hue-<hue> at 3:1, its text --d-hue-<hue>-text at 4.5:1 on its tint.
  it('puts a hue token only in a fill position and a hue text token only in a text position', () => {
    const hues = ROOTS.flatMap(sourceFiles).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(HUE_OCCURRENCE)].map((match) => ({
        where: `${path.relative(SRC, file)}:${source.slice(0, match.index).split('\n').length} ${match[0]}`,
        text: match[2] !== undefined,
        role: roleAt(source, match.index, match[1] === '-('),
      }));
    });
    expect(hues.filter((use) => !use.text && use.role === 'fill').length).toBeGreaterThanOrEqual(7);
    expect(hues.filter((use) => use.text && use.role === 'text').length).toBeGreaterThanOrEqual(7);
    expect(hues.filter((use) => (use.text ? use.role === 'fill' : use.role === 'text')).map((use) => use.where)).toEqual([]);
  });

  // Faint text adapts over a wallpaper; toggle tracks and status dots must not, so they take --d-faint-fill.
  it('puts --d-faint only in a text position and --d-faint-fill only in a fill position', () => {
    const faint = ROOTS.flatMap(sourceFiles).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(FAINT_OCCURRENCE)].map((match) => ({
        where: `${path.relative(SRC, file)}:${source.slice(0, match.index).split('\n').length} ${match[0]}`,
        fill: match[2] !== undefined,
        role: roleAt(source, match.index, match[1] === '-('),
      }));
    });
    expect(faint.filter((use) => use.fill && use.role === 'fill').length).toBeGreaterThanOrEqual(10);
    expect(faint.filter((use) => !use.fill && use.role === 'text').length).toBeGreaterThan(300);
    expect(faint.filter((use) => (use.fill ? use.role === 'text' : use.role === 'fill')).map((use) => use.where)).toEqual([]);
  });

  it('gives no status dot the faint text color through currentColor', () => {
    const sample = '<template>\n  <span :class="tone">\n    <span class="size-1.5 rounded-full bg-current" />\n  </span>\n</template>\n<script setup lang="ts">\nconst tone = \'text-(--d-faint-text)\';\n</script>\n';
    expect(dotsUnderFaint(sample)).toHaveLength(1);
    expect(dotsUnderFaint(sample.replace('--d-faint-text', '--d-success'))).toEqual([]);
    const vue = ROOTS.flatMap(sourceFiles).filter((file) => file.endsWith('.vue'));
    expect(vue.reduce((count, file) => count + currentDots(fs.readFileSync(file, 'utf8')).length, 0)).toBeGreaterThan(3);
    const misuses = vue.flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return dotsUnderFaint(source).map((at) => `${path.relative(SRC, file)}:${source.slice(0, at).split('\n').length}`);
    });
    expect(misuses).toEqual([]);
  });

  it('gives a motion helper beside a tone text class its fill through --tone', () => {
    const misuses = ROOTS.flatMap(sourceFiles).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(HELPER)]
        .filter((match) => {
          const element = elementAround(source, match.index);
          return TONE_TEXT.test(element) && !element.includes('--tone:');
        })
        .map((match) => `${path.relative(SRC, file)}:${source.slice(0, match.index).split('\n').length} ${match[0]}`);
    });
    expect(misuses).toEqual([]);
  });

  it('colors a sliding indicator through --tone, never a text class', () => {
    const sites = ROOTS.flatMap(sourceFiles).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(INDICATOR)].map((match) => ({
        where: `${path.relative(SRC, file)}:${source.slice(0, match.index).split('\n').length}`,
        // the indicator's own tag, or the line of the attribute or key that carries its class to SegmentedToggle
        element: match[0].startsWith('<') ? elementAround(source, match.index) : source.slice(match.index, source.indexOf('\n', match.index)),
      }));
    });
    expect(sites.length).toBeGreaterThan(20);
    expect(sites.filter((site) => /(?<![\w-])text-[([]/.test(site.element)).map((site) => site.where)).toEqual([]);
  });

  it('uses the shadcn and status color aliases, which are fills, only as fills', () => {
    const aliasText = /(?<![\w-])(text|caret|placeholder)-(primary|destructive|success|warning|error|info)(?![\w-])/g;
    const aliasVarText = /(?<![\w-])color:\s*var\(--(primary|destructive|color-(?:primary|destructive|success|warning|error|info))\)/g;
    const misuses = ROOTS.flatMap(sourceFiles).flatMap((file) => {
      const source = fs.readFileSync(file, 'utf8');
      return [...source.matchAll(aliasText), ...source.matchAll(aliasVarText)].map(
        (match) => `${path.relative(SRC, file)}:${source.slice(0, match.index).split('\n').length} ${match[0]}`,
      );
    });
    expect(misuses).toEqual([]);
  });
});

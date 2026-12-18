import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = join(__dirname, '..', '..', '..');
const REFERENCE_KEYFRAMES = [
  'd-pop', 'd-up', 'd-fade', 'd-zoom', 'd-spin', 'd-pulse', 'd-blink', 'd-slide', 'nt-in',
  'o-zoom', 'o-fade', 'o-up', 'o-sweep', 'o-grow', 'o-bar', 'd-shimmer', 'd-ring', 'o-glint', 'o-glint-hold',
  'o-zoom-out', 'o-fade-out', 'o-up-out', 'd-pop-out', 'd-pop-top', 'd-pop-top-out',
];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') return [];
    if (statSync(path).isDirectory()) return files(path);
    return /\.(css|vue|ts)$/.test(name) ? [path] : [];
  });
}

const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');

/**
 * Plan section 7 Animation: motion.css is the one motion source for the webview, the shell page and the overlay, and
 * the reduced-motion rules zero animation-delay, so a staggered entrance never leaves a row hidden.
 */
describe('motion source', () => {
  it('defines every reference keyframe in motion.css, and no other renderer source defines any keyframe', () => {
    const motion = read('src/webview/styles/motion.css');
    for (const name of REFERENCE_KEYFRAMES) expect(motion).toContain(`@keyframes ${name}{`);

    const elsewhere = [...files(join(ROOT, 'src/webview')), ...files(join(ROOT, 'src/desktop'))]
      .filter((path) => !path.endsWith(join('styles', 'motion.css')))
      .flatMap((path) => [...readFileSync(path, 'utf8').matchAll(/@keyframes\s+([\w-]+)/g)].map(([, name]) => `${relative(ROOT, path)}: ${name}`));
    expect(elsewhere).toEqual([]);
  });

  it('leaves no renderer source on tailwindcss-animate or a Tailwind animation utility, built in or arbitrary', () => {
    // Only class tokens: motion.css's own `d-fade-in` and Tailwind's `cursor-zoom-in` are preceded by a hyphen.
    const utility = /(?<![\w-])(?:animate-[\w[]+|(?:fade|zoom|spin)-(?:in|out)|slide-(?:in-from|out-to)-[a-z]+)(?!\w)/g;
    const offenders = [...files(join(ROOT, 'src/webview')), ...files(join(ROOT, 'src/desktop'))]
      .flatMap((path) => [...readFileSync(path, 'utf8').matchAll(utility)].map(([name]) => `${relative(ROOT, path)}: ${name}`));
    expect(offenders).toEqual([]);
    expect(read('src/webview/style.css')).not.toContain('tailwindcss-animate');
  });

  it('is imported by the stylesheet the webview, the shell page and the overlay all load', () => {
    expect(read('src/webview/style.css')).toContain('@import "./styles/motion.css" layer(app);');
    expect(read('src/desktop/shell/style.css')).toContain('@import "../../webview/style.css";');
    expect(read('src/desktop/shell/overlay/overlay.css')).toContain('@import "../style.css";');
  });

  it('zeroes animation durations and delays under both reduced-motion rules', () => {
    const style = read('src/webview/style.css');
    const blocks = [
      style.slice(style.indexOf('@media (prefers-reduced-motion: reduce)'), style.indexOf('[data-reduced-motion] *,')),
      style.slice(style.indexOf('[data-reduced-motion] *,')),
    ];
    for (const block of blocks) {
      expect(block).toMatch(/animation-duration:\s*0\.001ms !important/);
      expect(block).toMatch(/animation-delay:\s*0s !important/);
    }
  });

  // d-draw moves a sparkline's stroke-dashoffset, the one way an SVG line draws itself (the mockup's keyframe); a trusted strip
  // under the title bar opens and closes by its height, since a fade or a scale would hold its visibility check and the rows
  // under it would jump, and a settings panel the user toggles reuses those keyframes; a collapsing starred group's tabs, and an
  // expanding one's count, fold by their width, so what follows closes up as they go
  it('animates only opacity and transform, except the reference shimmer, the sparkline draw, the strip height and the starred group\'s fold', () => {
    const motion = read('src/webview/styles/motion.css');
    const offenders = [...motion.matchAll(/@keyframes ([\w-]+)\{(.*)\}\s*$/gm)]
      .filter(([, name]) => !['d-shimmer', 'd-draw', 'd-strip-open', 'd-strip-close', 'd-fold-out', 'd-fold-in', 'd-count-out'].includes(name!))
      .flatMap(([, name, body = '']) => [...body.matchAll(/([a-z-]+):/g)].map(([, prop]) => prop).filter((prop) => prop !== 'opacity' && prop !== 'transform').map((prop) => `${name}: ${prop}`));
    expect(offenders).toEqual([]);
  });

  // an animation outranks an inline style, and a filling one keeps its last transform, so the bound value never shows
  it('puts no transform-animating motion class on an element whose inline style sets its transform', () => {
    const motion = read('src/webview/styles/motion.css');
    const movesTransform = new Set([...motion.matchAll(/@keyframes ([\w-]+)\{(.*)\}\s*$/gm)].filter(([, , body = '']) => body.includes('transform:')).map(([, name]) => name));
    const classes = new Set([...motion.matchAll(/\.([\w-]+)\{[^}]*animation:([\w-]+)/g)].filter(([, , keyframe]) => movesTransform.has(keyframe!)).map(([, name]) => name));
    const offenders = files(join(ROOT, 'src')).filter((path) => path.endsWith('.vue')).flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/<[a-zA-Z][\s\S]*?(?<![=-])>/g)]
        .map(([tag]) => tag)
        .filter((tag) => /:style="[^"]*transform:/.test(tag) && !/:style="[^"]*animation: 'none'/.test(tag))
        .flatMap((tag) => (/\sclass="([^"]*)"/.exec(tag)?.[1] ?? '').split(/\s+/).filter((name) => classes.has(name)))
        .map((name) => `${relative(ROOT, path)}: ${name}`));
    expect(classes.size).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });

  // motion.css sits in the app layer, after the utilities, so its position beats any Tailwind position utility on the same element
  it('puts no other Tailwind position utility on an element whose motion class sets position', () => {
    const motion = read('src/webview/styles/motion.css');
    const positioned = new Map([...motion.matchAll(/(?:^|[},])\s*\.([\w-]+)\{[^}]*\bposition:(\w+)/gm)].map(([, name, value]) => [name!, value!]));
    const utility = /^(?:static|relative|absolute|fixed|sticky)$/;
    const offenders = [...files(join(ROOT, 'src/webview')), ...files(join(ROOT, 'src/desktop'))].filter((path) => path.endsWith('.vue')).flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/<[a-zA-Z][\s\S]*?(?<![=-])>/g)]
        .map(([tag]) => [...tag.matchAll(/\s:?class="([^"]*)"/g)].flatMap(([, value = '']) => value.replace(/[{}'`,:[\]]/g, ' ').split(/\s+/)))
        .flatMap((names) => names.filter((name) => positioned.has(name)).flatMap((motionClass) =>
          names.filter((name) => utility.test(name) && name !== positioned.get(motionClass)).map((name) => `${relative(ROOT, path)}: ${motionClass} ${name}`))));
    expect(positioned.get('d-ring')).toBe('relative');
    expect(positioned.get('d-sweep-bar')).toBe('relative');
    expect(offenders).toEqual([]);
  });

  // Each rule is matched with its spacing made uniform, so a reformat of the stylesheet changes nothing here: one space
  // wherever the source has any, and none around braces, semicolons and commas, after a colon or inside parentheses. The
  // space left between two selectors is the descendant combinator, which a compound selector lacks.
  const squeezed = (path: string): string => read(path).replace(/\s+/g, ' ').replace(/ ?([{};,]) ?/g, '$1').replace(/([:(]) /g, '$1').replace(/ \)/g, ')');

  it('steps a character strip by its whole width, and nothing else', () => {
    const motion = squeezed('src/webview/styles/motion.css');
    expect(motion).toContain('@keyframes d-sprite{from{transform:translateX(0)}to{transform:translateX(-100%)}}');
    expect(motion).toContain('.d-sprite{animation:d-sprite var(--sprite-duration,1s) steps(var(--sprite-frames,1)) infinite}');
  });

  it('stops a character strip under reduce motion, either source, under forced colors, and away from the pointer in hover mode', () => {
    const motion = squeezed('src/webview/styles/motion.css');
    expect(motion).toContain('@media (prefers-reduced-motion:reduce){.d-sprite{animation:none}}');
    expect(motion).toContain('[data-reduced-motion] .d-sprite{animation:none}');
    expect(motion).toContain('@media (forced-colors:active){.d-sprite{animation:none}}');
    expect(motion).toContain('.d-sprite[data-sprite-hover]:not(:hover,[data-character-host]:hover .d-sprite){animation:none}');
  });

  // the shell's own stylesheet swaps an animated image for its still frame under the pointer; the same three conditions hold it
  it('keeps an animated character on its still frame under reduce motion, either source, and under forced colors', () => {
    const shell = squeezed('src/desktop/shell/style.css');
    const still = '.project-character:hover .project-character-still,[data-character-host]:hover .project-character-still{display:block;}';
    const moving = '.project-character:hover .project-character-moving,[data-character-host]:hover .project-character-moving{display:none;}';
    expect(shell).toContain(`@media (prefers-reduced-motion:reduce),(forced-colors:active){${still}${moving}}`);
    expect(shell).toContain('[data-reduced-motion] .project-character:hover .project-character-still,[data-reduced-motion] [data-character-host]:hover .project-character-still{display:block;}');
    expect(shell).toContain('[data-reduced-motion] .project-character:hover .project-character-moving,[data-reduced-motion] [data-character-host]:hover .project-character-moving{display:none;}');
    // the holds come after the swap they hold, which has the same specificity
    expect(shell.indexOf('@media (prefers-reduced-motion:reduce),(forced-colors:active){.project-character:hover')).toBeGreaterThan(shell.indexOf('[data-character-host]:hover .project-character-moving{display:block;}'));
  });

  // reduce motion, either source, is the page stylesheet's rule for every transition; forced colors has no such rule
  it('eases the selected character\'s outline and the letter\'s ring with --ease-out, and not at all under forced colors or reduce motion', () => {
    const shell = squeezed('src/desktop/shell/style.css');
    expect(shell).toContain('.project-character{transition:filter 0.2s var(--ease-out);}');
    // the letter's own rule, not one of a descendant or of another state
    expect(shell).toMatch(/(?:^|[}/] ?)\.project-avatar\{[^}]*transition:box-shadow 0\.2s var\(--ease-out\);\}/);
    expect(shell).toContain('@media (forced-colors:active){.project-avatar,.project-character{--avatar-mark:Highlight;transition:none;}');
    const page = squeezed('src/webview/style.css');
    expect(page).toMatch(/@media \(prefers-reduced-motion:reduce\)\{\*,\*::before,\*::after\{[^}]*transition-duration:0\.001ms !important;/);
    expect(page).toMatch(/\[data-reduced-motion\] \*,\[data-reduced-motion\] \*::before,\[data-reduced-motion\] \*::after\{[^}]*transition-duration:0\.001ms !important;/);
  });

  it('keeps the easing curves outside the --d- token family', () => {
    const motion = read('src/webview/styles/motion.css');
    expect(motion).toContain('--ease-out: cubic-bezier(.2,.8,.2,1);');
    expect(motion).toContain('--ease-spring: cubic-bezier(.3,.7,.3,1.3);');
    expect(motion).not.toMatch(/--d-[a-z]/);
  });
});

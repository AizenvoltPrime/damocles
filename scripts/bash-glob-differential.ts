// Compares src/core/pi-session/bash-glob.ts with GNU bash on random patterns and names (docs/bash-glob.md, "Checking against bash").
// Run: node scripts/bash-glob-differential.ts [pairs] [seed]. BASH_GLOB_BASH names another bash binary by absolute path.
// Exits 1 on any mismatch. Writes only below a fresh temporary folder, which it removes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { bashGlobMatch } from '../src/core/pi-session/bash-glob.ts';

const BASH = process.env['BASH_GLOB_BASH'] ?? (process.platform === 'win32' ? 'C:\\Program Files\\Git\\usr\\bin\\bash.exe' : '/bin/bash');
const PAIRS = Number(process.argv[2] ?? 24000);
const SEED = Number(process.argv[3] ?? 0x6106);
const FILES_PATTERNS = 2000;

function seeded(seed: number): { random: (n: number) => number; pick: <T>(list: readonly T[]) => T } {
  let state = seed >>> 0;
  const random = (n: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  return { random, pick: (list) => list[random(list.length)]! };
}

const { random, pick } = seeded(SEED);
const NAME_CHARS = ['a', 'b', 'c', 'x', 'A', 'B', '.', '-', '!', '^', ']', '[', ':', '=', '\\', '(', ')', '@', '+', '|', '*', '?', ' ', '0', '_', '/', '~', 'é', 'ß', '中'];
const PLAIN = ['a', 'b', 'c', 'x', 'A', '.', '-', '!', '^', ':', '=', '(', ')', '@', '+', '|', '~', '0', '_', ' ', 'é'];
const ESCAPES = ['\\a', '\\*', '\\?', '\\[', '\\]', '\\\\', '\\-', '\\!', '\\^', '\\:', '\\.', '\\=', '\\é', '\\'];
const ELEMENTS = ['a', 'b', 'x', 'A', '-', '!', '^', ']', '[', ':', '.', '=', '\\', '\\]', '\\-', '\\!', '\\a', 'a-c', ']-a', '--0', 'a-', 'é', 'à-ê', 'z-a',
  '[:alpha:]', '[:upper:]', '[:punct:]', '[:space:]', '[:word:]', '[:foo:]', '[:ALPHA:]', '[:al\\pha:]', '[:alpha\\:]', '[::]', '[:]', '[:a]b:]',
  '[.a.]', '[.].]', '[.-.]', '[.space.]', '[.hyphen.]', '[.ab.]', '[..]', '[...]', '[.\\.]', '[.a', '[=a=]', '[=]=]', '[==]', '[===]', '[=ab=]', '[=a', '[=é=]',
  'a-[.c.]', 'a-[.ab.]', '[.ab.]-c', 'a-[:digit:]', 'a-[=b=]', '\\a-c', 'a-\\]', '[.a.]-c', 'b-[.].]'];
const EXTGLOB = ['!(a)', '*(a|b)', '@(x)', '+(a)', '?(a)'];

function bracket(): string {
  const parts = Array.from({ length: random(4) }, () => pick(ELEMENTS));
  const negate = pick(['', '', '!', '^']);
  const first = random(4) === 0 ? ']' : '';
  const close = random(6) === 0 ? '' : ']';
  return `[${negate}${first}${parts.join('')}${close}`;
}

function pattern(slashes: boolean): string {
  return Array.from({ length: 1 + random(4) }, () => {
    const r = random(20);
    if (r < 6) return pick(PLAIN);
    if (r < 9) return pick(['*', '?']);
    if (r < 11) return pick(ESCAPES);
    if (r < 17) return bracket();
    if (r < 18) return pick(EXTGLOB);
    return slashes ? '/' : pick(PLAIN);
  }).join('');
}

/** A name built from the pattern so that many names match: wildcards filled, escapes and some brackets read as text. */
function nameFor(pat: string, chars: readonly string[]): string {
  if (random(3) === 0) return Array.from({ length: random(5) }, () => pick(chars)).join('');
  return pat.replace(/\\(.)|\*|\?|\[[^/]*?\]/gsu, (whole, escaped?: string) => {
    if (escaped !== undefined) return escaped;
    if (whole === '*') return Array.from({ length: random(3) }, () => pick(chars)).join('');
    if (whole === '?') return pick(chars);
    return random(3) === 0 ? whole : pick(chars);
  });
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bash-glob-diff-'));
const env = (locale: string | undefined): NodeJS.ProcessEnv => {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!/^(LANG|LC_\w+)$/.test(key)) clean[key] = value;
  return locale === undefined ? clean : { ...clean, LANG: locale };
};

/** bash's `case` verdict on each pair, extglob off. */
function caseVerdicts(pairs: readonly (readonly [string, string])[], locale?: string, nocase = false): boolean[] {
  const input = path.join(work, 'pairs');
  fs.writeFileSync(input, pairs.map(([p, n]) => `${p}\0${n}\0`).join(''));
  const script = `shopt -u extglob; shopt ${nocase ? '-s' : '-u'} nocasematch; while`;
  const rest = ' IFS= read -r -d "" p && IFS= read -r -d "" n; do case "$n" in $p) echo 1;; *) echo 0;; esac; done < "$1"';
  const run = spawnSync(BASH, ['--norc', '--noprofile', '-c', script + rest, 'bash', input], { encoding: 'utf8', env: env(locale), maxBuffer: 1 << 26 });
  if (run.status !== 0) throw new Error(`bash failed: ${run.stderr}`);
  const lines = run.stdout.trim().split('\n');
  if (lines.length !== pairs.length) throw new Error(`bash answered ${lines.length} of ${pairs.length} pairs`);
  return lines.map((line) => line === '1');
}

const report: string[] = [];
let failed = false;
const sample = (list: readonly object[]): string => JSON.stringify(list.slice(0, 20), null, 1);

// 1. Pattern matching as `case` does it: no `/`, and no leading-dot rule.
const pairs: (readonly [string, string])[] = [];
for (let k = 0; k < PAIRS; k++) {
  const pat = pattern(false);
  pairs.push([pat, nameFor(pat, NAME_CHARS.filter((c) => c !== '/')).replace(/\//g, 'x')]);
}
const verdicts = caseVerdicts(pairs);
// the locale's collation decides an equivalence class for a letter or a byte past ASCII, which the matcher takes as possible
const collated = (p: string, n: string): boolean => p.includes('[=') && /[A-Za-z\u0080-\uffff]/.test(n);
let possible = 0;
const mismatches = pairs.flatMap(([p, n], k) => {
  const ours = bashGlobMatch(p, n, { dot: true, locale: 'C' });
  if (ours === verdicts[k]) return [];
  if (ours && collated(p, n)) {
    possible++;
    return [];
  }
  return [{ pattern: p, name: n, bash: verdicts[k] }];
});
report.push(`C locale, case: ${pairs.length} pairs, ${verdicts.filter(Boolean).length} matched by bash, ${mismatches.length} mismatches, ${possible} matched only by the matcher through an equivalence class`);
if (mismatches.length > 0) {
  failed = true;
  report.push(sample(mismatches));
}

// 2. A UTF-8 locale: whatever bash matches, the matcher's UTF-8 reading must match too.
const utf8 = caseVerdicts(pairs, 'C.UTF-8');
const missed = pairs.flatMap(([p, n], k) => (utf8[k] && !bashGlobMatch(p, n, { dot: true, locale: 'UTF-8' }) ? [{ pattern: p, name: n }] : []));
const extra = pairs.filter(([p, n], k) => !utf8[k] && bashGlobMatch(p, n, { dot: true, locale: 'UTF-8' })).length;
report.push(`C.UTF-8, case: ${utf8.filter(Boolean).length} matched by bash, ${missed.length} missed by the matcher, ${extra} matched only by the matcher`);
if (missed.length > 0) {
  failed = true;
  report.push(sample(missed));
}

// 3. `nocase`: whatever bash matches with case or without (`nocasematch`), the matcher must match too.
const folded = caseVerdicts(pairs, undefined, true);
const uncovered = pairs.flatMap(([p, n], k) => ((verdicts[k] || folded[k]) && !bashGlobMatch(p, n, { dot: true, nocase: true, locale: 'C' }) ? [{ pattern: p, name: n }] : []));
report.push(`C locale, nocase: ${folded.filter(Boolean).length} matched by bash with nocasematch, ${uncovered.length} matched by bash with or without it and missed by the matcher`);
if (uncovered.length > 0) {
  failed = true;
  report.push(sample(uncovered));
}

// 4. Filename expansion in a folder: the leading-dot rule and `/`.
const folder = path.join(work, 'files');
fs.mkdirSync(path.join(folder, 'd', 'e'), { recursive: true });
// names a Windows folder can hold: no `*?"<>|:\`, none ending in a dot or space, none differing only in case
const FILE_NAMES = ['a', 'b', 'ab', '.a', '.b', '.ab', '..a', '.-', '-a', '!a', '^a', ']a', '[a', 'a]', 'a[', '[]', '=a', '(a)', '@a', '+a', '~a', '_a', '0', 'a.b', '.a.b', 'a b', 'é', '.é', 'x-.a'];
for (const name of FILE_NAMES) {
  fs.writeFileSync(path.join(folder, name), '');
  fs.writeFileSync(path.join(folder, 'd', name), '');
}
const listing = (['', 'd/'] as const).flatMap((dir) => fs.readdirSync(path.join(folder, dir)).map((name) => `${dir}${name}`));
const patterns = Array.from({ length: FILES_PATTERNS }, () => {
  const pat = pattern(false).replace(/\//g, '');
  return random(4) === 0 ? `${pick(['d', '?', '*', '[d]', '.*', '[!x]'])}/${pat}` : pat;
});
fs.writeFileSync(path.join(work, 'patterns'), patterns.map((p) => `${p}\0`).join(''));
const expand = 'shopt -u extglob; shopt -s nullglob; cd "$2" || exit 1; while IFS= read -r -d "" p; do IFS=; set -- $p; printf "%s\\0" "$@"; printf "\\1\\0"; done < "$1"';
const run = spawnSync(BASH, ['--norc', '--noprofile', '-c', expand, 'bash', path.join(work, 'patterns'), folder], { encoding: 'utf8', env: env(undefined), maxBuffer: 1 << 26 });
if (run.status !== 0) throw new Error(`bash failed: ${run.stderr}`);
const groups = run.stdout.split('\u0001\0');
const known = new Set(listing);
const fileMismatches: object[] = [];
let expanded = 0;
let literal = 0;
let filePossible = 0;
patterns.forEach((pat, k) => {
  const raw = groups[k]!.split('\0').filter((name) => name !== '');
  // a word bash does not read as a pattern comes back as written, backslashes kept, and the gate never matches one
  if (raw.length === 1 && raw[0] === pat && !known.has(pat)) {
    literal++;
    return;
  }
  const bash = new Set(raw.filter((name) => known.has(name)));
  const ours = new Set(listing.filter((name) => bashGlobMatch(pat, name, { locale: 'C' })));
  expanded += bash.size;
  const missing = [...bash].filter((name) => !ours.has(name));
  const extra = [...ours].filter((name) => !bash.has(name) && !collated(pat, name));
  filePossible += [...ours].filter((name) => !bash.has(name) && collated(pat, name)).length;
  if (missing.length > 0 || extra.length > 0) fileMismatches.push({ pattern: pat, missing, extra });
});
report.push(`C locale, filename expansion: ${patterns.length} patterns (${literal} left as written) over ${listing.length} names, ${expanded} names expanded by bash, ${fileMismatches.length} mismatches, ${filePossible} names matched only by the matcher through an equivalence class`);
if (fileMismatches.length > 0) {
  failed = true;
  report.push(sample(fileMismatches));
}

fs.rmSync(work, { recursive: true, force: true });
console.log(report.join('\n'));
process.exitCode = failed ? 1 : 0;

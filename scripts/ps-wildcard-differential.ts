// Compares src/core/pi-session/ps-wildcard.ts with PowerShell on random patterns and names (docs/powershell-wildcards.md, "Checking against PowerShell").
// Run on Windows: node scripts/ps-wildcard-differential.ts [pairs] [seed] [providerPatterns]. Runs powershell.exe and, when found, pwsh.
// Exits 1 when PowerShell matches a pair the matcher misses. Writes only below a fresh temporary folder, which it removes.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { psPathSegment, psWildcard } from '../src/core/pi-session/ps-wildcard.ts';

const PAIRS = Number(process.argv[2] ?? 12000);
const SEED = Number(process.argv[3] ?? 0x5057);
const PROVIDER_PATTERNS = Number(process.argv[4] ?? 600);
const SHELLS = [
  ['Windows PowerShell 5.1', path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')],
  ['pwsh', process.env['PS_WILDCARD_PWSH'] ?? 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'],
].filter(([, file]) => fs.existsSync(file!)) as Array<[string, string]>;

function seeded(seed: number): { random: (n: number) => number; pick: <T>(list: readonly T[]) => T } {
  let state = seed >>> 0;
  const random = (n: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 2 ** 32) * n);
  };
  return { random, pick: (list) => list[random(list.length)]! };
}

const { random, pick } = seeded(SEED);
// Kelvin sign, dotless i, dotted I, titlecase dz, long s and a surrogate pair test the case rules and UTF-16 units.
const PLAIN = ['a', 'b', 'c', 'x', 'A', 'B', 'Z', '.', '-', '!', '^', '_', '0', ' ', '~', '@', 'é', 'É', 'k', '\u212A', 'ß', '\u0131', '\u0130', 'i', 'I', '\u01C5', '\u01C6', '\u017F', 's', '\u{1F600}'];
const LIKE_ONLY = ['/', '\\', ':'];
const ENDPOINTS = ['a', 'c', 'A', 'C', 'z', 'Z', '!', '-', '_', '0', '9', '[', ']', '^', '`', 'é', '\u212A', 'k', '\u0131'];
const ESCAPES = ['`a', '`*', '`?', '`[', '`]', '``', '`-', '`!', '`.', '`'];

function bracket(): string {
  const parts = Array.from({ length: random(4) }, () => {
    const r = random(6);
    if (r < 2) return pick([...ENDPOINTS, '`]', '`-', '``']);
    if (r < 5) return `${pick([...ENDPOINTS, '`a', '`['])}-${pick([...ENDPOINTS, '`z', '`[', '`]'])}`;
    return pick(['-', '!', ']', '`']);
  });
  const first = random(5) === 0 ? ']' : '';
  const close = random(8) === 0 ? '' : ']';
  return `[${first}${parts.join('')}${close}`;
}

function pattern(chars: readonly string[]): string {
  return Array.from({ length: 1 + random(4) }, () => {
    const r = random(20);
    if (r < 7) return pick(chars);
    if (r < 10) return pick(['*', '?']);
    if (r < 13) return pick(ESCAPES);
    return bracket();
  }).join('');
}

/** A name built from the pattern so that many names match: wildcards filled, escapes read, brackets filled or kept. */
function nameFor(pat: string, chars: readonly string[]): string {
  if (random(3) === 0) return Array.from({ length: random(5) }, () => pick(chars)).join('');
  return pat.replace(/`(.)|\*|\?|\[[^\]]*\]?\]/gsu, (whole, escaped?: string) => {
    if (escaped !== undefined) return random(4) === 0 ? whole : escaped;
    if (whole === '*') return Array.from({ length: random(3) }, () => pick(chars)).join('');
    if (whole === '?') return pick(chars);
    const inner = whole.slice(1, -1).replace(/`/g, '');
    return random(4) === 0 ? whole : inner.length > 0 ? inner[random(inner.length)]! : pick(chars);
  });
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-wildcard-diff-'));

/** Runs `script` (ASCII) under `shell` with the input file; returns the output file's text. */
function run(shell: string, script: string, input: string): string {
  const scriptFile = path.join(work, 'run.ps1');
  const output = path.join(work, 'out.txt');
  fs.writeFileSync(scriptFile, script);
  fs.rmSync(output, { force: true });
  const result = spawnSync(shell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptFile, input, output], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (result.status !== 0 || !fs.existsSync(output)) throw new Error(`${shell} failed: ${result.stderr}${result.stdout}`);
  return fs.readFileSync(output, 'utf8').replace(/^\uFEFF/, '');
}

const LIKE_SCRIPT = `param($in, $out)
$parts = [IO.File]::ReadAllText($in, [Text.Encoding]::UTF8).Split([char]0)
$sb = New-Object Text.StringBuilder
for ($k = 0; $k + 1 -lt $parts.Length; $k += 2) {
  try { $r = if ($parts[$k + 1] -like $parts[$k]) { '1' } else { '0' } } catch { $r = 'E' }
  [void]$sb.Append($r)
}
[IO.File]::WriteAllText($out, $sb.ToString(), (New-Object Text.UTF8Encoding $false))
`;

// Each pattern's Get-ChildItem -Force -Path in a folder of files: the names it gives, NUL-separated, one line per pattern.
const PROVIDER_SCRIPT = `param($in, $out)
$lines = [IO.File]::ReadAllText($in, [Text.Encoding]::UTF8).Split([char]0)
$dir = $lines[0]
$sb = New-Object Text.StringBuilder
for ($k = 1; $k -lt $lines.Length; $k++) {
  $names = @()
  try { $names = @(Get-ChildItem -Force -Path ($dir + [char]92 + $lines[$k]) -ErrorAction SilentlyContinue | ForEach-Object { $_.Name }) } catch { }
  [void]$sb.Append(($names -join [string][char]0)).Append([char]10)
}
[IO.File]::WriteAllText($out, $sb.ToString(), (New-Object Text.UTF8Encoding $false))
`;

let failed = false;
const report = (label: string, missed: string[], extra: string[], total: number): void => {
  console.log(`${label}: ${total} pairs, ${missed.length} PowerShell matches missed, ${extra.length} matcher-only matches`);
  for (const line of missed.slice(0, 15)) console.log(`  missed ${line}`);
  for (const line of extra.slice(0, 8)) console.log(`  extra  ${line}`);
  if (missed.length > 0) failed = true;
};

try {
  if (SHELLS.length === 0) throw new Error('no PowerShell found');
  const likeChars = [...PLAIN, ...LIKE_ONLY];
  const pairs: Array<[string, string]> = [];
  while (pairs.length < PAIRS) {
    const pat = pattern(likeChars);
    for (let k = 0; k < 3; k++) pairs.push([pat, nameFor(pat, likeChars)]);
  }
  const input = path.join(work, 'pairs');
  fs.writeFileSync(input, pairs.map(([p, n]) => `${p}\0${n}\0`).join(''));
  const verdicts = SHELLS.map(([label, shell]) => [label, run(shell, LIKE_SCRIPT, input)] as const);
  for (const [label, verdict] of verdicts) {
    const missed: string[] = [];
    const extra: string[] = [];
    pairs.forEach(([p, n], k) => {
      const shell = verdict[k] === '1';
      const ours = psWildcard(p)(n);
      if (shell && !ours) missed.push(JSON.stringify([p, n]));
      if (ours && !shell) extra.push(`${JSON.stringify([p, n])} ${verdict[k]}`);
    });
    report(`-like, ${label}`, missed, extra, pairs.length);
  }

  // file names Windows accepts: no trailing dot or space, none of the reserved characters, unique without case
  const fileChars = PLAIN.filter((c) => c !== '\u{1F600}');
  const folder = path.join(work, 'files');
  fs.mkdirSync(folder);
  const names = new Map<string, string>();
  for (const name of ['auth.json', '.damocles', 'a[1]', 'a1', 'a`b', 'a``b', 'ab', '[', ']', '`', '-', '!x', 'x!', 'A^b']) names.set(name.toLowerCase(), name);
  while (names.size < 80) {
    const name = Array.from({ length: 1 + random(4) }, () => pick([...fileChars, '[', ']', '`'])).join('');
    if (/[. ]$/.test(name) || names.has(name.toLowerCase()) || name === '~') continue;
    names.set(name.toLowerCase(), name);
  }
  for (const name of names.values()) fs.writeFileSync(path.join(folder, name), name);
  const listed = fs.readdirSync(folder);
  const patterns: string[] = [];
  while (patterns.length < PROVIDER_PATTERNS) {
    const pat = random(3) === 0 ? nameFor(pattern(fileChars), fileChars) : pattern(fileChars);
    // a pattern of dots and spaces names the folder or its parent (Win32 drops trailing ones); a leading `~` the home folder
    if (/^[. ]*$/.test(pat) || pat.startsWith('~')) continue;
    patterns.push(random(10) === 0 ? `${pat}${pick(['.', ' ', '..'])}` : pat);
  }
  const providerInput = path.join(work, 'patterns');
  fs.writeFileSync(providerInput, [folder, ...patterns].join('\0'));
  for (const [label, shell] of SHELLS) {
    const lines = run(shell, PROVIDER_SCRIPT, providerInput).split('\n');
    const missed: string[] = [];
    const extra: string[] = [];
    patterns.forEach((pat, k) => {
      const given = new Set((lines[k] ?? '').split('\0').filter((name) => name !== ''));
      const matches = psPathSegment(pat);
      for (const name of listed) {
        const ours = matches(name);
        if (given.has(name) && !ours) missed.push(JSON.stringify([pat, name]));
        if (ours && !given.has(name)) extra.push(JSON.stringify([pat, name]));
      }
    });
    report(`Get-ChildItem -Path, ${label}`, missed, extra, patterns.length * listed.length);
  }
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);

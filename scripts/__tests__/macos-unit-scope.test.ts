import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

// No other CI job runs Vitest on macOS, so a macOS-only test outside pr.yml macos-unit's paths never runs at all.
const ROOT = join(__dirname, '..', '..');
const IS = /process\.platform\s*===\s*['"](\w+)['"]/g;
const IS_NOT = /process\.platform\s*!==\s*['"](\w+)['"]/g;

const platforms = (condition: string, pattern: RegExp): string[] => [...condition.matchAll(pattern)].map((match) => match[1]!);

// The argument list of the call whose `(` ends at `from`.
function callArguments(text: string, from: number): string {
  let depth = 1;
  let at = from;
  for (; at < text.length && depth > 0; at++) {
    if (text[at] === '(') depth++;
    else if (text[at] === ')') depth--;
  }
  return text.slice(from, at - 1).trim();
}

// A condition that holds on macOS alone: it names darwin and no other platform.
const onlyDarwin = (named: string[]): boolean => named.includes('darwin') && named.every((platform) => platform === 'darwin');

// A test that returns early on every other platform, which then passes there without having run.
const RETURNS_ELSEWHERE = /if \(process\.platform\s*!==\s*['"]darwin['"]\)\s*(?:\{\s*)?return\b/;

/** Whether `source` has a test that runs only on macOS: a runIf or skipIf block, whose bare `flag` or `!flag` is read through its `const`, or an early return. */
export function hasDarwinOnlyBlock(source: string): boolean {
  if (RETURNS_ELSEWHERE.test(source)) return true;
  const definitions = new Map<string, string>();
  for (const match of source.matchAll(/const (\w+)\s*=\s*([^;\n]+)/g)) if (!definitions.has(match[1]!)) definitions.set(match[1]!, match[2]!);
  for (const match of source.matchAll(/\b(?:describe|it|test)(?:\.\w+)*\.(runIf|skipIf)\(/g)) {
    const raw = callArguments(source, match.index + match[0].length);
    const flag = /^(!?)(\w+)$/.exec(raw);
    const condition = flag && definitions.has(flag[2]!) ? `${flag[1]}(${definitions.get(flag[2]!)})` : raw;
    const runs = (match[1] === 'runIf') !== condition.startsWith('!(');
    if (onlyDarwin(platforms(condition, runs ? IS : IS_NOT))) return true;
  }
  return false;
}

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : testFiles(full);
    return entry.name.endsWith('.test.ts') ? [relative(ROOT, full).replaceAll('\\', '/')] : [];
  });
}

describe('pr.yml macos-unit', () => {
  it('reads a macOS-only block in each form the suite uses, and none that also runs elsewhere', () => {
    expect(hasDarwinOnlyBlock("it.runIf(process.platform === 'darwin')('x', () => {});")).toBe(true);
    expect(hasDarwinOnlyBlock('describe.runIf(process.platform === "darwin")("x", () => {});')).toBe(true);
    expect(hasDarwinOnlyBlock("it.skipIf(process.platform !== 'darwin')('x', () => {});")).toBe(true);
    expect(hasDarwinOnlyBlock("const mac = process.platform === 'darwin';\nit.runIf(mac)('x', () => {});")).toBe(true);
    expect(hasDarwinOnlyBlock("const notMac = process.platform !== 'darwin';\nit.skipIf(notMac)('x', () => {});")).toBe(true);
    expect(hasDarwinOnlyBlock("it('x', () => {\n  if (process.platform !== 'darwin') return;\n});")).toBe(true);
    expect(hasDarwinOnlyBlock("it('x', () => {\n  if (process.platform !== 'linux') return;\n});")).toBe(false);
    expect(hasDarwinOnlyBlock("it.runIf(process.platform === 'win32' || process.platform === 'darwin')('x', () => {});")).toBe(false);
    expect(hasDarwinOnlyBlock("it.skipIf(process.platform === 'darwin')('x', () => {});")).toBe(false);
    expect(hasDarwinOnlyBlock("const posixOnly = process.platform === 'win32';\nit.skipIf(posixOnly)('x', () => {});")).toBe(false);
  });

  it('runs every test file that has a macOS-only block', () => {
    const workflow = parse(readFileSync(join(ROOT, '.github', 'workflows', 'pr.yml'), 'utf8')) as { jobs: Record<string, { 'runs-on': string; steps: { run?: string }[] }> };
    const job = workflow.jobs['macos-unit']!;
    expect(job['runs-on']).toMatch(/^macos-/);
    const command = job.steps.map((step) => step.run?.trim()).find((run) => run?.startsWith('npm test -- '));
    const paths = command!.slice('npm test -- '.length).split(/\s+/);
    // this file's own samples are strings, not blocks
    const self = relative(ROOT, __filename).replaceAll('\\', '/');
    const darwinOnly = [...testFiles(join(ROOT, 'src')), ...testFiles(join(ROOT, 'scripts'))].filter((file) => file !== self && hasDarwinOnlyBlock(readFileSync(join(ROOT, file), 'utf8')));
    expect(darwinOnly.length).toBeGreaterThan(0);
    expect(darwinOnly.filter((file) => !paths.some((entry) => file === entry || file.startsWith(`${entry}/`)))).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ESLint } from 'eslint';
import { E2E_WINDOWS_MODULE } from '../../eslint.config.mjs';

// The ban's files are globs in eslint.config.mjs and in package.json's lint script, so a narrowed glob silently exempts a file.

const ROOT = join(__dirname, '..', '..');
const BANNED = ['e2e/desktop/lint-probe.spec.ts', 'e2e/desktop/support/lint-probe.ts', 'e2e/desktop/support/lint-probe.cjs', 'e2e/remote/support/lint-probe.mjs', 'scripts/smoke-desktop/helpers.ts'];
const FORMS = [
  'BrowserWindow.getAllWindows();',
  'BaseWindow.getAllWindows?.();',
  'BaseWindow?.getAllWindows();',
  "BrowserWindow['getAllWindows']();",
  'BrowserWindow[`getAllWindows`]();',
  'const { getAllWindows } = BrowserWindow;',
  'const { getAllWindows: list } = BrowserWindow;',
  "const { 'getAllWindows': quoted } = BrowserWindow;",
  'const reference = BrowserWindow.getAllWindows;',
  'getAllWindows();',
  // the list held in a variable, and mapped to its pages: a closing window's destroyed page is read past either
  'const all = BrowserWindow.getAllWindows().filter((window) => window.isVisible());',
  'const windows = BrowserWindow.getAllWindows().map((w) => w.webContents);',
];
const eslint = new ESLint({ cwd: ROOT });

/** The lines of `text`, linted as `file`, on which the ban reports. */
async function bannedLines(text: string, file: string): Promise<number[]> {
  const [result] = await eslint.lintText(text, { filePath: join(ROOT, file) });
  return [...new Set((result?.messages ?? []).filter((message) => message.ruleId === 'no-restricted-syntax' && message.message.includes(E2E_WINDOWS_MODULE)).map((message) => message.line))];
}

async function rulesOn(file: string): Promise<string[]> {
  const config = await eslint.calculateConfigForFile(join(ROOT, file)) as { rules?: Record<string, [number, ...unknown[]]> };
  return Object.entries(config.rules ?? {}).filter(([, [severity]]) => severity > 0).map(([rule]) => rule);
}

describe('the getAllWindows ban', () => {
  it.each(BANNED)('flags every form in %s', async (file) => {
    expect(await bannedLines(FORMS.join('\n'), file)).toEqual(FORMS.map((_, index) => index + 1));
  }, 60_000);

  it('leaves out the module that lists the windows', async () => {
    expect(await bannedLines(readFileSync(join(ROOT, E2E_WINDOWS_MODULE), 'utf8'), E2E_WINDOWS_MODULE)).toEqual([]);
    expect(await bannedLines(FORMS.join('\n'), E2E_WINDOWS_MODULE)).toEqual([]);
  }, 60_000);

  it('is the only rule e2e is linted for', async () => {
    for (const file of BANNED.filter((each) => each.startsWith('e2e/'))) expect(await rulesOn(file), file).toEqual(['no-restricted-syntax']);
    expect(await rulesOn(E2E_WINDOWS_MODULE)).toEqual([]);
  }, 60_000);

  it('runs on e2e and the smoke helpers in npm run lint', () => {
    const { scripts } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    const eslintCommand = scripts.lint!.split('&&')[0];
    expect(eslintCommand).toContain('"e2e/**/*.{ts,cjs,mjs}"');
    expect(eslintCommand).toContain('"scripts/**/*.ts"');
  });
});

import { describe, it, expect } from 'vitest';
import { globSync, readFileSync } from 'fs';
import { join } from 'path';
import * as ts from 'typescript';

/**
 * The OS gives keyboard focus and the pointer's hover to one window at a time, and the desktop e2e suite runs workers in
 * parallel, so a test that reads native focus, relies on hover, presses keys through `pressKeys` or holds the commit card open
 * holds the `foreground` fixture (e2e/desktop/support/foreground.ts), or the `clipboard` fixture, which holds the foreground
 * too. This fails on such a test that takes neither first, and on a test that takes both. The commit card is recognised by
 * its test id, named in the test, in a function of its file or in a support helper.
 */

const ROOT = join(__dirname, '..', '..');
// Support helpers that report native focus, and the calls that move the pointer onto an element and keep it there.
const FOCUS_HELPERS = new Set(['viewFocused']);
const HOVER = ['hover', 'hoverTerminalText', 'holdToast'];
// Chromium runs an application-menu accelerator only while its window is active (View::CanHandleAccelerators), so a key
// pressKeys sends is lost when another worker's app takes the foreground before main dispatches it.
const KEY_PRESS = 'pressKeys';
// The commit card closes when main's activation restore focuses another view of the window (focusClosesCommitFlyout), which
// another worker's window closing triggers, so a test holding it open needs the foreground.
const COMMIT_CARD_TEST_ID = /\bcommit-flyout\b/;

const literalText = (node: ts.Node): string | undefined =>
  ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node) ? node.text : undefined;
const namesCommitCard = (node: ts.Node): boolean =>
  COMMIT_CARD_TEST_ID.test(literalText(node) ?? '') || (ts.forEachChild(node, (child) => namesCommitCard(child) || undefined) ?? false);

let supportHelperList: [string, ts.Node][] | undefined;
// every named function of the support files, parsed once
const supportHelpers = (): [string, ts.Node][] => (supportHelperList ??= globSync('e2e/desktop/support/**/*.ts', { cwd: ROOT })
  .map((file) => ts.createSourceFile(file, readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS))
  .flatMap((file) => [...namedFunctions(file)]));
// The fields support helpers fill from webContents.isFocused() or BrowserWindow.isFocused().
const FOCUS_FIELDS = new Set(['focused', 'pageFocused']);

const calleeName = (call: ts.CallExpression): string | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) return callee.text;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return undefined;
};

function rootName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return rootName(expression.expression);
  return undefined;
}

// Whether any name of a callee such as test.describe.serial is `name`.
function chainNames(expression: ts.Expression, name: string): boolean {
  return ts.isPropertyAccessExpression(expression) && (expression.name.text === name || chainNames(expression.expression, name));
}

// What a node does that needs the foreground, if anything; `readers` are this file's functions that need it.
function needOf(node: ts.Node, readers: ReadonlySet<string>): string | undefined {
  if (ts.isCallExpression(node)) {
    const name = calleeName(node);
    if (name === 'isFocused' && ts.isPropertyAccessExpression(node.expression)) return 'reads isFocused()';
    if (name !== undefined && FOCUS_HELPERS.has(name)) return `reads native focus through ${name}`;
    if (name !== undefined && readers.has(name)) return `needs the foreground through ${name}`;
    if (name !== undefined && hoverCalls().has(name)) return `relies on hover through ${name}`;
    if (name !== undefined && keyCalls().has(name)) return `presses keys through ${name}`;
    if (name !== undefined && commitCardCalls().has(name)) return `holds the commit card open through ${name}`;
  }
  const text = literalText(node);
  if (text !== undefined && COMMIT_CARD_TEST_ID.test(text)) return `holds the commit card open (${text})`;
  if (ts.isPropertyAccessExpression(node) && FOCUS_FIELDS.has(node.name.text) && !(ts.isCallExpression(node.parent) && node.parent.expression === node)) return `reads native focus through .${node.name.text}`;
  return undefined;
}

function firstNeed(node: ts.Node, readers: ReadonlySet<string>): ts.Node | undefined {
  if (needOf(node, readers) !== undefined) return node;
  return ts.forEachChild(node, (child) => firstNeed(child, readers));
}

// Functions declared in the file, by name: function declarations and consts holding an arrow or function expression.
function namedFunctions(file: ts.SourceFile): Map<string, ts.Node> {
  const functions = new Map<string, ts.Node>();
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) functions.set(node.name.text, node.body);
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      functions.set(node.name.text, node.initializer.body);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return functions;
}

const callsAny = (node: ts.Node, names: ReadonlySet<string>): boolean =>
  (ts.isCallExpression(node) && names.has(calleeName(node) ?? '')) || (ts.forEachChild(node, (child) => callsAny(child, names) || undefined) ?? false);

// `seeds` and every support helper that calls one, directly or through another.
function supportCallersOf(seeds: readonly string[]): ReadonlySet<string> {
  const helpers = supportHelpers();
  const names = new Set(seeds);
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of helpers) {
      if (names.has(name) || !callsAny(body, names)) continue;
      names.add(name);
      grew = true;
    }
  }
  return names;
}

let keyCallNames: ReadonlySet<string> | undefined;
const keyCalls = (): ReadonlySet<string> => (keyCallNames ??= supportCallersOf([KEY_PRESS]));
let hoverCallNames: ReadonlySet<string> | undefined;
const hoverCalls = (): ReadonlySet<string> => (hoverCallNames ??= supportCallersOf(HOVER));
let commitCardCallNames: ReadonlySet<string> | undefined;
const commitCardCalls = (): ReadonlySet<string> => (commitCardCallNames ??= supportCallersOf(
  supportHelpers().filter(([, body]) => namesCommitCard(body)).map(([name]) => name),
));

// The file's functions that need the foreground, directly or through each other.
function readersOf(file: ts.SourceFile): Set<string> {
  const functions = namedFunctions(file);
  const readers = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const [name, body] of functions) {
      if (readers.has(name) || firstNeed(body, readers) === undefined) continue;
      readers.add(name);
      grew = true;
    }
  }
  return readers;
}

// The fixture names a test's callback destructures, in order; undefined for a call that is not a test.
function testFixtures(call: ts.CallExpression): string[] | undefined {
  if (rootName(call.expression) !== 'test') return undefined;
  // a describe block, test.describe.serial and the like included, is no test: the tests inside it are scanned on their own
  if (chainNames(call.expression, 'describe')) return undefined;
  const callback = call.arguments.find((arg): arg is ts.ArrowFunction | ts.FunctionExpression => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg));
  const pattern = callback?.parameters[0]?.name;
  if (!pattern || !ts.isObjectBindingPattern(pattern)) return callback ? [] : undefined;
  return pattern.elements.map((element) => {
    const key = element.propertyName ?? element.name;
    return ts.isIdentifier(key) ? key.text : '';
  });
}

/** Every test in `source` that needs the foreground without holding it first, as `line: reason`. */
function foregroundFindings(fileName: string, source: string): string[] {
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const readers = readersOf(file);
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    const fixtures = ts.isCallExpression(node) ? testFixtures(node) : undefined;
    if (fixtures !== undefined) {
      const need = firstNeed(node, readers);
      const line = (at: ts.Node): number => file.getLineAndCharacterOfPosition(at.getStart(file)).line + 1;
      if (need !== undefined && fixtures[0] !== 'foreground' && fixtures[0] !== 'clipboard') findings.push(`${line(need)}: ${needOf(need, readers)} in a test that takes neither the foreground nor the clipboard fixture first`);
      if (fixtures.includes('foreground') && fixtures.includes('clipboard')) findings.push(`${line(node)}: a test takes both the foreground and the clipboard`);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return findings;
}

describe('e2e foreground', () => {
  it('is held by every desktop e2e test that reads native focus, relies on hover, presses keys through pressKeys or holds the commit card open', () => {
    const files = globSync('e2e/desktop/**/*.ts', { cwd: ROOT })
      .map((file) => file.replaceAll('\\', '/'))
      .filter((file) => !file.includes('/node_modules/') && !file.includes('/support/'));
    expect(files.length).toBeGreaterThan(50);
    const findings = files.flatMap((file) => foregroundFindings(file, readFileSync(join(ROOT, file), 'utf8')).map((finding) => `${file}:${finding}`));
    expect(findings).toEqual([]);
  });

  // the journey tests reach the card only through these helpers, so a helper that stops naming its test id must fail here
  it('finds the support helpers that hold the commit card open', () => {
    expect([...commitCardCalls()]).toEqual(expect.arrayContaining(['headCard', 'openHeadCard']));
  });

  it('flags each way a test needs the foreground without it', () => {
    const needs = [
      "test('t', async ({ launch }) => { const { app } = await launch(); expect(await viewFocused(app, chat)).toBe(true); });",
      "test('t', async ({ launch }) => { await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.isFocused()); });",
      "async function shellFocused(app) { return app.evaluate(({ webContents }) => webContents.getFocusedWebContents()!.isFocused()); }\ntest('t', async ({ launch }) => { await shellFocused(app); });",
      "const popupFocused = async (app) => (await popupWindowState(app))?.focused;\nconst either = (app) => popupFocused(app);\ntest('t', async ({ launch }) => { await either(app); });",
      "test('t', async ({ launch }) => { expect((await overlayViewState(app)).focused).toBe(true); });",
      "test('t', async ({ launch }) => { await row.hover(); });",
      "test('t', async ({ launch }) => { await hoverTerminalText(shell, 'a', 'a'); });",
      "test('t', async ({ launch, foreground }) => { await row.hover(); });",
      "test('t', async ({ launch }) => { await pressKeys(app, '/shell/', 'F', [PRIMARY, 'shift']); });",
      "async function openSearch(app) { await pressKeys(app, '/shell/', 'F'); }\ntest('t', async ({ launch }) => { await openSearch(app); });",
      "test('t', async ({ launch }) => { await quickOpen(app, 'a.ts'); });",
      "test('t', async ({ launch }) => { await clickSectionAction(shell, 'new-chat'); });",
      "async function moreActions(shell) { await (await sectionAction(shell, 'scm-more-actions')).click(); }\ntest('t', async ({ launch }) => { await moreActions(shell); });",
      "test('t', async ({ foreground: _foreground, clipboard, launch }) => { await launch(); });",
      "test('t', async ({ launch }) => { const card = await openHeadCard(app, shell); });",
      "test('t', async ({ launch }) => { await expect(overlay.getByTestId('commit-flyout')).toBeVisible(); });",
      "test('t', async ({ launch }) => { details.locator(`[data-testid=\"commit-flyout-file\"][data-path=\"${path}\"]`); });",
      "test('t', async ({ launch }) => { overlay.locator(`${scope} [data-testid=\"commit-flyout\"]`); });",
      "test('t', async ({ launch }) => { overlay.locator(`${scope} ${inner} [data-testid=\"commit-flyout\"] ${tail}`); });",
      "test('t', async ({ launch }) => { overlay.locator(`[data-testid=\"commit-flyout\"]`); });",
      "const flyout = (o) => o.getByTestId('commit-flyout');\ntest('t', async ({ launch }) => { await flyout(overlay); });",
      "test.describe('d', () => { test('t', async ({ launch }) => { await row.hover(); }); });",
      "test.describe.serial('d', () => { test('t', async ({ launch }) => { await row.hover(); }); });",
    ];
    for (const sample of needs) expect(foregroundFindings('sample.spec.ts', sample), sample).not.toEqual([]);
  });

  it('accepts a test that holds the foreground or the clipboard first, and DOM focus, which Playwright emulates per page', () => {
    const clean = [
      "test('t', async ({ clipboard, home, launch }) => { expect(await viewFocused(app, shell)).toBe(true); });",
      "test('t', async ({ foreground: _foreground, launch }) => { expect(await viewFocused(app, chat)).toBe(true); await row.hover(); });",
      "test('t', async ({ foreground: _foreground, launch }) => { await saveWithKeyboard(app); });",
      "test.describe('d', () => { test('t', async ({ foreground: _foreground, launch }) => { await row.hover(); }); });",
      "test.describe.serial('d', () => { test('t', async ({ foreground: _foreground, launch }) => { await row.hover(); }); });",
      "test.describe.parallel('d', () => { test('t', async ({ foreground: _foreground, launch }) => { await row.hover(); }); });",
      "test('t', async ({ clipboard, launch }) => { await pressKeys(app, '/shell/', 'V', [PRIMARY]); });",
      "test('t', async ({ launch }) => { await shell.keyboard.press('Control+Shift+F'); });",
      "test('t', async ({ launch }) => { await expect(chatInput(tab)).toBeFocused(); });",
      "test('t', async ({ launch }) => { await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.isFocused = () => true; }); });",
      "test('t', async ({ launch }) => { expect({ focused: true }).toEqual({ focused: true }); });",
      "test('t', async ({ foreground: _foreground, launch }) => { const card = await openHeadCard(app, shell); });",
      "test('t', async ({ launch }) => { await expect(shell.getByTestId('commit-flyouts')).toBeVisible(); });",
      "test('t', async ({ launch }) => {\n  // the commit-flyout stays closed here\n  await launch();\n});",
    ];
    for (const sample of clean) expect(foregroundFindings('sample.spec.ts', sample), sample).toEqual([]);
  });
});

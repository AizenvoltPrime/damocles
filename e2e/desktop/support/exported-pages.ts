import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { unzipSync } from 'fflate';
import { expect } from './fixtures';

// Exported standalone pages opened from disk in a hidden window of main, as a browser opens a file the user double-clicks.

// The marks the module-graph fixtures set on <body>: a shared module, a cycle, and a module a literal import() loaded that
// saw the shared module's own record.
export const MODULE_MARKS = ['shared', 'cycle', 'lazy'] as const;

/** marks.js: one module record, so a mark set through one importer is seen through another. */
export const MARKS_JS = [
  'export const marked = new Set();',
  'export function mark(name) {',
  '  marked.add(name);',
  '  document.body.dataset[name] = "ran";',
  '}',
  '',
].join('\n');
/** cycle-a.js and cycle-b.js import each other; cycleReady reads a binding through the cycle. */
export const CYCLE_A_JS = ['import { fromB } from "./cycle-b.js";', 'export const A = "a";', 'export function cycleReady() { return fromB() === "a"; }', ''].join('\n');
export const CYCLE_B_JS = ['import { A } from "./cycle-a.js";', 'export function fromB() { return A; }', ''].join('\n');
/** lazy.js marks only when the shared module it imports is the record the page's script already marked. */
export const LAZY_JS = ['import { mark, marked } from "./marks.js";', 'export function run() { if (marked.has("shared")) mark("lazy"); }', ''].join('\n');

/** The page's module script, importing from `dir` (a relative folder ending in '/'). */
export const moduleScript = (dir: string): string => [
  '<script type="module">',
  `import { mark } from "${dir}marks.js";`,
  `import { cycleReady } from "${dir}cycle-a.js";`,
  'mark("shared");',
  'if (cycleReady()) mark("cycle");',
  `import("${dir}lazy.js").then((lazy) => lazy.run());`,
  '</script>',
].join('\n');

/** The module files keyed by name, for a writer to place in one folder. */
export const MODULE_FILES: Readonly<Record<string, string>> = { 'marks.js': MARKS_JS, 'cycle-a.js': CYCLE_A_JS, 'cycle-b.js': CYCLE_B_JS, 'lazy.js': LAZY_JS };

/** Unzips `zip` under `dir` and resolves each entry's path. */
export function unzipTo(zip: string, dir: string): string[] {
  const entries = unzipSync(new Uint8Array(fs.readFileSync(zip)));
  for (const [name, bytes] of Object.entries(entries)) {
    if (name.endsWith('/')) continue;
    const file = path.join(dir, ...name.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  }
  return Object.keys(entries).filter((name) => !name.endsWith('/')).sort();
}

export interface FileWindow {
  readonly id: number;
  /** Runs `code` in the window's page and resolves its value. */
  run<T>(code: string): Promise<T>;
  /** Every request the window made but a data: URL. */
  requests(): Promise<string[]>;
  close(): Promise<void>;
}

type WindowGlobals = { __e2eFileWindowRequests?: Map<number, string[]> };

/** Opens `file` in a hidden window of its own session `partition`. */
export async function openFileWindow(app: ElectronApplication, partition: string, file: string): Promise<FileWindow> {
  const id = await app.evaluate(async ({ BrowserWindow, session }, [part, target]) => {
    const requests: string[] = [];
    const own = session.fromPartition(part);
    own.webRequest.onBeforeRequest((details, callback) => {
      if (!details.url.startsWith('data:')) requests.push(details.url);
      callback({});
    });
    const win = new BrowserWindow({ show: false, webPreferences: { session: own } });
    ((globalThis as WindowGlobals).__e2eFileWindowRequests ??= new Map()).set(win.id, requests);
    await win.loadFile(target);
    return win.id;
  }, [partition, file] as const);
  return {
    id,
    run: <T>(code: string) => app.evaluate(({ BrowserWindow }, [windowId, script]) => BrowserWindow.fromId(windowId)!.webContents.executeJavaScript(script) as Promise<T>, [id, code] as const),
    requests: () => app.evaluate((_electron, windowId) => [...(globalThis as WindowGlobals).__e2eFileWindowRequests!.get(windowId)!], id),
    close: () => app.evaluate(({ BrowserWindow }, windowId) => {
      BrowserWindow.fromId(windowId)!.destroy();
      (globalThis as WindowGlobals).__e2eFileWindowRequests!.delete(windowId);
    }, id),
  };
}

/** Waits until the page in `win` set every module mark. */
export async function expectModulesRan(win: FileWindow): Promise<void> {
  await expect.poll(() => win.run<Record<string, string | undefined>>(`({ ${MODULE_MARKS.map((mark) => `${mark}: document.body.dataset.${mark}`).join(', ')} })`), {
    message: 'the exported page ran its shared module, its cycle and its import()',
  }).toEqual(Object.fromEntries(MODULE_MARKS.map((mark) => [mark, 'ran'])));
}

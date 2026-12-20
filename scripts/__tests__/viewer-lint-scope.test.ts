import { describe, expect, it } from 'vitest';
import { join } from 'path';
import { ESLint } from 'eslint';

/**
 * A file viewer page runs in a sandboxed renderer with no Node, and its bundle holds every relative module it reaches. Its
 * eslint.config.mjs blocks refuse electron, every Node built-in (static, dynamic or required), a process start, and any
 * relative import outside src/desktop/viewer and src/shared; its tests run in Node and may import built-ins.
 */

const ROOT = join(__dirname, '..', '..');
const PAGE = 'src/desktop/viewer/lint-probe.ts';
const TEST = 'src/desktop/viewer/__tests__/lint-probe.test.ts';
const eslint = new ESLint({ cwd: ROOT });

const RULES = new Set(['@typescript-eslint/no-restricted-imports', 'no-restricted-syntax', 'damocles/viewer-imports']);

async function messages(text: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(text, { filePath: join(ROOT, filePath) });
  return (result?.messages ?? []).filter((message) => message.ruleId !== null && RULES.has(message.ruleId)).map((message) => message.message);
}

const count = (found: readonly string[], text: string): number => found.filter((message) => message.includes(text)).length;
const NODE = 'imports no Node built-in';
const OUTSIDE = 'imports only its own modules, src/shared and packages';
const ELECTRON = 'reaches main only through window.damoclesViewer';
const PROCESS = 'src/core/process-launcher';

describe('a file viewer page', () => {
  it('imports no electron, statically or dynamically', async () => {
    const found = await messages("import { ipcRenderer } from 'electron';\nimport { shell } from 'electron/common';\nexport const probe = [ipcRenderer, shell, import('electron')];\n", PAGE);
    expect(count(found, ELECTRON)).toBe(3);
  }, 60_000);

  it('imports no Node built-in, with or without node:, imported, dynamically imported or required', async () => {
    const text = [
      "import { readFile } from 'fs';",
      "import { join } from 'node:path';",
      "import { open } from 'fs/promises';",
      "import { EventEmitter } from 'events';",
      "export const probe = [readFile, join, open, EventEmitter, import('fs'), import('node:os'), require('url'), require('node:util'), import('path/posix')];",
    ].join('\n');
    expect(count(await messages(text, PAGE), NODE)).toBe(9);
  }, 60_000);

  it('starts no process', async () => {
    const text = "import cp from 'child_process';\nimport spawn from 'cross-spawn';\nexport const probe = [cp, spawn, import('node:child_process'), require('cross-spawn')];\n";
    expect(count(await messages(text, PAGE), PROCESS)).toBe(4);
  }, 60_000);

  it('reaches no desktop main, preload, shell or other tree by a relative path', async () => {
    const text = [
      "import { a } from '../main/views';",
      "import { b } from '../preload/viewer-preload';",
      "import { c } from '../shell/main';",
      "import { d } from '../../core/logger';",
      "import { e } from '../../webview/main';",
      "import { f } from '../workspace/index';",
      "export { g } from '../core-host/index';",
      "export const probe = [a, b, c, d, e, f, import('../../desktop/main/index'), require('../../../e2e/desktop/support/fixtures')];",
      "export type Probe = typeof import('../main/views');",
    ].join('\n');
    expect(count(await messages(text, PAGE), OUTSIDE)).toBe(10);
  }, 60_000);

  it('imports its own modules, src/shared and packages, a shared file named like a Node built-in among them', async () => {
    const text = [
      "import { a } from './pdf-page';",
      "import { b } from '../../shared/types/constants';",
      "import { c } from '../../shared/file-viewer-api';",
      "import { d } from '../viewer/media-page';",
      "import { PDFDocument } from '@cantoo/pdf-lib';",
      "import { getDocument } from 'pdfjs-dist';",
      "export const probe = [a, b, c, d, PDFDocument, getDocument, import('./optional-content')];",
    ].join('\n');
    expect(await messages(text, PAGE)).toEqual([]);
  }, 60_000);
});

describe('a file viewer test', () => {
  it('imports Node built-ins and starts processes, which its Node run allows', async () => {
    const text = "import { readFileSync } from 'node:fs';\nimport { join } from 'path';\nimport cp from 'child_process';\nexport const probe = [readFileSync, join, cp, require('url')];\n";
    expect(await messages(text, TEST)).toEqual([]);
  }, 60_000);

  it('keeps the electron ban and reaches only the viewer tree and src/shared', async () => {
    const text = [
      "import { app } from 'electron';",
      "import { a } from '../pdf-page';",
      "import { b } from './print-fixtures';",
      "import { c } from '../../../shared/file-viewer-api';",
      "import { d } from '../../main/views';",
      "import { e } from '../../../../e2e/desktop/support/fixtures';",
      'export const probe = [app, a, b, c, d, e];',
    ].join('\n');
    const found = await messages(text, TEST);
    expect(count(found, ELECTRON)).toBe(1);
    expect(count(found, OUTSIDE)).toBe(2);
    expect(found).toHaveLength(3);
  }, 60_000);
});

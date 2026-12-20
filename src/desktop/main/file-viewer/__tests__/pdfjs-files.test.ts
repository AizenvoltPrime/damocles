import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FORBIDDEN_VIEWER_FILE, PDFJS_FILES, PDFJS_LICENSES, PDFJS_SOURCES, PDFJS_WORKERS } from '../pdfjs-files';

const REPO = join(import.meta.dirname, '..', '..', '..', '..', '..');
const DIST = join(REPO, 'node_modules', 'pdfjs-dist');
const servedIn = (folder: string): string[] => [...PDFJS_FILES.keys()].filter((name) => name.startsWith(`${folder}/`)).map((name) => name.slice(folder.length + 1)).sort();

describe('the pdf.js files a PDF view loads', () => {
  it('has a source in the repository for every served file and license', () => {
    for (const [name, { source }] of PDFJS_SOURCES) expect(existsSync(join(REPO, source)), name).toBe(true);
    for (const [name, source] of PDFJS_LICENSES) expect(existsSync(join(REPO, source)), name).toBe(true);
  });

  it('serves every CMap and standard font pdfjs-dist ships, and no license', () => {
    expect(servedIn('cmaps')).toEqual(readdirSync(join(DIST, 'cmaps')).filter((file) => file.endsWith('.bcmap')).sort());
    expect(servedIn('standard_fonts')).toEqual(readdirSync(join(DIST, 'standard_fonts')).filter((file) => !file.startsWith('LICENSE')).sort());
    expect([...PDFJS_FILES.keys()].filter((name) => /LICENSE/.test(name))).toEqual([]);
  });

  it('serves the WebAssembly decoders alone: no JavaScript fallback, no QuickJS', () => {
    expect(servedIn('wasm')).toEqual(['jbig2.wasm', 'openjpeg.wasm', 'qcms_bg.wasm']);
    const shipped = readdirSync(join(DIST, 'wasm'));
    expect(shipped).toEqual(expect.arrayContaining(['jbig2_nowasm_fallback.js', 'quickjs-eval.wasm']));
  });

  it('serves every image pdf_viewer.css names, and only those', () => {
    const css = readFileSync(join(DIST, 'web', 'pdf_viewer.css'), 'utf8');
    const named = [...new Set([...css.matchAll(/url\("?images\/([^")]+)"?\)/g)].map((match) => match[1]!))].sort();
    expect(servedIn('web/images')).toEqual(named);
  });

  it('ships every license file of the folders it serves from', () => {
    for (const folder of ['cmaps', 'standard_fonts', 'iccs']) {
      for (const file of readdirSync(join(DIST, folder)).filter((name) => name.startsWith('LICENSE'))) expect(PDFJS_LICENSES.get(`${folder}/${file}`), `${folder}/${file}`).toBe(`node_modules/pdfjs-dist/${folder}/${file}`);
    }
    const wasmLicenses = readdirSync(join(DIST, 'wasm')).filter((name) => name.startsWith('LICENSE') && !/QUICKJS/.test(name));
    for (const file of wasmLicenses) expect(PDFJS_LICENSES.has(`wasm/${file}`), file).toBe(true);
    expect(PDFJS_LICENSES.get('LICENSE')).toBe('node_modules/pdfjs-dist/LICENSE');
  });

  it('names no script sandbox file, and one worker that it serves as JavaScript', () => {
    for (const name of [...PDFJS_FILES.keys(), ...PDFJS_LICENSES.keys()]) expect(FORBIDDEN_VIEWER_FILE.test(name), name).toBe(false);
    for (const name of ['build/pdf.sandbox.mjs', 'pdf.scripting.mjs', 'wasm/quickjs-eval.wasm', 'wasm/QuickJS.js']) expect(FORBIDDEN_VIEWER_FILE.test(name), name).toBe(true);
    expect([...PDFJS_WORKERS]).toEqual(['build/pdf.worker.mjs']);
    expect(PDFJS_FILES.get('build/pdf.worker.mjs')).toBe('text/javascript; charset=utf-8');
    expect(PDFJS_FILES.get('wasm/jbig2.wasm')).toBe('application/wasm');
  });

  it('takes the strings from the pdf.js tag of the pinned pdfjs-dist', () => {
    const pinned = (JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { devDependencies: Record<string, string> }).devDependencies['pdfjs-dist'];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect((JSON.parse(readFileSync(join(DIST, 'package.json'), 'utf8')) as { version: string }).version).toBe(pinned);
    expect(readFileSync(join(REPO, 'resources', 'pdfjs-l10n', 'README.md'), 'utf8')).toContain(`tag \`v${pinned}\``);
    expect(JSON.parse(readFileSync(join(REPO, 'resources', 'pdfjs-l10n', 'locale.json'), 'utf8'))).toEqual({ 'en-us': 'en-US/viewer.ftl', el: 'el/viewer.ftl' });
  });
});

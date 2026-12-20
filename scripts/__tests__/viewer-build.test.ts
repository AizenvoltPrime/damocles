import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import viewerConfig, { FORBIDDEN_VIEWER_CODE, viewerBundleProblems } from '../../vite.viewer.config.ts';

const chunk = (code: string) => ({ type: 'chunk', code });
const stylesheet = (source: string | Uint8Array) => ({ type: 'asset', source });
const asset = stylesheet('@layer app{.page{color:red}}');
const PDF_BUNDLE = { 'assets/pdf.js': chunk('export const x = 1;'), 'assets/pdf.css': asset };

describe('the viewer build check', () => {
  it('passes each page\'s two fixed files', () => {
    expect(viewerBundleProblems('pdf', PDF_BUNDLE)).toEqual([]);
    expect(viewerBundleProblems('media', { 'assets/media.js': chunk(''), 'assets/media.css': asset })).toEqual([]);
  });

  it('fails a missing file, a chunk, an emitted image and a script sandbox file', () => {
    expect(viewerBundleProblems('pdf', { 'assets/pdf.js': chunk('') })).toEqual(['the pdf viewer build did not emit assets/pdf.css']);
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/file-viewer-api.js': chunk('') })).toEqual(['the pdf viewer build emitted assets/file-viewer-api.js, which no viewer page loads']);
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.sandbox.js': chunk('') })).toContain('the pdf viewer build emitted assets/pdf.sandbox.js, a script sandbox file');
  });

  it.each([
    ['import("@napi-rs/canvas")', "pdf.js's optional Node canvas"],
    ['const fs = await import("node:fs")', 'a node: module specifier'],
    ['const fs = require2("fs")', 'a require of a Node built-in'],
    ['require("child_process")', 'a require of a Node built-in'],
    ['process.getBuiltinModule("module")', "Node's process.getBuiltinModule"],
  ])('fails a chunk holding %s, which passes without it', (code, what) => {
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.js': chunk(`let a = 1; ${code};`) })).toEqual([`assets/pdf.js holds ${what}`]);
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.js': chunk('let a = 1;') })).toEqual([]);
  });

  it('fails a stylesheet holding a rule outside every layer or in a layer the page does not rank', () => {
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.css': stylesheet('@layer app{.a{color:red}}.b{color:red}') })).toEqual(['assets/pdf.css: it holds a rule outside every layer: .b']);
    expect(viewerBundleProblems('media', { 'assets/media.js': chunk(''), 'assets/media.css': stylesheet(new TextEncoder().encode('@media print{.b{color:red}}')) })).toEqual(['assets/media.css: it holds a rule outside every layer: .b']);
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.css': stylesheet('@layer late{.a{color:red}}') })).toEqual(['assets/pdf.css: it names the layer late, which is not a page layer']);
    expect(viewerBundleProblems('pdf', { ...PDF_BUNDLE, 'assets/pdf.css': { type: 'asset' } })).toEqual(['assets/pdf.css was emitted with no text to check']);
  });

  it('matches the Node paths pdf.js really has, so the check is not vacuous', () => {
    const pdfjs = readFileSync(new URL('../../node_modules/pdfjs-dist/build/pdf.mjs', import.meta.url), 'utf8');
    const present = FORBIDDEN_VIEWER_CODE.filter(([pattern]) => pattern.test(pdfjs)).map(([, what]) => what);
    expect(present).toEqual(["pdf.js's optional Node canvas", "Node's process.getBuiltinModule"]);
  });

  it('builds one page per mode, so no module both pages import becomes a chunk, and folds away pdf.js\'s Node branches', () => {
    const config = viewerConfig as unknown as (env: { mode: string; command: 'build' }) => { define: Record<string, string>; build: { emptyOutDir: boolean; rollupOptions: { input: Record<string, string> } } };
    const media = config({ mode: 'media', command: 'build' });
    const pdf = config({ mode: 'pdf', command: 'build' });
    expect(Object.keys(media.build.rollupOptions.input)).toEqual(['media']);
    expect(Object.keys(pdf.build.rollupOptions.input)).toEqual(['pdf']);
    expect([media.build.emptyOutDir, pdf.build.emptyOutDir]).toEqual([true, false]);
    expect(pdf.define).toEqual({ process: 'undefined' });
    expect(() => config({ mode: 'production', command: 'build' })).toThrow(/--mode media or --mode pdf/);
    const scripts = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts;
    expect(scripts['build:viewer']).toBe('node node_modules/vite/bin/vite.js build --config vite.viewer.config.ts --mode media && node node_modules/vite/bin/vite.js build --config vite.viewer.config.ts --mode pdf');
  });
});

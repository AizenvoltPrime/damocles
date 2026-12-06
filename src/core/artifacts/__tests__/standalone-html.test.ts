import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { beforeEach, describe, expect, it } from 'vitest';
import { ARTIFACT_THEME_VARS } from '../../../shared/artifact-theme-vars';
import { MAX_STATE_KEYS, STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { englishText } from '../../../shared/localized-text';
import type { ArtifactExportLook } from '../../../shared/types/bundles';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { artifactFolderOf } from '../artifact-paths';
import { STANDALONE_CSP } from '../../page-folders/serve-policy';
import { standaloneHtml, standaloneStub, standaloneThemeCss } from '../standalone-html';

const ID = '0190a0b1-0000-7000-8000-000000000701.report';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const b64 = (text: string | Buffer): string => Buffer.from(text).toString('base64');

const LOOK: ArtifactExportLook = {
  kind: 'dark',
  palette: Object.fromEntries(ARTIFACT_THEME_VARS.map(([, token]) => [token, token === '--d-font' ? "'Inter', system-ui, sans-serif" : token === '--d-mono' ? "'JetBrains Mono', monospace" : token.endsWith('-size') ? '13px' : '#112233'])),
};

function page(files: Record<string, string | Buffer>): void {
  const dir = artifactFolderOf(ID);
  for (const [relPath, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, relPath)), { recursive: true });
    fs.writeFileSync(path.join(dir, relPath), content);
  }
}

async function html(look: ArtifactExportLook | undefined = LOOK): Promise<string> {
  const made = await standaloneHtml(ID, look);
  if (!made || 'refused' in made) throw new Error('not made');
  expect(made.fileName).toBe('report.html');
  return Buffer.from(made.bytes).toString('utf8');
}

beforeEach(() => {
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
});

describe('a standalone page', () => {
  it('inlines its local stylesheets, scripts, images and fonts as data URLs, and leaves remote ones to the policy', async () => {
    page({
      'index.html': [
        '<!doctype html><html lang="en"><head><title>Report</title>',
        '<link rel="stylesheet" href="assets/app.css?v=2"><link rel="icon" href="assets/logo.png">',
        '<style>@import "assets/extra.css"; .hero { background: url(assets/logo.png) }</style>',
        '<link rel="stylesheet" href="https://cdn.example/x.css"></head>',
        '<body><img src="./assets/logo.png" srcset="assets/logo.png 1x, assets/logo@2x.png 2x" alt=""><div style="background-image: url(\'assets/logo.png\')"></div>',
        '<script src="assets/app.js"></script><script src="https://cdn.example/x.js"></script><img src="assets/missing.png"></body></html>',
      ].join(''),
      'assets/app.css': '@font-face { font-family: Brand; src: url("fonts/brand.woff2#iefix") format("woff2") } body { color: red }',
      'assets/extra.css': '.x { background: url(logo.png) }',
      'assets/fonts/brand.woff2': 'wOF2font',
      'assets/logo.png': PNG,
      'assets/logo@2x.png': PNG,
      'assets/app.js': 'window.ran = true;',
    });
    const out = await html();
    const pngUrl = `data:image/png;base64,${b64(PNG)}`;
    const appCss = `@font-face { font-family: Brand; src: url("data:font/woff2;base64,${b64('wOF2font')}#iefix") format("woff2") } body { color: red }`;
    expect(out).toContain(`<link rel="stylesheet" href="data:text/css;base64,${b64(appCss)}">`);
    expect(out).toContain(`<link rel="icon" href="${pngUrl}">`);
    expect(out).toContain(`@import "data:text/css;base64,${b64(`.x { background: url("${pngUrl}") }`)}"; .hero { background: url("${pngUrl}") }`);
    expect(out).toContain(`<img src="${pngUrl}" srcset="${pngUrl} 1x, ${pngUrl} 2x" alt="">`);
    expect(out).toContain(`style="background-image: url(&quot;${pngUrl}&quot;)"`);
    expect(out).toContain(`<script src="data:text/javascript;base64,${b64('window.ran = true;')}"></script>`);
    expect(out).toContain('<link rel="stylesheet" href="https://cdn.example/x.css">');
    expect(out).toContain('<script src="https://cdn.example/x.js"></script>');
    expect(out).toContain('<img src="assets/missing.png">');
  });

  it('inlines a srcset\'s local candidates and keeps every other candidate as written, a data: URL\'s comma included', async () => {
    const inline = 'data:image/gif;base64,R0lGODlhAQABAAAAACw=';
    page({
      'index.html': `<img srcset="${inline} 1x,assets/logo.png 2x,  https://cdn.example/a,b.png 3x , assets/logo.png (min-width: 1px, x) 4x">`,
      'assets/logo.png': PNG,
    });
    const pngUrl = `data:image/png;base64,${b64(PNG)}`;
    expect(await html()).toContain(`<img srcset="${inline} 1x,${pngUrl} 2x,  https://cdn.example/a,b.png 3x , ${pngUrl} (min-width: 1px, x) 4x">`);
  });

  it('starts its head with the charset, the network-off policy and the stub, before anything of the page', async () => {
    page({ 'index.html': '<html lang="el"><head><script>window.first = 1</script><title>T</title></head><body><p>x</p></body></html>' });
    const out = await html();
    expect(STANDALONE_CSP).toBe("default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; media-src data: blob:; worker-src blob:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'");
    const head = `<!DOCTYPE html>\n<html lang="el"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STANDALONE_CSP.replace(/&/g, '&amp;')}"><meta http-equiv="x-dns-prefetch-control" content="off"><link rel="icon" href="data:,"><script>${standaloneStub()}</script><style>${standaloneThemeCss(LOOK)}</style><script>window.first = 1</script>`;
    expect(out.startsWith(head)).toBe(true);
    expect(out.indexOf('<meta charset="utf-8">')).toBeLessThan(1024);
  });

  it('puts the policy first for a page with no html, head or body element, and keeps the page', async () => {
    for (const [source, kept] of [
      ['<script>fetch("https://x.example")</script><p>bare</p>', '<p>bare</p>'],
      ['<!doctype html><title>T</title><img src="https://x.example/a.png">', '<img src="https://x.example/a.png">'],
      ['<head><script>1</script></head><body>b</body>', '<script>1</script>'],
    ]) {
      page({ 'index.html': source! });
      const out = await html(undefined);
      expect(out.startsWith(`<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${STANDALONE_CSP}"><meta http-equiv="x-dns-prefetch-control" content="off"><link rel="icon" href="data:,"><script>${standaloneStub()}</script>`), source).toBe(true);
      expect(out, source).toContain(kept);
    }
  });

  it('drops a refresh, a base, every hint that reaches a host before a fetch and an icon it cannot inline', async () => {
    page({ 'index.html': '<html><head><meta http-equiv="Refresh" content="0;url=https://x.example"><base href="https://x.example/"><link rel="dns-prefetch" href="//x.example"><link rel="preconnect" href="https://x.example"><link rel="prefetch" href="https://x.example/a"><link rel="modulepreload" href="https://x.example/m.js"><link rel="next" href="https://x.example/2"><link rel="shortcut icon" href="https://x.example/favicon.ico"><link rel="apple-touch-icon" href="assets/missing.png"></head><body></body></html>' });
    const out = await html();
    expect(out).not.toContain('x.example');
    expect(out).not.toContain('missing.png');
  });

  it('carries the theme variables with font family names only, and refuses a value outside its token\'s format', async () => {
    const css = standaloneThemeCss(LOOK);
    expect(css).toContain("color-scheme: dark; --damocles-bg: #112233;");
    expect(css).toContain("--damocles-font: 'Inter', system-ui, sans-serif;");
    expect(css).not.toMatch(/url\(|@font-face/);
    expect(() => standaloneThemeCss({ ...LOOK, palette: { ...LOOK.palette, '--d-font': "x; } body { background: url(https://x.example)" } })).toThrow('not a valid token value');
    expect(() => standaloneThemeCss({ ...LOOK, palette: { ...LOOK.palette, '--d-bg': undefined } as never })).toThrow('not a valid token value');
  });

  it('charges the cap at every place a file lands, before the page is assembled', async () => {
    page({ 'index.html': '<img src="assets/a.png"><img src="assets/a.png"><img src="assets/a.png">', 'assets/a.png': Buffer.alloc(9 * 1024 * 1024) });
    const made = await standaloneHtml(ID, LOOK);
    expect(made && 'refused' in made).toBe(true);
  });

  it('charges every url() a stylesheet\'s text holds, comments included, and rewrites only @import strings', async () => {
    const copies = Array.from({ length: 4 }, () => '/* url(big.png) */').join('\n');
    page({ 'index.html': '<link rel="stylesheet" href="assets/a.css">', 'assets/a.css': `.x { background: url(big.png) }\n${copies}`, 'assets/big.png': Buffer.alloc(9 * 1024 * 1024) });
    const made = await standaloneHtml(ID, LOOK);
    expect(made && 'refused' in made).toBe(true);
    page({ 'index.html': '<style>.y { content: "logo.png" } .z { background: url(assets/logo.png) }</style>', 'assets/logo.png': PNG });
    expect(await html()).toContain(`.y { content: "logo.png" } .z { background: url("data:image/png;base64,${b64(PNG)}") }`);
  });

  it('is refused past 32 MB once inlined, and answers nothing without index.html', async () => {
    page({ 'index.html': '<img src="assets/a.png"><img src="assets/b.png">', 'assets/a.png': Buffer.alloc(13 * 1024 * 1024), 'assets/b.png': Buffer.alloc(13 * 1024 * 1024) });
    const made = await standaloneHtml(ID, LOOK);
    expect(made && 'refused' in made && englishText(made.refused)).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
    fs.rmSync(path.join(artifactFolderOf(ID), 'index.html'));
    expect(await standaloneHtml(ID, LOOK)).toBeUndefined();
  });
});

describe('the standalone window.damocles', () => {
  const install = (ops?: readonly string[]): { damocles: Record<string, unknown> & { version: number; state: Record<string, (...args: unknown[]) => Promise<unknown>> } } => {
    const context = vm.createContext({ DOMException });
    vm.runInContext(standaloneStub(ops), context);
    return context as never;
  };

  it('keeps saved state in memory with the app\'s key, depth and quota checks, deeply frozen', async () => {
    const { damocles } = install();
    expect(damocles.version).toBe(1);
    expect(Object.isFrozen(damocles) && Object.isFrozen(damocles.state) && Object.isFrozen(damocles.state['set'])).toBe(true);
    await damocles.state['set']!('count', { n: 3 });
    expect(await damocles.state['get']!('count')).toEqual({ n: 3 });
    expect(await damocles.state['get']!('none')).toBeUndefined();
    expect(await damocles.state['keys']!()).toEqual(['count']);
    await damocles.state['remove']!('count');
    expect(await damocles.state['keys']!()).toEqual([]);
    await expect(damocles.state['set']!('a\u0001', 1)).rejects.toMatchObject({ name: 'TypeError' });
    await expect(damocles.state['get']!('')).rejects.toMatchObject({ name: 'TypeError' });
    await expect(damocles.state['set']!('a', () => 1)).rejects.toThrow('The value has no JSON form.');
    let deep: unknown = 1;
    for (let n = 0; n < 33; n++) deep = [deep];
    await expect(damocles.state['set']!('deep', deep)).rejects.toMatchObject({ name: 'TypeError' });
    const quota = await damocles.state['set']!('big', 'x'.repeat(STATE_QUOTA_BYTES)).then(() => undefined, (err: { name: string }) => err.name);
    expect(quota).toBe('QuotaExceededError');
    expect(await damocles.state['keys']!()).toEqual([]);
    expect(MAX_STATE_KEYS).toBe(100_000);
  });

  it('rejects every call other than saved state with "not available outside Damocles"', async () => {
    const { damocles } = install(['state.get', 'state.set', 'state.remove', 'state.keys', 'chat.send', 'model.complete']);
    await expect((damocles['chat'] as Record<string, () => Promise<unknown>>)['send']!()).rejects.toThrow('not available outside Damocles');
    await expect((damocles['model'] as Record<string, () => Promise<unknown>>)['complete']!()).rejects.toThrow('not available outside Damocles');
    expect(await damocles.state['keys']!()).toEqual([]);
  });

  it('puts each page action and the tool call where the app does, openFile on window.damocles itself, each rejecting', async () => {
    const { damocles } = install();
    expect(Object.keys(damocles)).toEqual(['version', 'state', 'chat', 'openFile', 'model', 'tools']);
    expect(Object.isFrozen(damocles['chat']) && Object.isFrozen(damocles['model']) && Object.isFrozen(damocles['tools'])).toBe(true);
    await expect((damocles['tools'] as Record<string, (name: string, input: object) => Promise<unknown>>)['call']!('ForgeIssues', {})).rejects.toThrow('not available outside Damocles');
    await expect((damocles['openFile'] as (path: string, line: number) => Promise<unknown>)('src/x.ts', 42)).rejects.toThrow('not available outside Damocles');
    await expect((damocles['chat'] as Record<string, () => Promise<unknown>>)['send']!()).rejects.toThrow('not available outside Damocles');
    await expect((damocles['model'] as Record<string, () => Promise<unknown>>)['complete']!()).rejects.toThrow('not available outside Damocles');
  });
});

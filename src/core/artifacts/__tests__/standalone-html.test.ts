import * as fs from 'node:fs';
import * as path from 'node:path';
import { format } from 'node:util';
import * as vm from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ArtifactStateSnapshot } from '../../../shared/artifact-check';
import { ARTIFACT_THEME_VARS } from '../../../shared/artifact-theme-vars';
import { MAX_STATE_KEYS, STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { englishText } from '../../../shared/localized-text';
import { MAX_STANDALONE_HTML_BYTES, type ArtifactExportLook } from '../../../shared/types/bundles';
import { DAMOCLES_ARTIFACTS_DIR } from '../../paths';
import { artifactFolderOf } from '../artifact-paths';
import { artifactStateKeys, artifactStateSet, flushArtifactStates } from '../artifact-state';
import { STANDALONE_CSP } from '../../page-folders/serve-policy';
import { standaloneHtml, standaloneStub, standaloneThemeCss } from '../standalone-html';

const logs = vi.hoisted((): string[] => []);
vi.mock('../../logger', () => ({ log: (...args: unknown[]) => { logs.push(format(...args)); } }));

const ID = '0190a0b1-0000-7000-8000-000000000701.report';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const b64 = (text: string | Buffer): string => Buffer.from(text).toString('base64');

const LOOK: ArtifactExportLook = {
  kind: 'dark',
  palette: Object.fromEntries(ARTIFACT_THEME_VARS.map(([, token]) => [token, token === '--d-font' ? "'Inter', system-ui, sans-serif" : token === '--d-mono' ? "'JetBrains Mono', monospace" : token.endsWith('-size') ? '13px' : '#112233'])),
};
const UNSEEDED = { look: LOOK, includeState: false };
const SEEDED = { look: LOOK, includeState: true };

function page(files: Record<string, string | Buffer>): void {
  const dir = artifactFolderOf(ID);
  for (const [relPath, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, relPath)), { recursive: true });
    fs.writeFileSync(path.join(dir, relPath), content);
  }
}

/** The page's text as a browser decodes the file: UTF-8, its byte order mark taken off. */
async function html(look: ArtifactExportLook | undefined = LOOK, includeState = false): Promise<string> {
  const made = await standaloneHtml(ID, { ...(look ? { look } : {}), includeState });
  if (!made || 'refused' in made) throw new Error('not made');
  expect(made.fileName).toBe('report.html');
  return new TextDecoder('utf-8', { fatal: true }).decode(made.bytes);
}

type Damocles = Record<string, unknown> & { version: number; state: Record<string, (...args: unknown[]) => Promise<unknown>> };

/** Runs a stub's script as a page load does, in a fresh global. */
function load(script: string): { damocles: Damocles } {
  const context = vm.createContext({ DOMException });
  vm.runInContext(script, context);
  return context as never;
}

/** The first script of a standalone page's head, the stub, as an HTML parser ends it: at the first `</script`. */
const stubOf = (page: string): string => page.slice(page.indexOf('<script>') + '<script>'.length, page.search(/<\/script/i));

const allow = async (): Promise<void> => undefined;

beforeEach(async () => {
  // a test's pending saved state lands before its folder goes, never in the next test's
  await flushArtifactStates();
  fs.rmSync(DAMOCLES_ARTIFACTS_DIR, { recursive: true, force: true });
  logs.length = 0;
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
  });

  it('starts with one UTF-8 byte order mark, which decides the encoding however far a long root element pushes the charset', async () => {
    page({ 'index.html': `<html lang="el" data-note="${'κ'.repeat(600)}"><head><title>Τίτλος</title></head><body><p>Καλημέρα κόσμε ✓</p></body></html>` });
    const made = await standaloneHtml(ID, UNSEEDED);
    if (!made || 'refused' in made) throw new Error('not made');
    const bytes = Buffer.from(made.bytes);
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    // past the bytes the HTML encoding prescan reads, so only the byte order mark names UTF-8 to a file:// page
    expect(bytes.indexOf('<meta charset="utf-8">')).toBeGreaterThan(1024);
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    expect(text.startsWith(`<!DOCTYPE html>\n<html lang="el" data-note="${'κ'.repeat(600)}"><head><meta charset="utf-8">`)).toBe(true);
    expect(text).toContain('<title>Τίτλος</title>');
    expect(text).toContain('<p>Καλημέρα κόσμε ✓</p>');
    expect(text).not.toContain('\uFEFF');
  });

  it('counts its byte order mark toward the 32 MB cap', async () => {
    const MiB = 1024 * 1024;
    page({ 'assets/a.png': Buffer.alloc(12 * MiB), 'assets/b.png': Buffer.alloc(12 * MiB - 30_000) });
    // the page's length, or 'refused'
    const made = async (pad: number): Promise<number | 'refused'> => {
      page({ 'index.html': `<p>${'p'.repeat(pad)}</p><img src="assets/a.png"><img src="assets/b.png">` });
      const result = await standaloneHtml(ID, UNSEEDED);
      if (!result) throw new Error('not made');
      return 'refused' in result ? 'refused' : result.bytes.length;
    };
    const short = await made(0);
    if (short === 'refused') throw new Error('refused below the cap');
    const pad = MAX_STANDALONE_HTML_BYTES - short;
    expect(await made(pad)).toBe(MAX_STANDALONE_HTML_BYTES);
    expect(await made(pad + 1)).toBe('refused');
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
    const made = await standaloneHtml(ID, UNSEEDED);
    expect(made && 'refused' in made).toBe(true);
  });

  it('charges every url() a stylesheet\'s text holds, comments included, and rewrites only @import strings', async () => {
    const copies = Array.from({ length: 4 }, () => '/* url(big.png) */').join('\n');
    page({ 'index.html': '<link rel="stylesheet" href="assets/a.css">', 'assets/a.css': `.x { background: url(big.png) }\n${copies}`, 'assets/big.png': Buffer.alloc(9 * 1024 * 1024) });
    const made = await standaloneHtml(ID, UNSEEDED);
    expect(made && 'refused' in made).toBe(true);
    page({ 'index.html': '<style>.y { content: "logo.png" } .z { background: url(assets/logo.png) }</style>', 'assets/logo.png': PNG });
    expect(await html()).toContain(`.y { content: "logo.png" } .z { background: url("data:image/png;base64,${b64(PNG)}") }`);
  });

  it('is refused past 32 MB once inlined, and answers nothing without index.html', async () => {
    page({ 'index.html': '<img src="assets/a.png"><img src="assets/b.png">', 'assets/a.png': Buffer.alloc(13 * 1024 * 1024), 'assets/b.png': Buffer.alloc(13 * 1024 * 1024) });
    const made = await standaloneHtml(ID, UNSEEDED);
    expect(made && 'refused' in made && englishText(made.refused)).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
    fs.rmSync(path.join(artifactFolderOf(ID), 'index.html'));
    expect(await standaloneHtml(ID, UNSEEDED)).toBeUndefined();
  });
});

describe('a standalone page with its saved state', () => {
  const stateFile = (): string => path.join(artifactFolderOf(ID), 'state.json');

  it('is, without Include saved state, byte for byte the page with none, whatever state.json holds', async () => {
    page({ 'index.html': '<title>T</title><p>x</p>' });
    const without = await html();
    expect(without).toContain(`<script>${standaloneStub()}</script>`);
    fs.writeFileSync(stateFile(), JSON.stringify({ count: 3 }));
    expect(await html()).toBe(without);
    fs.rmSync(stateFile());
    expect(await html(LOOK, true)).toBe(without);
  });

  it('opens with the saved state, keeps changes in memory, and starts from the saved state again at each load', async () => {
    page({ 'index.html': '<title>T</title><p>x</p>' });
    await artifactStateSet(ID, 'count', '3', allow);
    await artifactStateSet(ID, 'list', '[1,{"a":"b"}]', allow);
    const stub = stubOf(await html(LOOK, true));
    const first = load(stub).damocles;
    expect(await first.state['keys']!()).toEqual(['count', 'list']);
    expect(await first.state['get']!('list')).toEqual([1, { a: 'b' }]);
    await first.state['set']!('count', 4);
    await first.state['remove']!('list');
    const reloaded = load(stub).damocles;
    expect(await reloaded.state['get']!('count')).toBe(3);
    expect(await reloaded.state['keys']!()).toEqual(['count', 'list']);
  });

  it('writes the saved state still pending before it reads it', async () => {
    page({ 'index.html': '<p>x</p>' });
    // the pending write waits on a timer that never fires here, so only the export's own release lets it land
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await artifactStateSet(ID, 'count', '3', allow);
      const stub = stubOf(await html(LOOK, true));
      expect(await load(stub).damocles.state['get']!('count')).toBe(3);
      expect(JSON.parse(fs.readFileSync(stateFile(), 'utf8'))).toEqual({ count: 3 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a key or value holding </script>, <!-- or a line separator inside its script', async () => {
    page({ 'index.html': '<html><head><title>T</title></head><body><p id="after">kept</p></body></html>' });
    const key = '</script><script>window.pwned = 1</script><!--';
    const value = { html: '</SCRIPT ><!-- --> \u2028\u2029 <script>' };
    fs.writeFileSync(stateFile(), JSON.stringify({ [key]: value }));
    const out = await html(LOOK, true);
    const stub = stubOf(out);
    expect(stub).not.toMatch(/<!--|[\u2028\u2029]/);
    const { damocles } = load(stub);
    expect(await damocles.state['keys']!()).toEqual([key]);
    expect(await damocles.state['get']!(key)).toEqual(value);
    expect(out.match(/<\/script/gi)).toHaveLength(1);
    expect(out.endsWith('<body><p id="after">kept</p></body></html>\n')).toBe(true);
  });

  it('moves aside a state.json that is no saved state and logs it, as the page\'s own read does, and exports the page as it would without one', async () => {
    page({ 'index.html': '<p>x</p>' });
    const without = await html();
    const folder = artifactFolderOf(ID);
    const aside = (): string[] => fs.readdirSync(folder).filter((name) => /^state\.corrupt-\d+\.json$/.test(name));
    for (const text of ['{"a": 1', '[1]', '{"good": 1, "bad\\u0001key": 2}', `{"deep": ${'['.repeat(40)}${']'.repeat(40)}}`]) {
      for (const name of aside()) fs.rmSync(path.join(folder, name));
      logs.length = 0;
      fs.writeFileSync(stateFile(), text);
      expect(await html(LOOK, true), text).toBe(without);
      expect(fs.existsSync(stateFile()), text).toBe(false);
      expect(aside().map((name) => fs.readFileSync(path.join(folder, name), 'utf8')), text).toEqual([text]);
      expect(logs.filter((line) => line.includes(ID) && line.includes(path.join(folder, aside()[0]!))), text).toHaveLength(1);
      expect(await artifactStateKeys(ID, allow), text).toEqual({ keys: [], bytes: 0 });
    }
  });

  it('charges the saved state against the cap with the page\'s own bytes, before the page is assembled', async () => {
    // the page's own bytes are charged as read, a <base> it drops included, so only the seed's charge passes the cap here
    page({ 'index.html': `<base href="${'a'.repeat(15 * 1024 * 1024)}"><p>x</p>` });
    // each < is six characters escaped
    fs.writeFileSync(stateFile(), JSON.stringify({ big: '<'.repeat(3 * 1024 * 1024) }));
    const unseeded = await standaloneHtml(ID, UNSEEDED);
    expect(unseeded && 'bytes' in unseeded).toBe(true);
    const made = await standaloneHtml(ID, SEEDED);
    expect(made && 'refused' in made && englishText(made.refused)).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
  });
});

describe('the standalone window.damocles', () => {
  const install = (options?: { readonly ops?: readonly string[]; readonly seed?: ArtifactStateSnapshot }): { damocles: Damocles } => load(standaloneStub(options));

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

  it('starts from a seed, leaving out each entry set would refuse, and counts the rest toward the quota', async () => {
    const seed: ArtifactStateSnapshot = [
      ['count', '3'],
      ['__proto__', '{"kept":true}'],
      ['bad\u0001key', '1'],
      ['deep', `${'['.repeat(33)}${']'.repeat(33)}`],
      ['notJson', '{'],
      ['big', JSON.stringify('x'.repeat(STATE_QUOTA_BYTES))],
      ['fill', JSON.stringify('y'.repeat(STATE_QUOTA_BYTES - 100))],
    ];
    const { damocles } = install({ seed });
    expect(await damocles.state['keys']!()).toEqual(['count', '__proto__', 'fill']);
    expect(await damocles.state['get']!('__proto__')).toEqual({ kept: true });
    const quota = await damocles.state['set']!('more', 'z'.repeat(200)).then(() => undefined, (err: { name: string }) => err.name);
    expect(quota).toBe('QuotaExceededError');
    await damocles.state['remove']!('fill');
    await damocles.state['set']!('more', 'z'.repeat(200));
    expect(await damocles.state['keys']!()).toEqual(['count', '__proto__', 'more']);
  });

  it('starts from at most MAX_STATE_KEYS seeded keys', async () => {
    const seed = Array.from({ length: MAX_STATE_KEYS + 1 }, (_, n): readonly [string, string] => [`k${n}`, '1']);
    const { damocles } = install({ seed });
    const keys = (await damocles.state['keys']!()) as string[];
    expect(keys).toHaveLength(MAX_STATE_KEYS);
    expect(keys.at(-1)).toBe(`k${MAX_STATE_KEYS - 1}`);
  });

  it('rejects every call other than saved state with "not available outside Damocles"', async () => {
    const { damocles } = install({ ops: ['state.get', 'state.set', 'state.remove', 'state.keys', 'chat.send', 'model.complete'] });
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

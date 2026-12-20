import { describe, expect, it } from 'vitest';
import { englishText } from '../../../shared/localized-text';
import { MAX_STANDALONE_HTML_BYTES } from '../../../shared/types/bundles';
import { PageTooLarge, standalonePage, type StandalonePageOptions } from '../standalone-page';

const CSP = "default-src 'none'; script-src 'unsafe-inline' data:";
const HEAD = '<style id="damocles-part">p{}</style>';

/** A folder of files by relative path; a path past `tooLarge` reads as one past the gate's own bound. */
function folder(files: Record<string, string>, tooLarge: ReadonlySet<string> = new Set()): StandalonePageOptions['read'] {
  return async (relPath) => {
    if (tooLarge.has(relPath)) throw new PageTooLarge();
    const text = files[relPath];
    return text === undefined ? undefined : Buffer.from(text);
  };
}

async function built(source: string, files: Record<string, string>, entry = 'index.html'): Promise<string> {
  const made = await standalonePage(source, { read: folder(files), entry, csp: CSP, runsScripts: true, head: [HEAD], charged: Buffer.byteLength(source) });
  if ('refused' in made) throw new Error(englishText(made.refused));
  return new TextDecoder('utf-8', { fatal: true }).decode(made.bytes);
}

async function refusal(source: string, files: Record<string, string>, tooLarge?: ReadonlySet<string>): Promise<string> {
  const made = await standalonePage(source, { read: folder(files, tooLarge), entry: 'index.html', csp: CSP, runsScripts: true, head: [HEAD], charged: Buffer.byteLength(source) });
  if (!('refused' in made)) throw new Error('not refused');
  return englishText(made.refused);
}

/** The page's import map, each data URL decoded to its type and text; undefined when the page has none. */
function importMap(page: string): Map<string, { readonly type: string; readonly text: string }> | undefined {
  const match = /<script type="importmap">([^<]*)<\/script>/.exec(page);
  if (!match) return undefined;
  const { imports } = JSON.parse(match[1]!) as { imports: Record<string, string> };
  return new Map(Object.entries(imports).map(([key, url]) => {
    const parsed = /^data:([^;,]+);base64,(.*)$/.exec(url);
    if (!parsed) throw new Error(`${key} maps to ${url}`);
    return [key, { type: parsed[1]!, text: Buffer.from(parsed[2]!, 'base64').toString('utf8') }];
  }));
}

const inlineModules = (page: string): string[] => [...page.matchAll(/<script type="module">([\s\S]*?)<\/script>/g)].map((match) => match[1]!);

describe('a standalone page\'s module scripts', () => {
  it('maps a module imported from several places to one key, so the page holds one module record of it', async () => {
    const page = await built(
      '<html><head><script type="module">import { count } from "./lib/shared.js"; import "./a.js";</script></head><body><script type="module" src="b.js"></script></body></html>',
      {
        'lib/shared.js': 'export let count = 0; export const bump = () => { count += 1; };',
        'a.js': 'import { bump } from "./lib/shared.js"; bump();',
        'b.js': "import { count } from './lib/shared.js'; console.log(count);",
      },
    );
    const map = importMap(page)!;
    expect([...map.keys()].sort()).toEqual(['@page/a.js', '@page/b.js', '@page/lib/shared.js']);
    expect(map.get('@page/a.js')).toEqual({ type: 'text/javascript', text: 'import { bump } from "@page/lib/shared.js"; bump();' });
    expect(map.get('@page/b.js')!.text).toBe("import { count } from '@page/lib/shared.js'; console.log(count);");
    // a module script of a file becomes an import of its key, so it is the same record the other scripts import
    expect(inlineModules(page)).toEqual(['import { count } from "@page/lib/shared.js"; import "@page/a.js";', 'import "@page/b.js";']);
    expect(page).not.toContain('src="b.js"');
  });

  it('maps a cycle once per module', async () => {
    const map = importMap(await built('<script type="module">import "./a.js";</script>', {
      'a.js': 'import { b } from "./b.js"; export const a = () => b;',
      'b.js': 'import { a } from "./a.js"; export const b = () => a;',
    }))!;
    expect(map.get('@page/a.js')!.text).toBe('import { b } from "@page/b.js"; export const a = () => b;');
    expect(map.get('@page/b.js')!.text).toBe('import { a } from "@page/a.js"; export const b = () => a;');
    expect(map.size).toBe(2);
  });

  it('follows an import() of a string literal, and leaves a computed one, a template with a substitution and import.meta as written', async () => {
    const map = importMap(await built(
      "<script type=\"module\">const lazy = await import('./lazy.js'); import(`./tpl.js`); import('./' + name); import(`./locales/${lang}.js`); new URL('./x.png', import.meta.url);</script>",
      { 'lazy.js': 'export default 1;', 'tpl.js': 'export default 2;', 'locales/en.js': '' },
    ));
    expect([...map!.keys()].sort()).toEqual(['@page/lazy.js', '@page/tpl.js']);
  });

  it('rewrites the dynamic import in place', async () => {
    const page = await built("<script type=\"module\">const lazy = await import('./lazy.js'); import('./' + name);</script>", { 'lazy.js': 'export default 1;' });
    expect(inlineModules(page)).toEqual(["const lazy = await import(\"@page/lazy.js\"); import('./' + name);"]);
  });

  it('maps a JSON import to a JSON data URL and a CSS import to a stylesheet with its own files inlined', async () => {
    const map = importMap(await built(
      '<script type="module">import data from "./data/items.json" with { type: "json" }; import sheet from "./styles/app.css" with { type: "css" }; document.adoptedStyleSheets = [sheet];</script>',
      { 'data/items.json': '{"items":[1,2]}', 'styles/app.css': '.logo { background: url(../img/logo.svg) }', 'img/logo.svg': '<svg/>' },
    ))!;
    expect(map.get('@page/data/items.json')).toEqual({ type: 'application/json', text: '{"items":[1,2]}' });
    expect(map.get('@page/styles/app.css')).toEqual({ type: 'text/css', text: `.logo { background: url("data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}") }` });
  });

  it('leaves a path out of the folder, a missing file, a remote URL, a bare name and a rooted path as written', async () => {
    const source = '<script type="module">import "./a.js"; import "../outside.js"; import "./missing.js"; import "https://cdn.example/x.js"; import "vue"; import "/root.js";</script>';
    const page = await built(source, { 'a.js': '', 'outside.js': '', 'root.js': '' });
    expect([...importMap(page)!.keys()]).toEqual(['@page/a.js']);
    expect(inlineModules(page)).toEqual(['import "@page/a.js"; import "../outside.js"; import "./missing.js"; import "https://cdn.example/x.js"; import "vue"; import "/root.js";']);
  });

  it('resolves a module\'s imports from its own file, and an inline script\'s from the page\'s', async () => {
    const map = importMap(await built('<script type="module">import "../lib/main.js";</script>', {
      'lib/main.js': 'import "./util/fmt.js"; import "../screens/local.js";',
      'lib/util/fmt.js': '',
      'screens/local.js': '',
    }, 'screens/S1-home.html'))!;
    expect(map.get('@page/lib/main.js')!.text).toBe('import "@page/lib/util/fmt.js"; import "@page/screens/local.js";');
  });

  it('keys a file whose name holds a quote or an angle bracket in a form no string or element it lands in can end', async () => {
    const page = await built('<script type="module">import "./it\'s.js"; import "./a%3Cb.js";</script>', { "it's.js": '', 'a<b.js': '' });
    expect([...importMap(page)!.keys()]).toEqual(['@page/it%27s.js', '@page/a%3Cb.js']);
  });

  it('places the import map after the policy and Damocles\' own head parts and before any script of the page', async () => {
    const page = await built('<html><head><script>window.early = 1;</script><script type="module">import "./a.js";</script></head><body></body></html>', { 'a.js': '' });
    const at = (needle: string): number => page.indexOf(needle);
    expect(at('<meta http-equiv="Content-Security-Policy"')).toBeLessThan(at(HEAD));
    expect(at(HEAD)).toBeLessThan(at('<script type="importmap">'));
    expect(at('<script type="importmap">')).toBeLessThan(at('<script>window.early'));
    expect(page.match(/<script type="importmap">/g)).toHaveLength(1);
  });

  it('adds no import map, and leaves a module script of a file a data URL, when no module imports a file', async () => {
    const page = await built('<script type="module">import "https://cdn.example/x.js"; import "vue";</script><script type="module" src="app.js"></script>', { 'app.js': 'console.log(1);' });
    expect(importMap(page)).toBeUndefined();
    expect(page).toContain(`<script type="module" src="data:text/javascript;base64,${Buffer.from('console.log(1);').toString('base64')}"></script>`);
  });

  it('leaves a module that does not lex as written and follows none of its imports', async () => {
    const map = importMap(await built('<script type="module">import "./a.js";</script>', { 'a.js': 'import "./b.js"; import "', 'b.js': '' }))!;
    expect([...map.keys()]).toEqual(['@page/a.js']);
    expect(map.get('@page/a.js')!.text).toBe('import "./b.js"; import "');
  });

  it('refuses a graph deeper than 8 imports, and maps one exactly 8 deep', async () => {
    const chain = (length: number): Record<string, string> => Object.fromEntries(Array.from({ length }, (_, index) => [`m${index + 1}.js`, index + 1 < length ? `import "./m${index + 2}.js";` : '']));
    expect(importMap(await built('<script type="module">import "./m1.js";</script>', chain(8)))!.size).toBe(8);
    expect(await refusal('<script type="module">import "./m1.js";</script>', chain(9))).toBe('This page\'s module scripts import more than 256 files or nest imports deeper than 8, the most a standalone page maps.');
  });

  it('refuses a graph of more than 256 modules, and maps one of exactly 256', async () => {
    const many = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_, index) => [`m${index}.js`, '']));
    const importing = (count: number): string => `<script type="module">${Array.from({ length: count }, (_, index) => `import "./m${index}.js";`).join('')}</script>`;
    expect(importMap(await built(importing(256), many(256)))!.size).toBe(256);
    expect(await refusal(importing(257), many(257))).toContain('more than 256 files');
  });

  it('charges each module to the size cap once, however many modules import it', async () => {
    const big = `export const pad = "${'x'.repeat(Math.floor(MAX_STANDALONE_HTML_BYTES * 0.6 * 0.75))}";`;
    const importers = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`i${index}.js`, 'import "./big.js";']));
    const source = `<script type="module">${Object.keys(importers).map((name) => `import "./${name}";`).join('')}</script>`;
    expect(importMap(await built(source, { ...importers, 'big.js': big }))!.size).toBe(6);
    const twice = { ...importers, 'big.js': big, 'big2.js': big, 'i0.js': 'import "./big.js"; import "./big2.js";' };
    expect(await refusal(source, twice)).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
  });

  it('charges each module file as it is read, so a graph past the cap is refused once about the cap\'s worth is read', async () => {
    const MIB = 1024 * 1024;
    const files = Object.fromEntries(Array.from({ length: 64 }, (_, index) => [`m${index}.js`, `export const pad = "${'x'.repeat(MIB)}";`]));
    const source = `<script type="module">${Object.keys(files).map((name) => `import "./${name}";`).join('')}</script>`;
    const reads: string[] = [];
    const gate = folder(files);
    const made = await standalonePage(source, { read: async (relPath) => { reads.push(relPath); return gate(relPath); }, entry: 'index.html', csp: CSP, runsScripts: true, head: [], charged: source.length });
    expect('refused' in made && englishText(made.refused)).toBe('This page with its files inlined would be larger than 32 MB, the most a standalone page holds.');
    // each module is a little over 1 MiB, a data URL a little over 4/3 MiB, so the 32 MiB cap passes at the 24th
    expect(reads.length).toBe(24);
  });

  it('exports a page of more than 256 module scripts of files that import nothing, as it did before the import map', async () => {
    const files = Object.fromEntries(Array.from({ length: 300 }, (_, index) => [`m${index}.js`, `window.n${index} = 1;`]));
    const page = await built(Object.keys(files).map((name) => `<script type="module" src="${name}"></script>`).join(''), files);
    expect(importMap(page)).toBeUndefined();
    expect(page).toContain(`<script type="module" src="data:text/javascript;base64,${Buffer.from('window.n299 = 1;').toString('base64')}"></script>`);
  });

  it('adds no import map when a module\'s only imports name a missing file or one the gate refuses', async () => {
    const source = '<script type="module">import "./missing.js"; import "./refused.js";</script><script type="module" src="app.js"></script>';
    const gate = folder({ 'app.js': 'console.log(1);' });
    const made = await standalonePage(source, { read: async (relPath) => (relPath === 'refused.js' ? undefined : gate(relPath)), entry: 'index.html', csp: CSP, runsScripts: true, head: [], charged: 0 });
    if ('refused' in made) throw new Error('refused');
    const page = Buffer.from(made.bytes).toString('utf8');
    expect(importMap(page)).toBeUndefined();
    expect(inlineModules(page)).toEqual(['import "./missing.js"; import "./refused.js";']);
    expect(page).toContain(`<script type="module" src="data:text/javascript;base64,${Buffer.from('console.log(1);').toString('base64')}"></script>`);
  });

  it('builds no import map for a page whose policy runs no scripts', async () => {
    const made = await standalonePage('<script type="module">import "./a.js";</script>', { read: folder({ 'a.js': '' }), entry: 'index.html', csp: "script-src 'none'", runsScripts: false, head: [], charged: 0 });
    if ('refused' in made) throw new Error('refused');
    expect(importMap(Buffer.from(made.bytes).toString('utf8'))).toBeUndefined();
  });

  it('refuses a module the read gate finds too large', async () => {
    expect(await refusal('<script type="module">import "./a.js";</script>', { 'a.js': '' }, new Set(['a.js']))).toContain('larger than 32 MB');
  });
});

describe('the standalone page builder', () => {
  it('puts the charset, then the given policy first in the head, then the DNS hint, the icon and the given head parts', async () => {
    const page = await built('<html lang="en"><head><title>T</title></head><body></body></html>', {});
    expect(page).toBe(`<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' data:"><meta http-equiv="x-dns-prefetch-control" content="off"><link rel="icon" href="data:,">${HEAD}<title>T</title></head><body></body></html>\n`);
  });

  it('sets the given attributes on the root element', async () => {
    const made = await standalonePage('<html lang="en" data-ds-screen="S1"><body></body></html>', { read: folder({}), entry: 'screens/S1.html', csp: CSP, runsScripts: true, head: [], root: { 'data-damocles-state': 'empty' }, charged: 0 });
    if ('refused' in made) throw new Error('refused');
    const root = /<html [^>]*>/.exec(Buffer.from(made.bytes).toString('utf8'))![0];
    for (const attribute of [' lang="en"', ' data-ds-screen="S1"', ' data-damocles-state="empty"']) expect(root).toContain(attribute);
  });

  // the root element precedes the policy, and a browser may check an inline handler's policy when the attribute is set
  it('drops the root element\'s inline handlers when the policy runs no scripts, and keeps them when it runs scripts', async () => {
    const source = '<html lang="en" onanimationstart="alert(1)" ONLOAD="alert(2)" one="1"><body></body></html>';
    const rootOf = async (runsScripts: boolean): Promise<string> => {
      const made = await standalonePage(source, { read: folder({}), entry: 'screens/S1.html', csp: CSP, runsScripts, head: [], charged: 0 });
      if ('refused' in made) throw new Error('refused');
      return /<html [^>]*>/.exec(Buffer.from(made.bytes).toString('utf8'))![0];
    };
    expect(await rootOf(false)).toBe('<html lang="en">');
    expect(await rootOf(true)).toContain(' onanimationstart="alert(1)"');
  });

  it('inlines a page\'s files from its entry\'s own folder', async () => {
    const page = await built('<link rel="stylesheet" href="../tokens.css"><img src="../assets/a.svg">', { 'tokens.css': ':root{--a:1}', 'assets/a.svg': '<svg/>' }, 'screens/S1.html');
    expect(page).toContain(`href="data:text/css;base64,${Buffer.from(':root{--a:1}').toString('base64')}"`);
    expect(page).toContain(`src="data:image/svg+xml;base64,${Buffer.from('<svg/>').toString('base64')}"`);
  });
});

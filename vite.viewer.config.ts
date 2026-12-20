import { copyFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { foreignLayerRefusal, unlayeredRuleRefusal } from './scripts/protected-layer.ts';
import { FORBIDDEN_VIEWER_FILE, PDFJS_LICENSES, PDFJS_SOURCES } from './src/desktop/main/file-viewer/pdfjs-files';

// viewer-page.ts writes these URLs into every viewer page it builds, so each page's build must emit exactly these names.
const PAGES = {
  media: ['assets/media.js', 'assets/media.css'],
  pdf: ['assets/pdf.js', 'assets/pdf.css'],
} as const;
type Page = keyof typeof PAGES;

const OUT_DIR = resolve(import.meta.dirname, 'dist/desktop-viewer');

/**
 * What a sandboxed page's emitted script must not hold, each with why: a Node built-in or a native module it could only reach
 * through Node, which the page has none of. pdf.js's own Node branches fold away under `define: { process: 'undefined' }`.
 */
export const FORBIDDEN_VIEWER_CODE: ReadonlyArray<readonly [RegExp, string]> = [
  [/@napi-rs\/canvas/, "pdf.js's optional Node canvas"],
  [/["'`]node:[a-z]/, 'a node: module specifier'],
  [/\brequire\d*\(\s*["'`](?:fs|fs\/promises|path|url|module|stream|child_process|http|https|net|os|crypto|zlib|worker_threads)["'`]\s*\)/, 'a require of a Node built-in'],
  [/getBuiltinModule/, "Node's process.getBuiltinModule"],
];

interface ViewerOutput {
  readonly type: string;
  readonly code?: string;
  readonly source?: string | Uint8Array;
}

// Every rule sits in a cascade layer, and only in a page layer (scripts/protected-layer.ts).
function stylesheetProblem(file: string, output: ViewerOutput): string | undefined {
  if (output.type !== 'asset' || !file.endsWith('.css')) return undefined;
  const css = typeof output.source === 'string' ? output.source : output.source === undefined ? undefined : new TextDecoder().decode(output.source);
  if (css === undefined) return `${file} was emitted with no text to check`;
  const refusal = unlayeredRuleRefusal(css) ?? foreignLayerRefusal(css);
  return refusal === undefined ? undefined : `${file}: ${refusal}`;
}

/** The problems of one page's emitted bundle: a missing or extra file, a forbidden file name, forbidden code or an unlayered rule. */
export function viewerBundleProblems(page: Page, bundle: Readonly<Record<string, ViewerOutput>>): string[] {
  const required: readonly string[] = PAGES[page];
  const files = Object.keys(bundle);
  return [
    ...required.filter((file) => !files.includes(file)).map((file) => `the ${page} viewer build did not emit ${file}`),
    ...files.filter((file) => !required.includes(file)).map((file) => `the ${page} viewer build emitted ${file}, which no viewer page loads`),
    ...files.filter((file) => FORBIDDEN_VIEWER_FILE.test(file)).map((file) => `the ${page} viewer build emitted ${file}, a script sandbox file`),
    ...Object.entries(bundle).flatMap(([file, output]) => FORBIDDEN_VIEWER_CODE.filter(([pattern]) => output.type === 'chunk' && pattern.test(output.code ?? '')).map(([, what]) => `${file} holds ${what}`)),
    ...Object.entries(bundle).flatMap(([file, output]) => stylesheetProblem(file, output) ?? []),
  ];
}

function checkedViewerBundle(page: Page): Plugin {
  return {
    name: 'damocles-checked-viewer-bundle',
    generateBundle(_options, bundle) {
      const problems = viewerBundleProblems(page, bundle as unknown as Record<string, ViewerOutput>);
      if (problems.length > 0) this.error(problems.join('; '));
    },
  };
}

// pdf-lib's optional OpenSSL lookup reads `globalThis.process`, which a sandboxed page has none of, so the page takes its absent
// value and the bundle holds no Node path; a pdf-lib that words it otherwise fails the build.
export const PDF_LIB_NODE_CRYPTO = {
  module: /[\\/]@cantoo[\\/]pdf-lib[\\/]es[\\/]core[\\/]crypto\.js$/,
  lookup: "(_b = (_a = globalThis.process) === null || _a === void 0 ? void 0 : _a.getBuiltinModule) === null || _b === void 0 ? void 0 : _b.call(_a, 'crypto')",
} as const;

export function withoutNodeCrypto(code: string, id: string): string | undefined {
  if (!PDF_LIB_NODE_CRYPTO.module.test(id)) return undefined;
  if (code.split(PDF_LIB_NODE_CRYPTO.lookup).length !== 2) throw new Error(`${id} no longer looks up Node's crypto as vite.viewer.config.ts expects`);
  return code.replace(PDF_LIB_NODE_CRYPTO.lookup, 'undefined');
}

function noNodeCrypto(): Plugin {
  return {
    name: 'damocles-no-node-crypto',
    transform(code, id) {
      const replaced = withoutNodeCrypto(code, id);
      return replaced === undefined ? undefined : { code: replaced, map: null };
    },
  };
}

// pdf.js's worker, data files, strings and licenses, copied as they are to the names a PDF view loads (pdfjs-files.ts).
function pdfjsFiles(): Plugin {
  return {
    name: 'damocles-pdfjs-files',
    async writeBundle() {
      const copies = [...[...PDFJS_SOURCES].map(([name, { source }]) => [name, source] as const), ...PDFJS_LICENSES];
      for (const [name, source] of copies) {
        if (FORBIDDEN_VIEWER_FILE.test(name)) this.error(`pdfjs-files.ts names ${name}, a script sandbox file`);
        const target = resolve(OUT_DIR, 'pdfjs', name);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(resolve(import.meta.dirname, source), target);
      }
    },
  };
}

// The file viewers' pages, served from damocles-viewer://<token>/assets/ under a CSP of script-src 'self': one ES module and
// its stylesheet per page, no chunk, no inline script. One build per page (`--mode media`, then `--mode pdf`), so no module
// they share becomes a chunk.
export default defineConfig(({ mode }) => {
  if (mode !== 'media' && mode !== 'pdf') throw new Error(`vite.viewer.config.ts builds one page per run: --mode media or --mode pdf, not ${mode}`);
  const page: Page = mode;
  return {
    plugins: [checkedViewerBundle(page), ...(page === 'pdf' ? [noNodeCrypto(), pdfjsFiles()] : [])],
    root: 'src/desktop/viewer',
    base: '/',
    publicDir: false,
    // pdf.js tests `process` to find Node; the page has none, so its Node branches fold away
    define: { process: 'undefined' },
    build: {
      outDir: OUT_DIR,
      // the media build runs first and starts from an empty folder; the pdf build adds to it
      emptyOutDir: page === 'media',
      sourcemap: false,
      // the PDF page's one module holds pdf.js, its viewer, and pdf-lib and fontkit for the print copy: about 1.7 MB minified
      chunkSizeWarningLimit: 2048,
      modulePreload: false,
      // a small asset as a data: URL would break img-src and font-src 'self'
      assetsInlineLimit: 0,
      rollupOptions: {
        input: { [page]: resolve(import.meta.dirname, `src/desktop/viewer/${page}.ts`) },
        output: {
          format: 'es',
          entryFileNames: 'assets/[name].js',
          chunkFileNames: 'assets/[name].js',
          assetFileNames: 'assets/[name].[ext]',
        },
      },
    },
  };
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build, type Rollup } from 'vite';
import { expect, it } from 'vitest';
import { PDF_LIB_NODE_CRYPTO, withoutNodeCrypto } from '../../vite.viewer.config.ts';

const ROOT = join(__dirname, '..', '..');
const CRYPTO = join(ROOT, 'node_modules', '@cantoo', 'pdf-lib', 'es', 'core', 'crypto.js');
const packageOf = (id: string): string | undefined => /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(id.replaceAll('\\', '/'))?.[1];

it('takes pdf-lib\'s Node crypto lookup out of the PDF view, and fails the build once pdf-lib words it otherwise', () => {
  const source = readFileSync(CRYPTO, 'utf8');
  expect(source).toContain(PDF_LIB_NODE_CRYPTO.lookup);
  const replaced = withoutNodeCrypto(source, CRYPTO)!;
  // a comment still names it; the minified bundle, which the viewer build checks, holds no comment
  expect(replaced).not.toContain('_a.getBuiltinModule');
  expect(replaced).not.toContain('globalThis.process');
  expect(withoutNodeCrypto(source, join(ROOT, 'src', 'desktop', 'viewer', 'pdf-page.ts'))).toBeUndefined();
  expect(() => withoutNodeCrypto(source.replace(PDF_LIB_NODE_CRYPTO.lookup, 'globalThis.process?.getBuiltinModule?.("crypto")'), CRYPTO)).toThrow(/no longer looks up Node's crypto/);
});

// THIRD-PARTY-NOTICES.md names every package the PDF view's bundle holds.
it('bundles into the PDF view only the packages THIRD-PARTY-NOTICES.md lists for it', async () => {
  const output = await build({ configFile: join(ROOT, 'vite.viewer.config.ts'), root: join(ROOT, 'src', 'desktop', 'viewer'), mode: 'pdf', logLevel: 'silent', build: { write: false } }) as Rollup.RollupOutput;
  const chunks = output.output.filter((item): item is Rollup.OutputChunk => item.type === 'chunk');
  const packages = [...new Set(chunks.flatMap((chunk) => Object.keys(chunk.modules)).map(packageOf).filter((name) => name !== undefined))].sort();
  expect(packages).toEqual(['@cantoo/fontkit', '@cantoo/pdf-lib', 'base64-js', 'brotli', 'culori', 'dfa', 'fflate', 'html-entities', 'node-html-better-parser', 'pdfjs-dist', 'restructure', 'tslib']);
  const notices = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8');
  const printCopy = notices.slice(notices.indexOf('## pdf-lib (@cantoo/pdf-lib)'), notices.indexOf('## axe-core'));
  for (const name of packages.filter((each) => each !== 'pdfjs-dist')) expect(printCopy, name).toContain(`### ${name}`);
  expect(notices).toContain('## pdf.js in the desktop app\'s PDF viewer (pdfjs-dist)');
}, 240_000);

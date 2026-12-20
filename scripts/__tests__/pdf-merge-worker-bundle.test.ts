import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { expect, it } from 'vitest';
import { pdfMergeWorkerOptions } from '../../esbuild.config.ts';

const ROOT = join(__dirname, '..', '..');
const posix = (file: string): string => file.replaceAll('\\', '/');
const packageOf = (file: string): string | undefined => /node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(posix(file))?.[1];

// pdf-lib parses and copies synchronously, so only the merge worker may load it; main reaches the worker through its protocol.
it("keeps pdf-lib and the merge worker's modules out of main's bundle", async () => {
  const result = await esbuild.build({
    entryPoints: [join(ROOT, 'src/desktop/main/index.ts')],
    absWorkingDir: ROOT,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    metafile: true,
    packages: 'external',
    external: ['electron'],
    loader: { '.node': 'empty', '.sh': 'text', '.ps1': 'text' },
    logLevel: 'silent',
  });
  const inputs = Object.entries(result.metafile.inputs).map(([file, meta]) => [posix(file), meta.imports.map((imported) => imported.path)] as const);
  expect(inputs.flatMap(([, imports]) => imports).filter((path) => path.startsWith('@cantoo/pdf-lib'))).toEqual([]);
  expect(inputs.map(([file]) => file).filter((file) => file.startsWith('src/desktop/pdf-merge-worker/'))).toEqual(['src/desktop/pdf-merge-worker/protocol.ts']);
}, 120_000);

// THIRD-PARTY-NOTICES.md names every package the worker's bundle holds.
it('bundles only the packages THIRD-PARTY-NOTICES.md lists for the merge worker', async () => {
  const result = await esbuild.build({ ...pdfMergeWorkerOptions, absWorkingDir: ROOT, write: false, metafile: true, logLevel: 'silent' });
  const packages = [...new Set(Object.keys(result.metafile.inputs).map(packageOf).filter((name) => name !== undefined))].sort();
  expect(packages).toEqual(['@cantoo/pdf-lib', 'culori', 'fflate', 'html-entities', 'node-html-better-parser', 'tslib']);
  const notices = readFileSync(join(ROOT, 'THIRD-PARTY-NOTICES.md'), 'utf8');
  const section = notices.slice(notices.indexOf('## pdf-lib (@cantoo/pdf-lib)'), notices.indexOf('## axe-core'));
  for (const name of packages) expect(section, name).toContain(`### ${name}`);
}, 120_000);

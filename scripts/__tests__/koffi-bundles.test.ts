import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import { DESKTOP_BUNDLES, EXTENSION_BUNDLES, SERVER_BUNDLES, themeValidatorOptions, type BundleOptions } from '../../esbuild.config.ts';

// docs/invariants.md "koffi is required lazily": a bundle that does not keep koffi external cannot bundle its native module.
const ROOT = join(__dirname, '..', '..');

const posix = (file: string): string => file.replaceAll('\\', '/');

/** Each chain of src files from `entry` to a file that requires koffi, as `a -> b -> c`; packages stay external. */
async function koffiChains(entry: string): Promise<string[]> {
  const result = await esbuild.build({
    entryPoints: [join(ROOT, entry)],
    absWorkingDir: ROOT,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    metafile: true,
    packages: 'external',
    external: ['electron', 'vscode'],
    loader: { '.node': 'empty', '.sh': 'text', '.ps1': 'text' },
    logLevel: 'silent',
  });
  const inputs = new Map(Object.entries(result.metafile.inputs).map(([file, meta]) => [posix(file), meta.imports.map((imported) => ({ ...imported, path: posix(imported.path) }))]));
  const parent = new Map<string, string | undefined>([[posix(entry), undefined]]);
  const queue = [posix(entry)];
  const chains: string[] = [];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    const imports = inputs.get(file) ?? [];
    if (imports.some((imported) => imported.path === 'koffi')) {
      const chain = [file];
      for (let up = parent.get(file); up !== undefined; up = parent.get(up)) chain.unshift(up);
      chains.push(chain.join(' -> '));
    }
    for (const imported of imports) {
      if (inputs.has(imported.path) && !parent.has(imported.path)) {
        parent.set(imported.path, file);
        queue.push(imported.path);
      }
    }
  }
  return chains;
}

const entryOf = (options: BundleOptions): string => {
  const [entry] = options.entryPoints as string[];
  if (entry === undefined) throw new Error(`${options.outfile} names no entry point`);
  return entry;
};

const ALL_BUNDLES = [...new Map([...EXTENSION_BUNDLES, ...DESKTOP_BUNDLES, ...SERVER_BUNDLES, ...themeValidatorOptions].map((options) => [options.outfile, options])).values()];
const WITHOUT_KOFFI = ALL_BUNDLES.filter((options) => !(options.external ?? []).includes('koffi')).map((options) => [options.outfile, entryOf(options)] as const);

describe('koffi stays out of every bundle that does not keep it external', () => {
  it('covers the workers that import the path functions', () => {
    expect(WITHOUT_KOFFI.map(([outfile]) => outfile)).toEqual(expect.arrayContaining(['dist/session-meta-index-worker.js', 'dist/compass-worker.js']));
  });

  it.each(WITHOUT_KOFFI)('%s reaches no koffi loader', async (_outfile, entry) => {
    expect(await koffiChains(entry)).toEqual([]);
  }, 60_000);

  // the path functions every worker imports, through paths.ts; mapped-drives.ts joins them to Windows' placement
  it.each(['src/core/canonical-path.ts', 'src/core/network-fs.ts', 'src/core/paths.ts'])('%s reaches no koffi loader', async (entry) => {
    expect(await koffiChains(entry)).toEqual([]);
  }, 60_000);

  // docs/invariants.md "The terminal runs in one pty host process": an attach makes its caller one of that console's processes
  it('binds the console calls only in the console helper, never in the pty host or the terminal host', async () => {
    for (const host of ['src/desktop/pty-host/index.ts', 'src/desktop/terminal-host/main.ts']) {
      expect((await koffiChains(host)).map((chain) => chain.split(' -> ').at(-1)), host).toEqual(['src/desktop/daemon/win32-processes.ts']);
    }
    expect(await koffiChains('src/desktop/pty-host/console-helper.ts')).toEqual([
      'src/desktop/pty-host/console-helper.ts -> src/desktop/daemon/win32-processes.ts',
      'src/desktop/pty-host/console-helper.ts -> src/desktop/pty-host/console-reader.ts',
    ]);
  }, 60_000);

  it('finds the chain to each koffi loader of the placement, all through mapped-drives.ts', async () => {
    expect(await koffiChains('src/core/mapped-drives.ts')).toEqual([
      'src/core/mapped-drives.ts -> src/core/dos-devices.ts',
      'src/core/mapped-drives.ts -> src/core/hard-link-names.ts',
      'src/core/mapped-drives.ts -> src/core/net-shares.ts',
      'src/core/mapped-drives.ts -> src/core/this-computer.ts',
    ]);
  }, 60_000);
});

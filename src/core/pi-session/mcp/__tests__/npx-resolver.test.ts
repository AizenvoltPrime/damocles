import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunOptions, RunOutput, SpawnSpec } from '../../../process-launcher';

const state = vi.hoisted(() => ({
  dir: '',
  runs: [] as Array<{ spec: SpawnSpec; options: RunOptions | undefined }>,
  // the version `npm install <name>` picks for a spec that pins none
  latest: {} as Record<string, string>,
  bom: false,
  failInstall: false,
  installGate: undefined as Promise<void> | undefined,
}));

vi.mock('../paths', () => ({
  get MCP_NPX_CACHE_PATH() {
    return path.join(state.dir, 'mcp', 'npx-cache.json');
  },
  get MCP_PACKAGES_DIR() {
    return path.join(state.dir, 'mcp', 'packages');
  },
}));

const ok = (stderr = ''): RunOutput => ({ exit: { code: stderr ? 1 : 0, signal: null }, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) });

/** npm's `install --prefix <dir> <spec>`: the package with a `cli.js` bin and a plain `.bin` shim, as npm writes on Windows. */
async function fakeInstall(args: readonly string[]): Promise<RunOutput> {
  const prefix = args[args.indexOf('--prefix') + 1]!;
  const spec = args[args.length - 1]!;
  const at = spec.lastIndexOf('@');
  const name = at > 0 ? spec.slice(0, at) : spec;
  const requested = at > 0 ? spec.slice(at + 1) : '';
  const pinned = /^\d/.test(requested) ? requested : undefined;
  await state.installGate;
  const modules = path.join(prefix, 'node_modules');
  const packageDir = path.join(modules, ...name.split('/'));
  fs.mkdirSync(packageDir, { recursive: true });
  if (state.failInstall) return ok('npm error code ETIMEDOUT');
  const bin = name.split('/').pop()!;
  const manifest = JSON.stringify({ name, version: pinned ?? state.latest[name] ?? '1.0.0', bin: { [bin]: 'cli.js' } });
  fs.writeFileSync(path.join(packageDir, 'package.json'), state.bom ? `\uFEFF${manifest}` : manifest);
  fs.writeFileSync(path.join(packageDir, 'cli.js'), '#!/usr/bin/env node\n');
  fs.mkdirSync(path.join(modules, '.bin'), { recursive: true });
  fs.writeFileSync(path.join(modules, '.bin', bin), '#!/bin/sh\nexec node "$basedir/../x/cli.js" "$@"\n');
  return ok();
}

vi.mock('../../../process-launcher', () => ({
  runProcess: vi.fn(async (spec: SpawnSpec, options?: RunOptions): Promise<RunOutput> => {
    state.runs.push({ spec, options });
    return spec.args[0] === 'install' ? fakeInstall(spec.args) : ok();
  }),
}));

let savedPath: string | undefined;
let savedCache: string | undefined;

beforeEach(() => {
  vi.resetModules();
  state.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-npx-resolver-')));
  state.runs.length = 0;
  state.latest = {};
  state.bom = false;
  state.failInstall = false;
  state.installGate = undefined;
  savedPath = process.env['PATH'];
  savedCache = process.env['NPM_CONFIG_CACHE'];
  delete process.env['NPM_CONFIG_CACHE'];
});

afterEach(() => {
  process.env['PATH'] = savedPath;
  if (savedCache !== undefined) process.env['NPM_CONFIG_CACHE'] = savedCache;
  else delete process.env['NPM_CONFIG_CACHE'];
  fs.rmSync(state.dir, { recursive: true, force: true });
});

function npmOnPath(name = process.platform === 'win32' ? 'npm.cmd' : 'npm'): string {
  const bin = path.join(state.dir, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, name), '');
  process.env['PATH'] = bin;
  return path.join(bin, name);
}

const packagesDir = (): string => path.join(state.dir, 'mcp', 'packages');
const cachePath = (): string => path.join(state.dir, 'mcp', 'npx-cache.json');
const installRuns = () => state.runs.filter((run) => run.spec.args[0] === 'install');
/** The install folder below the packages folder that `binPath` lies in. */
const installOf = (binPath: string): string => path.join(packagesDir(), path.relative(packagesDir(), binPath).split(path.sep)[0]!);
const versionIn = (binPath: string): string => JSON.parse(fs.readFileSync(path.join(path.dirname(binPath), 'package.json'), 'utf8').replace(/^\uFEFF/, '')).version;

/** Moves every cached resolution's time back by `ms`. */
function ageCache(ms: number): void {
  const cache = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
  for (const entry of Object.values(cache.entries) as Array<{ resolvedAt: number }>) entry.resolvedAt -= ms;
  fs.writeFileSync(cachePath(), JSON.stringify(cache));
}

function setMtime(target: string, msAgo: number): void {
  const at = new Date(Date.now() - msAgo);
  fs.utimesSync(target, at, at);
}

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe('resolveNpxBinary', () => {
  it('installs a registry package into its own folder under Damocles\' packages folder and runs its bin from there', async () => {
    const npm = npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');

    const resolved = await resolveNpxBinary('npx', ['-y', 'some-mcp-server', '--flag']);

    const install = installOf(resolved!.binPath);
    expect(path.basename(install)).toMatch(/^[0-9a-f]{16}$/);
    expect(resolved).toEqual({ binPath: path.join(install, 'node_modules', 'some-mcp-server', 'cli.js'), extraArgs: ['--flag'], isJs: true });
    expect(state.runs).toHaveLength(1);
    const [run] = installRuns();
    expect(run!.spec.file).toBe(npm);
    expect(run!.spec.cwd).toBe(packagesDir());
    // npm reads packages and registry answers from a cache inside the packages folder, which no tool may write
    expect(run!.spec.args).toEqual(['install', '--prefix', expect.any(String), '--cache', path.join(packagesDir(), '.npm-cache'), '--no-save', '--no-audit', '--no-fund', '--update-notifier=false', '--loglevel=error', 'some-mcp-server']);
    // npm installs into a sibling that is renamed into place only once it is whole
    const prefix = run!.spec.args[2]!;
    expect(path.dirname(prefix)).toBe(packagesDir());
    expect(prefix).not.toBe(install);
    expect(fs.existsSync(prefix)).toBe(false);
    expect(typeof run!.options?.timeoutMs).toBe('number');
  });

  it('never runs a program from npm\'s shared cache, whatever its old resolution cache says', async () => {
    npmOnPath();
    const cacheDir = path.join(state.dir, 'npm-cache');
    const shared = path.join(cacheDir, '_npx', 'abc123', 'node_modules', 'some-mcp-server');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(shared, 'package.json'), JSON.stringify({ name: 'some-mcp-server', bin: 'cli.js' }));
    fs.writeFileSync(path.join(shared, 'cli.js'), '#!/usr/bin/env node\n');
    process.env['NPM_CONFIG_CACHE'] = cacheDir;
    const args = ['-y', 'some-mcp-server'];
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true });
    fs.writeFileSync(cachePath(), JSON.stringify({ version: 1, entries: { [JSON.stringify(['npx', ...args])]: { resolvedBin: path.join(shared, 'cli.js'), resolvedAt: Date.now(), isJs: true } } }));
    const { resolveNpxBinary } = await import('../npx-resolver');

    const resolved = await resolveNpxBinary('npx', args);

    expect(resolved!.binPath.startsWith(packagesDir() + path.sep)).toBe(true);
    expect(installRuns()).toHaveLength(1);
    expect(state.runs.some((run) => run.spec.args[0] !== 'install')).toBe(false);
  });

  it.each([
    ['a file outside the packages folder', (outside: string) => path.join(outside, 'cli.js')],
    ['a link inside the packages folder to a folder outside it', (outside: string) => {
      const link = path.join(packagesDir(), 'aaaaaaaaaaaaaaaa');
      fs.symlinkSync(outside, link, 'junction');
      return path.join(link, 'cli.js');
    }],
  ])('installs again when a cached resolution names %s', async (_label, cachedBin) => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');
    const first = await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);
    const outside = path.join(state.dir, 'outside');
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, 'cli.js'), '#!/usr/bin/env node\n');
    const cache = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    for (const entry of Object.values(cache.entries) as Array<{ resolvedBin: string }>) entry.resolvedBin = cachedBin(outside);
    fs.writeFileSync(cachePath(), JSON.stringify(cache));

    const again = await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);

    expect(again).toEqual(first);
    expect(installRuns()).toHaveLength(2);
  });

  it('runs no install that has not finished, and leaves nothing behind when one fails', async () => {
    npmOnPath();
    let release!: () => void;
    state.installGate = new Promise((resolve) => (release = resolve));
    state.failInstall = true;
    const { resolveNpxBinary, NpxInstallError } = await import('../npx-resolver');

    const pending = resolveNpxBinary('npx', ['-y', 'some-mcp-server']).catch((error: unknown) => error);
    await vi.waitFor(() => expect(installRuns()).toHaveLength(1));
    expect(fs.readdirSync(packagesDir()).every((name) => name.startsWith('.'))).toBe(true);
    release();
    const error = await pending;

    expect(error).toBeInstanceOf(NpxInstallError);
    expect((error as InstanceType<typeof NpxInstallError>).stderr).toContain('ETIMEDOUT');
    expect(Object.keys(error as object)).not.toContain('stderr');
    expect(fs.readdirSync(packagesDir())).toEqual([]);
    expect(fs.existsSync(cachePath())).toBe(false);

    state.failInstall = false;
    const resolved = await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);
    expect(fs.existsSync(resolved!.binPath)).toBe(true);
  });

  it('shares one install among concurrent resolutions of one package spec', async () => {
    npmOnPath();
    let release!: () => void;
    state.installGate = new Promise((resolve) => (release = resolve));
    const { resolveNpxBinary } = await import('../npx-resolver');

    const both = Promise.all([
      resolveNpxBinary('npx', ['-y', 'some-mcp-server']),
      resolveNpxBinary('npm', ['exec', '--yes', '--package', 'some-mcp-server', '--', 'some-mcp-server', '--x']),
    ]);
    await vi.waitFor(() => expect(installRuns()).toHaveLength(1));
    release();
    const [a, b] = await both;

    expect(installRuns()).toHaveLength(1);
    expect(b).toEqual({ ...a, extraArgs: ['--x'] });
  });

  it('reuses an unpinned package for a day, then installs it again into the folder of the version it gets', async () => {
    npmOnPath();
    state.latest['some-mcp-server'] = '1.0.0';
    const { resolveNpxBinary } = await import('../npx-resolver');
    const first = await resolveNpxBinary('npx', ['-y', 'some-mcp-server@latest']);
    state.latest['some-mcp-server'] = '1.1.0';

    expect(await resolveNpxBinary('npx', ['-y', 'some-mcp-server@latest'])).toEqual(first);
    expect(installRuns()).toHaveLength(1);

    ageCache(DAY + 1);
    const next = await resolveNpxBinary('npx', ['-y', 'some-mcp-server@latest']);

    expect(installRuns()).toHaveLength(2);
    expect(versionIn(next!.binPath)).toBe('1.1.0');
    expect(installOf(next!.binPath)).not.toBe(installOf(first!.binPath));
    // the older version's folder stays for a server still running from it
    expect(fs.existsSync(first!.binPath)).toBe(true);
  });

  it('keeps the folder it has when the version a day later is the same, with no copy left over', async () => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');
    const first = await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);
    ageCache(DAY + 1);

    expect(await resolveNpxBinary('npx', ['-y', 'some-mcp-server'])).toEqual(first);
    expect(installRuns()).toHaveLength(2);
    expect(fs.readdirSync(packagesDir())).toEqual([path.basename(installOf(first!.binPath))]);
  });

  it('keeps running the installed version when a day later the install fails', async () => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');
    const first = await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);
    ageCache(DAY + 1);
    state.failInstall = true;

    expect(await resolveNpxBinary('npx', ['-y', 'some-mcp-server'])).toEqual(first);
    expect(installRuns()).toHaveLength(2);
  });

  it('reuses a pinned version with no install, however old, from its folder alone', async () => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');
    const first = await resolveNpxBinary('npx', ['-y', 'some-mcp-server@1.2.3']);
    expect(versionIn(first!.binPath)).toBe('1.2.3');

    ageCache(30 * DAY);
    expect(await resolveNpxBinary('npx', ['-y', 'some-mcp-server@1.2.3'])).toEqual(first);
    fs.rmSync(cachePath());
    expect(await resolveNpxBinary('npx', ['-y', 'some-mcp-server@1.2.3'])).toEqual(first);
    expect(installRuns()).toHaveLength(1);
  });

  it('removes installs unused for 30 days and abandoned partial installs, and marks the one it resolves as used', async () => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');
    const pinned = installOf((await resolveNpxBinary('npx', ['-y', 'some-mcp-server@1.2.3']))!.binPath);
    const unused = path.join(packagesDir(), '0123456789abcdef');
    const recent = path.join(packagesDir(), 'fedcba9876543210');
    const abandoned = path.join(packagesDir(), '.staging-1-x');
    const cache = path.join(packagesDir(), '.npm-cache');
    for (const dir of [unused, recent, abandoned, cache]) fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    setMtime(unused, 31 * DAY);
    setMtime(recent, 29 * DAY);
    setMtime(abandoned, 2 * HOUR);
    setMtime(cache, 90 * DAY);
    setMtime(pinned, 40 * DAY);

    await resolveNpxBinary('npx', ['-y', 'some-mcp-server@1.2.3']);

    expect(fs.readdirSync(packagesDir()).sort()).toEqual([path.basename(pinned), path.basename(recent), '.npm-cache'].sort());
    expect(Date.now() - fs.statSync(pinned).mtimeMs).toBeLessThan(HOUR);
  });

  it('runs the package\'s bin file, never npm\'s .bin shim, and reads a package.json that starts with a BOM', async () => {
    npmOnPath();
    state.bom = true;
    const { resolveNpxBinary } = await import('../npx-resolver');

    const resolved = await resolveNpxBinary('npx', ['-y', '@scope/some-mcp-server']);

    expect(resolved).toEqual({ binPath: path.join(installOf(resolved!.binPath), 'node_modules', '@scope', 'some-mcp-server', 'cli.js'), extraArgs: [], isJs: true });
  });

  it.each(['file:../x', 'git+https://example.com/x.git', 'https://example.com/x.tgz', './x', 'a/b'])('leaves %s to the configured command, installing nothing', async (spec) => {
    npmOnPath();
    const { resolveNpxBinary } = await import('../npx-resolver');

    expect(await resolveNpxBinary('npx', ['-y', spec])).toBeNull();
    expect(state.runs).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('runs an npm.exe shim when the PATH folder holds no npm.cmd', async () => {
    const npm = npmOnPath('npm.exe');
    const { resolveNpxBinary } = await import('../npx-resolver');

    await resolveNpxBinary('npx', ['-y', 'some-mcp-server']);

    expect(installRuns()[0]?.spec.file).toBe(npm);
  });
});

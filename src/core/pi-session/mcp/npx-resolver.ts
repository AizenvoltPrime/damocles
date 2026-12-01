/*
 * Lifted from pi-mcp-adapter (MIT). Copyright (c) 2026 Nico Bailon.
 * See THIRD-PARTY-NOTICES.md. Resolves npx/npm-exec invocations to the real binary so a
 * stdio MCP server is not launched under an npm parent process (avoids orphans on kill).
 * Damocles installs the package into its own packages folder and never runs from npm's shared cache
 * (docs/invariants.md "MCP client and config sources").
 */
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, dirname, extname, resolve, relative, isAbsolute, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripBom } from '../../config/bom';
import { runProcess, type SpawnSpec } from '../../process-launcher';
import { findNpm } from '../../npm-config-files';
import { MCP_NPX_CACHE_PATH, MCP_PACKAGES_DIR } from './paths';

/** The npm CLI from an absolute PATH folder. */
async function npmStart(args: string[]): Promise<SpawnSpec | undefined> {
  const npm = await findNpm();
  return npm === undefined ? undefined : { file: npm, args, crossSpawn: true, windowsHide: true };
}

/**
 * A plain npm registry package spec: optional `@scope/`, a package name, and an optional `@version`
 * (tag or range). Rejects anything carrying a protocol or path (`file:`, `git+…`, `http(s):`, `/`, `\`,
 * `..`, `~`). This gates ONLY the parent-skip optimization: an unsafe spec makes `resolveNpxBinary`
 * return null and the caller (server-manager) launches the user's configured `npx`/`npm` command
 * verbatim — so it does not block execution (running the configured command is by design, bounded by
 * workspace trust-gating). It keeps the install into Damocles' packages folder to registry specs only.
 */
const NPM_PACKAGE_SPEC = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9._^~>=<|* -]+)?$/;

function isSafePackageSpec(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed || trimmed.length > 214) return false;
  if (trimmed.includes('://') || trimmed.includes('\\') || trimmed.includes('..')) return false;
  return NPM_PACKAGE_SPEC.test(trimmed);
}

/** Whether `child` resolves to a path strictly inside `parent` (defends the resolved bin against escape). */
function isPathInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

const CACHE_VERSION = 2;
const HOUR_MS = 60 * 60 * 1000;
// how long an unpinned spec's install is reused before npm installs the spec again
const CACHE_TTL_MS = 24 * HOUR_MS;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const UNUSED_INSTALL_MS = 30 * 24 * HOUR_MS;
// longer than INSTALL_TIMEOUT_MS, so another process's install in progress is never removed
const ABANDONED_STAGING_MS = HOUR_MS;
const STAGING_PREFIX = '.staging-';
const TRASH_PREFIX = '.trash-';
const NPM_CACHE_NAME = '.npm-cache';
const RENAME_ATTEMPTS = 10;
const RENAME_RETRY_MS = 100;
// codes Windows gives a rename while a scanner still holds a file npm just wrote
const RETRIED_RENAME_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
// an exact version, whose install never changes, so it is reused with no registry check
const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const VERSION_TEXT = /^[0-9A-Za-z.+-]+$/;

/** npm could not install a package; `stderr` is not enumerable, so `%O` never logs it. */
export class NpxInstallError extends Error {
  declare readonly stderr: string;

  constructor(message: string, stderr: string) {
    super(message);
    this.name = 'NpxInstallError';
    Object.defineProperty(this, 'stderr', { value: stderr, enumerable: false });
  }
}

interface NpxCacheEntry {
  resolvedBin: string;
  resolvedAt: number;
  packageVersion?: string;
  isJs: boolean;
}

interface NpxCache {
  version: number;
  entries: Record<string, NpxCacheEntry>;
}

export interface NpxResolution {
  binPath: string;
  extraArgs: string[];
  isJs: boolean;
}

interface ParsedInvocation {
  packageSpec: string;
  binName?: string;
  extraArgs: string[];
}

interface PackageRequest {
  /** As npm installs it. */
  spec: string;
  name: string;
  /** The exact version the spec names, if it names one. */
  pinned?: string;
}

/**
 * The program an npx/npm-exec invocation runs, installed into its own folder under `MCP_PACKAGES_DIR`.
 * Null leaves the invocation to the configured command; an install that fails with no earlier install
 * to fall back to throws `NpxInstallError`.
 */
export async function resolveNpxBinary(command: string, args: string[]): Promise<NpxResolution | null> {
  const parsed =
    command === 'npx' ? parseNpxArgs(args) : command === 'npm' ? parseNpmExecArgs(args) : null;
  if (!parsed) return null;
  if (!isSafePackageSpec(parsed.packageSpec)) return null;
  const request = packageRequest(parsed.packageSpec);
  if (!request) return null;

  const root = await packagesRoot();
  const cacheKey = JSON.stringify([command, ...args]);
  const cached = (await loadCache())?.entries?.[cacheKey];
  const held = cached ? await installHolding(cached.resolvedBin, root) : undefined;

  let entry: NpxCacheEntry;
  let install: string;
  if (cached && held && (request.pinned !== undefined || Date.now() - cached.resolvedAt < CACHE_TTL_MS)) {
    entry = { ...cached, resolvedBin: held.bin };
    install = held.install;
  } else {
    install = await sharedInstall(request, root, held?.install);
    const resolved = await resolveBin(install, request.name, parsed.binName);
    if (!resolved) return null;
    await saveCacheEntry(cacheKey, resolved);
    entry = resolved;
  }
  await markUsed(install);
  await removeUnused(root, install);
  return { binPath: entry.resolvedBin, extraArgs: parsed.extraArgs, isJs: entry.isJs };
}

function packageRequest(packageSpec: string): PackageRequest | null {
  const spec = packageSpec.trim();
  const name = extractPackageName(spec);
  if (!name) return null;
  const version = spec.slice(name.length + 1).trim();
  return EXACT_VERSION.test(version) ? { spec, name, pinned: version } : { spec, name };
}

/** The packages folder, created, as its real path. */
async function packagesRoot(): Promise<string> {
  await mkdir(MCP_PACKAGES_DIR, { recursive: true });
  return realpath(MCP_PACKAGES_DIR);
}

/** The real path of `bin` and the install folder it lies in, when it lies in one under `root`. */
async function installHolding(bin: string, root: string): Promise<{ bin: string; install: string } | undefined> {
  const real = await safeRealpath(bin);
  if (!real || !isPathInside(real, root)) return undefined;
  const folder = relative(root, real).split(sep)[0] ?? '';
  return folder.startsWith('.') ? undefined : { bin: real, install: join(root, folder) };
}

/** The folder of one install of a package version. */
function installKey(name: string, version: string): string {
  return createHash('sha256').update(`${name}@${version}`).digest('hex').slice(0, 16);
}

function holdsPackage(install: string, name: string): Promise<boolean> {
  return stat(join(install, 'node_modules', ...name.split('/'), 'package.json')).then((found) => found.isFile(), () => false);
}

const installing = new Map<string, Promise<string>>();

/** One install per package spec at a time, whichever invocations ask for it. */
function sharedInstall(request: PackageRequest, root: string, previous: string | undefined): Promise<string> {
  let pending = installing.get(request.spec);
  if (pending === undefined) {
    pending = installPackage(request, root, previous).finally(() => installing.delete(request.spec));
    installing.set(request.spec, pending);
  }
  return pending;
}

/**
 * The install folder for `request`: a pinned version's existing one, else a fresh npm install moved into
 * the folder of the version it installed. `previous` is the spec's install from before, kept when npm fails.
 */
async function installPackage(request: PackageRequest, root: string, previous: string | undefined): Promise<string> {
  if (request.pinned !== undefined) {
    const known = join(root, installKey(request.name, request.pinned));
    if (await holdsPackage(known, request.name)) return known;
  }
  const staging = join(root, `${STAGING_PREFIX}${process.pid}-${randomUUID()}`);
  try {
    await npmInstall(request.spec, staging, root);
    const version = await installedVersion(staging, request.name);
    if (version === undefined) throw new NpxInstallError(`Damocles could not install ${request.spec}: npm installed no ${request.name}.`, '');
    const target = join(root, installKey(request.name, version));
    await moveInto(staging, target, request.name);
    return target;
  } catch (error) {
    // as npx runs what npm's cache holds when the registry cannot be reached
    if (previous !== undefined && error instanceof NpxInstallError) return previous;
    throw error;
  } finally {
    await removeQuietly(staging);
  }
}

async function npmInstall(spec: string, prefix: string, root: string): Promise<void> {
  // npm's own cache is any process's to write, so the packages and registry answers an install reads stay in the packages folder
  const start = await npmStart(['install', '--prefix', prefix, '--cache', join(root, NPM_CACHE_NAME), '--no-save', '--no-audit', '--no-fund', '--update-notifier=false', '--loglevel=error', spec]);
  if (!start) throw new NpxInstallError(`Damocles could not install ${spec}: npm was not found on PATH.`, '');
  let output;
  try {
    // A timeout kills the tree: npm runs the packages' install scripts underneath it.
    output = await runProcess({ ...start, cwd: root, stdio: ['ignore', 'ignore', 'pipe'] }, { timeoutMs: INSTALL_TIMEOUT_MS });
  } catch (error) {
    throw new NpxInstallError(`Damocles could not install ${spec}: npm did not start (${error instanceof Error ? error.message : String(error)}).`, '');
  }
  const stderr = output.stderr.toString('utf8');
  if (output.exit === null) throw new NpxInstallError(`Damocles could not install ${spec}: npm did not finish within ${INSTALL_TIMEOUT_MS / 60_000} minutes.`, stderr);
  if (output.exit.code !== 0) throw new NpxInstallError(`Damocles could not install ${spec}: npm exited with code ${output.exit.code ?? output.exit.signal}.`, stderr);
}

async function installedVersion(install: string, name: string): Promise<string | undefined> {
  try {
    const pkg = JSON.parse(stripBom(await readFile(join(install, 'node_modules', ...name.split('/'), 'package.json'), 'utf-8'))) as { version?: unknown };
    return typeof pkg.version === 'string' && VERSION_TEXT.test(pkg.version) ? pkg.version : undefined;
  } catch {
    return undefined;
  }
}

/** Renames a finished install into its folder, or keeps the one a concurrent install of that version put there first. */
async function moveInto(staging: string, target: string, name: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    if (await holdsPackage(target, name)) return;
    try {
      await rename(staging, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (attempt >= RENAME_ATTEMPTS || !RETRIED_RENAME_CODES.has(code)) throw error;
      await delay(RENAME_RETRY_MS);
    }
  }
}

/** Dates the install as used now, which `removeUnused` reads. */
async function markUsed(install: string): Promise<void> {
  const now = new Date();
  // an install left unmarked is only removed sooner
  await utimes(install, now, now).catch(() => undefined);
}

/** Removes the installs no resolution used for `UNUSED_INSTALL_MS`, and what installs that never finished left. */
async function removeUnused(root: string, keep: string): Promise<void> {
  const names = await readdir(root).catch(() => [] as string[]);
  const now = Date.now();
  for (const name of names) {
    const folder = join(root, name);
    if (folder === keep || name === NPM_CACHE_NAME) continue;
    const age = now - (await stat(folder).then((found) => found.mtimeMs, () => 0));
    if (name.startsWith(TRASH_PREFIX)) await removeQuietly(folder);
    else if (name.startsWith(STAGING_PREFIX)) {
      if (age > ABANDONED_STAGING_MS) await removeQuietly(folder);
    } else if (age > UNUSED_INSTALL_MS) {
      // moved aside first, so a removal that stops halfway never leaves part of an install under its key
      const trash = join(root, `${TRASH_PREFIX}${randomUUID()}`);
      if (await rename(folder, trash).then(() => true, () => false)) await removeQuietly(trash);
    }
  }
}

function removeQuietly(folder: string): Promise<void> {
  // a later resolution removes what is left
  return rm(folder, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

function parseNpxArgs(args: string[]): ParsedInvocation | null {
  const separatorIndex = args.indexOf('--');
  const before = separatorIndex >= 0 ? args.slice(0, separatorIndex) : args;
  const after = separatorIndex >= 0 ? args.slice(separatorIndex + 1) : [];

  const positionals: string[] = [];
  let packageSpec: string | undefined;
  let sawPackageFlag = false;
  let foundFirstPositional = false;

  for (let i = 0; i < before.length; i++) {
    const arg = before[i] as string;
    if (foundFirstPositional) {
      positionals.push(arg);
      continue;
    }
    if (arg === '-y' || arg === '--yes') continue;
    if (arg === '-p' || arg === '--package') {
      const value = before[i + 1];
      if (!value || value.startsWith('-')) return null;
      if (!packageSpec) packageSpec = value;
      sawPackageFlag = true;
      i++;
      continue;
    }
    if (arg.startsWith('--package=')) {
      const value = arg.slice('--package='.length);
      if (!value) return null;
      if (!packageSpec) packageSpec = value;
      sawPackageFlag = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return null;
    }
    positionals.push(arg);
    foundFirstPositional = true;
  }

  if (sawPackageFlag) {
    const binName = positionals[0];
    if (!packageSpec || !binName) return null;
    const extraArgs = positionals.slice(1).concat(after);
    return { packageSpec, binName, extraArgs };
  }

  const packagePositional = positionals[0];
  if (!packagePositional) return null;
  const extraArgs = positionals.slice(1).concat(after);
  return { packageSpec: packagePositional, extraArgs };
}

function parseNpmExecArgs(args: string[]): ParsedInvocation | null {
  if (args[0] !== 'exec') return null;
  const execArgs = args.slice(1);
  const separatorIndex = execArgs.indexOf('--');
  if (separatorIndex < 0) return null;

  const before = execArgs.slice(0, separatorIndex);
  const after = execArgs.slice(separatorIndex + 1);

  let packageSpec: string | undefined;
  for (let i = 0; i < before.length; i++) {
    const arg = before[i] as string;
    if (arg === '-y' || arg === '--yes') continue;
    if (arg === '--package') {
      const value = before[i + 1];
      if (!value || value.startsWith('-')) return null;
      if (!packageSpec) packageSpec = value;
      i++;
      continue;
    }
    if (arg.startsWith('--package=')) {
      const value = arg.slice('--package='.length);
      if (!value) return null;
      if (!packageSpec) packageSpec = value;
      continue;
    }
    if (arg.startsWith('-')) {
      return null;
    }
  }

  const binName = after[0];
  if (!packageSpec || !binName) return null;
  const extraArgs = after.slice(1);
  return { packageSpec, binName, extraArgs };
}

/** The program `binName` (else the package's default bin) of `packageName` in `install`. */
async function resolveBin(install: string, packageName: string, binName?: string): Promise<NpxCacheEntry | null> {
  const nodeModulesDir = join(install, 'node_modules');
  const packageDir = join(nodeModulesDir, ...packageName.split('/'));
  const packageJsonPath = join(packageDir, 'package.json');

  let pkg: { bin?: string | Record<string, string>; version?: string } | null = null;
  try {
    pkg = JSON.parse(stripBom(await readFile(packageJsonPath, 'utf-8'))) as {
      bin?: string | Record<string, string>;
      version?: string;
    };
  } catch {
    return null;
  }

  const binField = pkg?.bin;
  if (!binField) return null;

  const candidates = buildBinCandidates(packageName, binName);
  let chosenBinName: string | undefined;
  let binRel: string | undefined;

  if (typeof binField === 'string') {
    chosenBinName = defaultBinName(packageName);
    binRel = binField;
  } else {
    for (const candidate of candidates) {
      if (binField[candidate]) {
        chosenBinName = candidate;
        binRel = binField[candidate];
        break;
      }
    }
    if (!binRel) {
      const firstEntry = Object.entries(binField)[0];
      if (firstEntry) {
        chosenBinName = firstEntry[0];
        binRel = firstEntry[1];
      }
    }
  }

  if (!binRel) return null;

  // npm's `.bin` entry is a link to the program on POSIX but a shell-script shim on Windows, so only a link is followed
  const binLink = chosenBinName ? join(nodeModulesDir, '.bin', chosenBinName) : null;
  let resolvedBin = binLink && (await isSymlink(binLink)) ? await safeRealpath(binLink) : '';
  if (!resolvedBin) resolvedBin = await safeRealpath(resolve(packageDir, binRel));

  // A crafted `.bin` link or a `bin` field with `../` must not lead out of the install (L8).
  if (!resolvedBin || !isPathInside(resolvedBin, install)) return null;

  const isJs = await detectJsBinary(resolvedBin);
  const entry: NpxCacheEntry = { resolvedBin, resolvedAt: Date.now(), isJs };
  if (pkg?.version !== undefined) entry.packageVersion = pkg.version;
  return entry;
}

function buildBinCandidates(packageName: string, explicitBin?: string): string[] {
  const candidates: string[] = [];
  if (explicitBin) candidates.push(explicitBin);

  if (packageName.startsWith('@')) {
    const namePart = packageName.split('/')[1] ?? '';
    const scopePart = packageName.split('/')[0]?.replace('@', '') ?? '';
    if (namePart) candidates.push(namePart);
    if (scopePart && namePart) candidates.push(`${scopePart}-${namePart}`);
  } else {
    candidates.push(packageName);
  }

  return [...new Set(candidates.filter(Boolean))];
}

function extractPackageName(spec: string): string | null {
  const trimmed = spec.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('@')) {
    const slashIndex = trimmed.indexOf('/');
    if (slashIndex < 0) return null;
    const atIndex = trimmed.lastIndexOf('@');
    if (atIndex > slashIndex) {
      return trimmed.slice(0, atIndex);
    }
    return trimmed;
  }
  const atIndex = trimmed.indexOf('@');
  return atIndex >= 0 ? trimmed.slice(0, atIndex) : trimmed;
}

function defaultBinName(packageName: string): string {
  if (packageName.startsWith('@')) {
    const parts = packageName.split('/');
    return parts[1] ?? packageName.replace('@', '').replace('/', '-');
  }
  return packageName;
}

async function detectJsBinary(binPath: string): Promise<boolean> {
  const ext = extname(binPath).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return true;
  try {
    const file = await open(binPath, 'r');
    try {
      const buf = Buffer.alloc(256);
      await file.read(buf, 0, 256, 0);
      const firstLine = buf.toString('utf-8').split('\n')[0] ?? '';
      return firstLine.startsWith('#!') && firstLine.includes('node');
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

async function loadCache(): Promise<NpxCache | null> {
  try {
    const raw = JSON.parse(await readFile(MCP_NPX_CACHE_PATH, 'utf-8'));
    if (!raw || typeof raw !== 'object') return null;
    if (raw.version !== CACHE_VERSION) return null;
    if (!raw.entries || typeof raw.entries !== 'object') return null;
    return raw as NpxCache;
  } catch {
    return null;
  }
}

// read-merge-writes run one at a time, so two resolutions in this process never drop each other's entry
let cacheWrites: Promise<void> = Promise.resolve();

function saveCacheEntry(key: string, entry: NpxCacheEntry): Promise<void> {
  const write = cacheWrites.then(async () => {
    await mkdir(dirname(MCP_NPX_CACHE_PATH), { recursive: true });
    const merged: NpxCache = { version: CACHE_VERSION, entries: { ...(await loadCache())?.entries } };
    merged.entries[key] = entry;
    // A unique temp name per write, so a write can never clobber another process's temp file before rename.
    const tmpPath = `${MCP_NPX_CACHE_PATH}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmpPath, JSON.stringify(merged, null, 2), 'utf-8');
    await rename(tmpPath, MCP_NPX_CACHE_PATH);
  });
  cacheWrites = write.catch(() => undefined);
  return write;
}

function safeRealpath(path: string): Promise<string> {
  return realpath(path).catch(() => '');
}

function isSymlink(path: string): Promise<boolean> {
  return lstat(path).then((found) => found.isSymbolicLink(), () => false);
}

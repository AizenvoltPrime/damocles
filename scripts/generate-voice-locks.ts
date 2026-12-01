import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildLockName,
  packagesLockName,
  torchIndexUrl,
  VOICE_LOCK_DIR,
  voiceLockVariants,
  type PbsTriple,
  type TorchChannel,
  type VoiceLockVariant,
} from '../src/core/voice/runtime/runtime-locks.ts';
import { isEntryPoint } from './entry-point.ts';

/**
 * The voice runtime's hash-pinned package locks, one per platform, Python version and torch channel the installer can pick
 * (docs/voice-jarvis-mode.md "Package locks").
 *
 *   node scripts/generate-voice-locks.ts          # resolve every lock with uv and write python/damocles_voice_sidecar/locks/
 *   node scripts/generate-voice-locks.ts --check  # exit 1 if a lock is missing, extra or was resolved from other inputs
 *
 * Inputs: requirements.txt, requirements-build.txt and requirements-<channel>.txt next to them, and the variant matrix of
 * src/core/voice/runtime/runtime-locks.ts. Each lock's header records the SHA-256 of all of them, which the check and
 * generate-voice-locks.test.ts recompute; only a resolution reads the network.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const SIDECAR_DIR = join(ROOT, 'python', 'damocles_voice_sidecar');
export const LOCK_DIR = join(ROOT, VOICE_LOCK_DIR);

const PYPI = 'https://pypi.org/simple';
// The packages whose channel builds (`+cpu`, `+cu121`) exist only on the PyTorch index; every other package resolves from PyPI.
const TORCH_INDEX_PACKAGES = ['torch', 'torchaudio'] as const;
// uv's --python-platform per python-build-standalone triple; Linux resolves for glibc 2.28 and later.
const UV_PLATFORMS: Record<PbsTriple, string> = {
  'x86_64-pc-windows-msvc': 'x86_64-pc-windows-msvc',
  'x86_64-unknown-linux-gnu': 'x86_64-manylinux_2_28',
  'aarch64-apple-darwin': 'aarch64-apple-darwin',
};
const ALL_CHANNELS: readonly TorchChannel[] = ['cpu', 'cu121', 'cu118'];
// Bump when the lock's layout or the resolution's options change, so every lock reads as stale.
const FORMAT = 1;
const DIGEST_LINE = /^# inputs-sha256: ([0-9a-f]{64})\r?$/m;
const UV_INSTALL_HELP = [
  'uv is required to resolve the voice locks: it resolves for other platforms, which pip-compile cannot.',
  'Install it (https://docs.astral.sh/uv/getting-started/installation/), then rerun:',
  '  Windows:        winget install --id=astral-sh.uv -e   (or: powershell -c "irm https://astral.sh/uv/install.ps1 | iex")',
  '  macOS / Linux:  curl -LsSf https://astral.sh/uv/install.sh | sh   (or: brew install uv, pipx install uv)',
].join('\n');

const channelInput = (channel: TorchChannel): string => `requirements-${channel}.txt`;

/** The input files that exist, by name, with LF line ends (a Windows checkout holds them as CRLF). */
export function readInputs(): Record<string, string> {
  const names = ['requirements.txt', 'requirements-build.txt', ...ALL_CHANNELS.map(channelInput)];
  const inputs: Record<string, string> = {};
  for (const name of names) {
    const file = join(SIDECAR_DIR, name);
    if (existsSync(file)) inputs[name] = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  }
  if (inputs['requirements.txt'] === undefined || inputs['requirements-build.txt'] === undefined) {
    throw new Error(`requirements.txt and requirements-build.txt must exist in ${SIDECAR_DIR}`);
  }
  return inputs;
}

/** What every lock is resolved from; a change to any of it leaves every lock stale. */
export function inputsDigest(inputs: Record<string, string> = readInputs()): string {
  const description = {
    format: FORMAT,
    inputs: Object.fromEntries(Object.keys(inputs).sort().map((name) => [name, inputs[name]])),
    variants: voiceLockVariants(),
    uvPlatforms: UV_PLATFORMS,
    torchIndexPackages: TORCH_INDEX_PACKAGES,
    torchIndexes: ALL_CHANNELS.map(torchIndexUrl),
    pypi: PYPI,
  };
  return createHash('sha256').update(JSON.stringify(description)).digest('hex');
}

export type ExpectedLock = { kind: 'packages' | 'build'; variant: VoiceLockVariant; name: string; describe: string };

/** Every lock the installer can ask for: a packages lock and its build tools lock per variant, packages first. */
export function expectedLocks(): ExpectedLock[] {
  return voiceLockVariants().flatMap((variant): ExpectedLock[] => {
    const describe = `${variant.pbsTriple}, Python ${variant.pythonVersion}, torch ${variant.channel}`;
    return [
      { kind: 'packages', variant, name: packagesLockName(variant), describe },
      { kind: 'build', variant, name: buildLockName(variant), describe: `${describe}, build tools` },
    ];
  });
}

export function readLockDigest(text: string): string | undefined {
  return DIGEST_LINE.exec(text)?.[1];
}

/** The requirement lines of a requirements file: no comments, no blank lines, and no pip options, which a lock cannot carry. */
export function requirementLines(text: string): string[] {
  const lines = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter((line) => line.length > 0);
  const option = lines.find((line) => line.startsWith('-'));
  if (option !== undefined) throw new Error(`A voice requirements file holds a pip option, which the locks cannot carry: ${option}`);
  return lines;
}

/** Each expected lock that is missing or was resolved from other inputs, and each other file in the locks folder. */
export function lockProblems(digest: string = inputsDigest()): string[] {
  const problems: string[] = [];
  const expected = expectedLocks();
  for (const lock of expected) {
    const file = join(LOCK_DIR, lock.name);
    if (!existsSync(file)) {
      problems.push(`${lock.name} is missing`);
      continue;
    }
    if (readLockDigest(readFileSync(file, 'utf8')) !== digest) problems.push(`${lock.name} was resolved from other inputs`);
  }
  const names = new Set(expected.map((lock) => lock.name));
  if (existsSync(LOCK_DIR)) for (const name of readdirSync(LOCK_DIR)) if (!names.has(name)) problems.push(`${name} is no lock the installer uses`);
  return problems;
}

const tomlString = (text: string): string => JSON.stringify(text);

function pyprojectText(requirements: readonly string[], pythonVersion: string, channel: TorchChannel): string {
  const minor = pythonVersion.split('.').slice(0, 2).join('.');
  const lines = [
    '[project]',
    'name = "damocles-voice-runtime"',
    'version = "0"',
    `requires-python = ${tomlString(`==${minor}.*`)}`,
    'dependencies = [',
    ...requirements.map((requirement) => `  ${tomlString(requirement)},`),
    ']',
    '',
    '[[tool.uv.index]]',
    'name = "pytorch"',
    `url = ${tomlString(torchIndexUrl(channel))}`,
    'explicit = true',
    '',
    '[tool.uv.sources]',
    ...TORCH_INDEX_PACKAGES.map((name) => `${name} = { index = "pytorch" }`),
  ];
  return `${lines.join('\n')}\n`;
}

function runUv(args: readonly string[], cwd: string): string {
  try {
    return execFileSync('uv', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 64 * 1024 * 1024 });
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ENOENT') {
      console.error(UV_INSTALL_HELP);
      process.exit(1);
    }
    throw err;
  }
}

type Resolution = {
  requirements: readonly string[];
  variant: VoiceLockVariant;
  /** `name==version` pins the resolution must keep. */
  constraints?: readonly string[];
};

function resolve({ requirements, variant, constraints }: Resolution): string {
  const dir = mkdtempSync(join(tmpdir(), 'damocles-voice-lock-'));
  try {
    writeFileSync(join(dir, 'pyproject.toml'), pyprojectText(requirements, variant.pythonVersion, variant.channel));
    const args = [
      'pip', 'compile', 'pyproject.toml',
      '--no-config', '--default-index', PYPI,
      '--generate-hashes', '--no-header', '--quiet',
      '--python-version', variant.pythonVersion,
      '--python-platform', UV_PLATFORMS[variant.pbsTriple],
      '--output-file', 'lock.txt',
    ];
    if (constraints !== undefined) {
      writeFileSync(join(dir, 'constraints.txt'), `${constraints.join('\n')}\n`);
      args.push('--constraint', 'constraints.txt');
    }
    runUv(args, dir);
    return readFileSync(join(dir, 'lock.txt'), 'utf8')
      .replace(/\r\n/g, '\n')
      .replaceAll('damocles-voice-runtime (pyproject.toml)', 'the voice requirements')
      .replaceAll('-c constraints.txt', `-c ${packagesLockName(variant)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** `name==version` of every package a lock pins. */
export function lockPins(lock: string): string[] {
  return [...lock.matchAll(/^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+)/gm)].map((match) => `${match[1]}==${match[2]}`);
}

function header(lock: ExpectedLock, digest: string, uvVersion: string): string {
  return [
    '# Generated by scripts/generate-voice-locks.ts (npm run generate:voice-locks); do not edit.',
    `# ${lock.describe}; resolved by ${uvVersion}.`,
    `# inputs-sha256: ${digest}`,
    '',
  ].join('\n');
}

function generate(): void {
  const inputs = readInputs();
  const digest = inputsDigest(inputs);
  const uvVersion = runUv(['--version'], ROOT).trim();
  const buildRequirements = requirementLines(inputs['requirements-build.txt']!);
  const runtimeRequirements = requirementLines(inputs['requirements.txt']!);
  const expected = expectedLocks();
  mkdirSync(LOCK_DIR, { recursive: true });
  const packagePins = new Map<string, string[]>();
  for (const lock of expected) {
    const { variant } = lock;
    let text: string;
    if (lock.kind === 'packages') {
      // The build tools go into the same venv, so they resolve together with every other package.
      const extra = inputs[channelInput(variant.channel)];
      text = resolve({ requirements: [...runtimeRequirements, ...(extra !== undefined ? requirementLines(extra) : []), ...buildRequirements], variant });
      packagePins.set(lock.name, lockPins(text));
    } else {
      const pins = packagePins.get(packagesLockName(variant));
      if (pins === undefined) throw new Error(`${lock.name} resolves after ${packagesLockName(variant)}`);
      text = resolve({ requirements: buildRequirements, variant, constraints: pins });
    }
    writeFileSync(join(LOCK_DIR, lock.name), header(lock, digest, uvVersion) + text);
    console.log(`Wrote ${relative(ROOT, join(LOCK_DIR, lock.name))} (${lock.describe})`);
  }
  const names = new Set(expected.map((lock) => lock.name));
  for (const name of readdirSync(LOCK_DIR)) {
    if (names.has(name)) continue;
    rmSync(join(LOCK_DIR, name));
    console.log(`Removed ${relative(ROOT, join(LOCK_DIR, name))}`);
  }
}

function main(): void {
  if (process.argv.includes('--check')) {
    const problems = lockProblems();
    if (problems.length > 0) {
      console.error(`${problems.join('\n')}\nRun: npm run generate:voice-locks`);
      process.exit(1);
    }
    console.log(`${relative(ROOT, LOCK_DIR)} is up to date.`);
    return;
  }
  generate();
}

if (isEntryPoint(import.meta.url)) main();

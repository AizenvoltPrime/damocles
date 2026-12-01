import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Worker } from "node:worker_threads";
import { processLauncher } from "../../process-launcher";
import { VOICE_EXTRACT_WORKER_MARKER, type ExtractEvent, type ExtractWorkerData } from "./extract-protocol";
import type { GpuDetection } from "./gpu-detect";
import { requireVoiceRuntimePlatform, type PbsTriple } from "./supported-platforms";
import type { VoiceLocks } from "./runtime-locks";
import tarballChecksums from "./tarball-checksums.json" with { type: "json" };
import { errorTextOf, l, verbatim, withDetail } from "../../l10n";
import { LocalizedError, type LocalizedText } from "../../../shared/localized-text";
import { CancelledError, DownloadHttpError, downloadToPartial } from "../download";

export { CancelledError, ChecksumMismatchError, DownloadHttpError, EmptyDownloadError } from "../download";

/** Auth env vars that must never leak into a Damocles-spawned subprocess (they belong to the Claude CLI). */
const STRIPPED_ENV_KEYS: readonly string[] = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

/**
 * A sanitized copy of `process.env` for a Damocles subprocess: strips shell-level CLI auth vars and
 * force-enables the PowerShell tool on Windows. Never mutates `process.env` (it is shared across
 * extensions in the host).
 */
function cleanSubprocessEnv(): Record<string, string> {
  const stripped = new Set<string>(STRIPPED_ENV_KEYS);
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (stripped.has(key) || value === undefined) continue;
    result[key] = value;
  }
  if (process.platform === "win32" && !("CLAUDE_CODE_USE_POWERSHELL_TOOL" in result)) {
    result["CLAUDE_CODE_USE_POWERSHELL_TOOL"] = "1";
  }
  return result;
}

export const PBS_RELEASE_20241016: string = "20241016";
export const PBS_PYTHON_VERSION: string = "3.11.10";

const PBS_BASE_URL: string = "https://github.com/indygreg/python-build-standalone/releases/download";

export type RuntimeInstallStage =
  | "downloading-python"
  | "extracting-python"
  | "creating-venv"
  | "installing-pip";

export type RuntimeInstallProgress = {
  stage: RuntimeInstallStage;
  pct: number;
  message: LocalizedText;
  bytesReceived?: number;
  bytesTotal?: number;
};

export type RuntimeInstallProgressCallback = (p: RuntimeInstallProgress) => void;

type PbsRelease = {
  release: string;
  python_version: string;
  checksums: Record<string, string>;
};

type ChecksumsFile = {
  releases: PbsRelease[];
};

const CHECKSUMS: ChecksumsFile = tarballChecksums as ChecksumsFile;

export function pickPbsTriple(platform: NodeJS.Platform, arch: string): PbsTriple {
  return requireVoiceRuntimePlatform(platform, arch).pbsTriple;
}

export type PbsCandidate = {
  release: string;
  pythonVersion: string;
  url: string;
  expectedSha256: string;
};

/**
 * Return all known-good PBS download candidates in preference order.
 *
 * indygreg has yanked PBS releases historically; with a single release
 * hardcoded, a yank breaks every new install until we ship a patch. The
 * installer should try the primary release first and fall through to
 * fallbacks on 404. Maintainers add fallbacks by appending to
 * ``tarball-checksums.json``'s ``releases`` array.
 */
export function getPbsCandidates(platform: NodeJS.Platform, arch: string): PbsCandidate[] {
  const triple = pickPbsTriple(platform, arch);
  const candidates: PbsCandidate[] = [];
  for (const rel of CHECKSUMS.releases) {
    const sha = rel.checksums[triple];
    if (sha === undefined) continue;
    const filename = `cpython-${rel.python_version}+${rel.release}-${triple}-install_only.tar.gz`;
    candidates.push({
      release: rel.release,
      pythonVersion: rel.python_version,
      url: `${PBS_BASE_URL}/${rel.release}/${filename}`,
      expectedSha256: sha,
    });
  }
  return candidates;
}

export function getPbsTarballUrl(
  platform: NodeJS.Platform,
  arch: string,
  _gpuKind: GpuDetection["kind"],
): string {
  return getPbsCandidates(platform, arch)[0]!.url;
}

export function getPbsExpectedSha256(platform: NodeJS.Platform, arch: string): string {
  return getPbsCandidates(platform, arch)[0]!.expectedSha256;
}

export function isPlaceholderChecksum(sha: string): boolean {
  return sha.startsWith("PLACEHOLDER_");
}

export type DownloadOptions = {
  url: string;
  destFile: string;
  expectedSha256: string;
  signal?: AbortSignal;
  onProgress?: RuntimeInstallProgressCallback;
  fetchImpl?: typeof fetch;
};

export async function downloadWithResumeAndVerify(opts: DownloadOptions): Promise<void> {
  const partialFile = `${opts.destFile}.partial`;
  await fs.mkdir(dirname(opts.destFile), { recursive: true });
  const onProgress = opts.onProgress;
  await downloadToPartial({
    url: opts.url,
    partialFile,
    expectedSha256: isPlaceholderChecksum(opts.expectedSha256) ? undefined : opts.expectedSha256,
    fetchImpl: opts.fetchImpl ?? fetch,
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(onProgress !== undefined
      ? {
          onBytes: (received: number, total: number) => onProgress({
            stage: "downloading-python",
            pct: total > 0 ? Math.min(60, Math.floor((received / total) * 60)) : 30,
            message: l("Downloaded {0} MB of {1} MB", megabytes(received), megabytes(total)),
            bytesReceived: received,
            bytesTotal: total,
          }),
        }
      : {}),
  });
  await fs.rename(partialFile, opts.destFile);
}

// Megabytes to a tenth, which the renderer formats in its locale.
function megabytes(bytes: number): { number: number } {
  return { number: Math.round((bytes / 1024 / 1024) * 10) / 10 };
}

/** Starts the extraction worker for one archive. */
export type ExtractWorkerFactory = (data: ExtractWorkerData) => Worker;

export function extractWorkerAt(workerPath: string): ExtractWorkerFactory {
  return (data) => new Worker(workerPath, { workerData: data });
}

/** The archive's one top-level folder. */
const PYTHON_HOME_FOLDER: string = "python";

/**
 * Extracts `file` into `cwd` on a worker, because tar inflates each read synchronously. A rejection, an abort included,
 * ends the worker and removes the partial `python/` folder, so no attempt extracts over another's leftovers.
 */
export async function extractTarball(
  file: string,
  cwd: string,
  signal: AbortSignal | undefined,
  createWorker: ExtractWorkerFactory,
): Promise<void> {
  if (signal?.aborted === true) throw new CancelledError();
  const worker = createWorker({ marker: VOICE_EXTRACT_WORKER_MARKER, file, cwd });
  let onAbort = (): void => {};
  try {
    await new Promise<void>((resolve, reject) => {
      onAbort = () => reject(new CancelledError());
      signal?.addEventListener("abort", onAbort, { once: true });
      worker.on("message", (event: ExtractEvent) => {
        if (event.type === "done") resolve();
        else reject(new Error(event.message));
      });
      worker.on("error", reject);
      worker.on("exit", (code) => reject(new LocalizedError(l("The voice runtime could not be extracted: the helper exited with code {0}.", String(code)))));
    });
  } catch (err) {
    await worker.terminate();
    // Retries cover Windows refusing a folder whose last file handles are still closing.
    await fs.rm(join(cwd, PYTHON_HOME_FOLDER), { recursive: true, force: true, maxRetries: 3 });
    throw err;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

export type DownloadAndExtractOptions = {
  targetDir: string;
  createExtractWorker: ExtractWorkerFactory;
  signal?: AbortSignal;
  onProgress?: RuntimeInstallProgressCallback;
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  arch?: string;
  gpuKind: GpuDetection["kind"];
};

export type DownloadAndExtractResult = {
  pythonExe: string;
  pythonHomeDir: string;
};

export async function downloadAndExtractPython(
  opts: DownloadAndExtractOptions,
): Promise<DownloadAndExtractResult> {
  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const candidates = getPbsCandidates(platform, arch);

  await fs.mkdir(opts.targetDir, { recursive: true });

  // Try each PBS release in preference order. On 404 (yanked release),
  // fall through to the next candidate. ChecksumMismatchError on any
  // candidate is fatal — that means the tarball is wrong, not missing.
  let lastError: unknown = null;
  let chosen: PbsCandidate | null = null;
  for (const candidate of candidates) {
    const tarballPath = join(opts.targetDir, `python-${candidate.release}.tar.gz`);
    try {
      await downloadWithResumeAndVerify({
        url: candidate.url,
        destFile: tarballPath,
        expectedSha256: candidate.expectedSha256,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
        ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
      });
      chosen = candidate;
      break;
    } catch (err) {
      if (err instanceof DownloadHttpError && err.status === 404) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }
  if (chosen === null) {
    throw new LocalizedError(
      l("No python-build-standalone release could be downloaded. Most recent error: {0}", errorTextOf(lastError)),
    );
  }
  const tarballPath = join(opts.targetDir, `python-${chosen.release}.tar.gz`);

  if (opts.onProgress !== undefined) {
    opts.onProgress({ stage: "extracting-python", pct: 65, message: l("Extracting Python runtime...") });
  }

  try {
    await extractTarball(tarballPath, opts.targetDir, opts.signal, opts.createExtractWorker);
  } finally {
    // The download never reuses a finished archive, only its `.partial` file.
    await fs.rm(tarballPath, { force: true });
  }

  const pythonHomeDir = join(opts.targetDir, PYTHON_HOME_FOLDER);
  const pythonExe = platform === "win32"
    ? join(pythonHomeDir, "python.exe")
    : join(pythonHomeDir, "bin", "python3");
  await fs.access(pythonExe);

  return { pythonExe, pythonHomeDir };
}

export type SpawnLineCallback = (line: string) => void;

/** Each stream keeps only its tail: pip prints megabytes of progress over a torch install. */
export const CAPTURE_TAIL_LENGTH: number = 64 * 1024;
const LINE_BREAK = /\r\n|\r|\n/;

export type SpawnCaptureResult = {
  exitCode: number | null;
  /** The last `CAPTURE_TAIL_LENGTH` characters. */
  stdout: string;
  stderr: string;
};

// Python's os.devnull, which pip compares PIP_CONFIG_FILE with to load no config file.
const PYTHON_DEVNULL: string = process.platform === "win32" ? "nul" : "/dev/null";

async function spawnAndCapture(
  cmd: string,
  args: string[],
  options: {
    cwd?: string;
    signal?: AbortSignal;
    onLine?: SpawnLineCallback;
    envOverride?: Record<string, string>;
    /** Hide every pip config file and `PIP_*` variable from the run. */
    isolatePip?: boolean;
  },
): Promise<SpawnCaptureResult> {
  const env = cleanSubprocessEnv();
  if (options.isolatePip === true) {
    for (const key of Object.keys(env)) if (/^PIP_/i.test(key)) delete env[key];
    env["PIP_CONFIG_FILE"] = PYTHON_DEVNULL;
  }
  if (options.envOverride !== undefined) {
    for (const [key, value] of Object.entries(options.envOverride)) {
      env[key] = value;
    }
  }
  const child = processLauncher().launch(
    { file: cmd, args, env, stdio: ["ignore", "pipe", "pipe"], ...(options.cwd !== undefined ? { cwd: options.cwd } : {}) },
    options.signal !== undefined ? { signal: options.signal } : {},
  );
  const output = { stdout: "", stderr: "" };
  const partial = { stdout: "", stderr: "" };
  const decoders = { stdout: new StringDecoder("utf8"), stderr: new StringDecoder("utf8") };
  const append = (stream: "stdout" | "stderr", text: string): void => {
    output[stream] = (output[stream] + text).slice(-CAPTURE_TAIL_LENGTH);
    const lines = (partial[stream] + text).split(LINE_BREAK);
    partial[stream] = (lines.pop() ?? "").slice(-CAPTURE_TAIL_LENGTH);
    if (options.onLine !== undefined) for (const l of lines) if (l.length > 0) options.onLine(l);
  };
  for (const stream of ["stdout", "stderr"] as const) child.onData(stream, (chunk) => append(stream, decoders[stream].write(chunk)));
  const [{ code }] = await Promise.all([child.exited, child.closed]);
  // The launcher kills the tree on an abort; the run it cut short is a cancel, not a failure of the program.
  if (options.signal?.aborted === true) throw new CancelledError();
  for (const stream of ["stdout", "stderr"] as const) {
    append(stream, decoders[stream].end());
    if (options.onLine !== undefined && partial[stream].length > 0) options.onLine(partial[stream]);
  }
  return { exitCode: code, stdout: output.stdout, stderr: output.stderr };
}

export type CreateVenvOptions = {
  pythonExe: string;
  venvDir: string;
  signal?: AbortSignal;
  onProgress?: RuntimeInstallProgressCallback;
};

export async function createVenv(opts: CreateVenvOptions): Promise<string> {
  if (opts.onProgress !== undefined) {
    opts.onProgress({ stage: "creating-venv", pct: 75, message: l("Creating Python virtualenv...") });
  }
  await fs.mkdir(dirname(opts.venvDir), { recursive: true });
  const venvResult = await spawnAndCapture(
    opts.pythonExe,
    ["-m", "venv", opts.venvDir],
    {
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    },
  );
  if (venvResult.exitCode !== 0) {
    throw stepFailure(l("Creating the Python virtualenv failed with exit code {0}.", exitCodeOf(venvResult)), venvResult.stderr);
  }
  const venvPython = process.platform === "win32"
    ? join(opts.venvDir, "Scripts", "python.exe")
    : join(opts.venvDir, "bin", "python");
  await fs.access(venvPython);

  const ensurepip = await spawnAndCapture(
    venvPython,
    ["-m", "ensurepip", "--upgrade"],
    {
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    },
  );
  if (ensurepip.exitCode !== 0) {
    throw stepFailure(l("Installing pip into the Python virtualenv failed with exit code {0}.", exitCodeOf(ensurepip)), ensurepip.stderr);
  }
  return venvPython;
}

export type InstallPipOptions = {
  venvPython: string;
  /** The hash-pinned locks of this install's platform, Python version and torch channel (`voiceLocksIn`). */
  locks: VoiceLocks;
  signal?: AbortSignal;
  onProgress?: RuntimeInstallProgressCallback;
  /**
   * Compiler env overrides (CC/CXX) for source-built packages like texterrors.
   * Resolved by `ensureCxxToolchain()` in `index.ts` before any pip work runs,
   * so a missing toolchain fails fast instead of after the 2 GB torch download.
   */
  envOverride?: Record<string, string>;
};

// Settings that only choose where pip fetches files from; every file is hash-pinned, so they cannot change what is installed.
const PIP_SOURCE_SETTINGS = {
  "index-url": "value",
  "extra-index-url": "list",
  "find-links": "list",
  "no-index": "flag",
  "trusted-host": "list",
  cert: "value",
  "client-cert": "value",
  proxy: "value",
  timeout: "value",
  retries: "value",
} as const satisfies Record<string, "value" | "list" | "flag">;

type PipSourceSetting = keyof typeof PIP_SOURCE_SETTINGS;

// pip's order for `pip install`: a later section overrides an earlier one.
const PIP_SECTION_RANK: Record<string, number> = { global: 0, install: 1, ":env:": 2 };

const isPipSourceSetting = (name: string): name is PipSourceSetting => Object.hasOwn(PIP_SOURCE_SETTINGS, name);

/** A Python `repr` of a string, as `pip config list` prints each value; null for any other text. */
export function parsePythonStringRepr(text: string): string | null {
  const quote = text[0];
  if ((quote !== "'" && quote !== "\"") || text.length < 2 || !text.endsWith(quote)) return null;
  let out = "";
  for (let i = 1; i < text.length - 1; i++) {
    const char = text[i]!;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const escape = text[++i];
    const hexLength = escape === "x" ? 2 : escape === "u" ? 4 : escape === "U" ? 8 : 0;
    if (hexLength > 0) {
      const hex = text.slice(i + 1, i + 1 + hexLength);
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length !== hexLength) return null;
      out += String.fromCodePoint(parseInt(hex, 16));
      i += hexLength;
      continue;
    }
    const simple: Record<string, string> = { "\\": "\\", "'": "'", "\"": "\"", n: "\n", r: "\r", t: "\t" };
    if (escape === undefined || simple[escape] === undefined) return null;
    out += simple[escape];
  }
  return out;
}

/**
 * The command-line options that carry the user's pip settings that only pick where files come from (a mirror, a proxy,
 * a certificate), read from `pip config list`. Everything else pip's config can set (`requirement`, `target`, `no-binary`)
 * is dropped: those change what is installed, and an extra `requirement` brings its own hashes.
 */
export function pipSourceOptions(configList: string): string[] {
  const chosen = new Map<PipSourceSetting, { rank: number; value: string }>();
  for (const line of configList.split(LINE_BREAK)) {
    const match = /^([^.=]+)\.([^=]+)=(.*)$/.exec(line.trim());
    if (match === null) continue;
    const name = match[2]!;
    const rank = PIP_SECTION_RANK[match[1]!];
    const value = parsePythonStringRepr(match[3]!);
    if (rank === undefined || !isPipSourceSetting(name) || value === null) continue;
    if ((chosen.get(name)?.rank ?? -1) <= rank) chosen.set(name, { rank, value });
  }
  const options: string[] = [];
  for (const [name, kind] of Object.entries(PIP_SOURCE_SETTINGS) as Array<[PipSourceSetting, "value" | "list" | "flag"]>) {
    const value = chosen.get(name)?.value.trim();
    if (value === undefined || value.length === 0) continue;
    if (kind === "flag") {
      // pip's strtobool.
      if (["y", "yes", "t", "true", "on", "1"].includes(value.toLowerCase())) options.push(`--${name}`);
    } else if (kind === "list") {
      for (const item of value.split(/\s+/)) if (item.length > 0) options.push(`--${name}`, item);
    } else {
      options.push(`--${name}`, value);
    }
  }
  return options;
}

async function runPip(
  venvPython: string,
  args: string[],
  opts: {
    signal?: AbortSignal;
    onProgress?: RuntimeInstallProgressCallback;
    pct: number;
    message: LocalizedText;
    envOverride?: Record<string, string>;
  },
): Promise<SpawnCaptureResult> {
  if (opts.onProgress !== undefined) {
    opts.onProgress({ stage: "installing-pip", pct: opts.pct, message: opts.message });
  }
  return spawnAndCapture(venvPython, args, {
    ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    ...(opts.envOverride !== undefined ? { envOverride: opts.envOverride } : {}),
    isolatePip: true,
    onLine: (line) => {
      if (opts.onProgress === undefined) return;
      opts.onProgress({ stage: "installing-pip", pct: opts.pct, message: verbatim(line.slice(0, 240)) });
    },
  });
}

/** A failed Python step: `headline` names the step, over what it wrote. */
function stepFailure(headline: LocalizedText, output: string): LocalizedError {
  return new LocalizedError(withDetail(headline, output));
}

function lastLines(result: SpawnCaptureResult): string {
  return `${result.stdout}\n${result.stderr}`
    .split(LINE_BREAK)
    .filter((line) => line.trim().length > 0)
    .slice(-30)
    .join("\n");
}

// An exit code is the process's own, never a quantity, so it is passed as written.
const exitCodeOf = (result: SpawnCaptureResult): string => String(result.exitCode);

/**
 * Installs the build tools lock, then the packages lock, each in pip's hash-checking mode with no dependency resolution, so
 * pip installs exactly the locked files whatever index, mirror or folder serves them.
 */
export async function installPipRequirements(opts: InstallPipOptions): Promise<void> {
  const envOverride = opts.envOverride;
  const signal = opts.signal !== undefined ? { signal: opts.signal } : {};

  const settings = await spawnAndCapture(opts.venvPython, ["-m", "pip", "config", "list"], signal);
  if (settings.exitCode !== 0) {
    throw stepFailure(l("Reading pip's settings failed with exit code {0}.", exitCodeOf(settings)), lastLines(settings));
  }
  const hashChecked = [
    "-m", "pip", "--isolated", "install", "--require-hashes", "--no-deps",
    // pip trusts a wheel it built from an sdist, found in its cache, on the sdist hash stored beside it, which whoever writes the cache controls.
    "--no-cache-dir",
    ...pipSourceOptions(settings.stdout),
  ];
  const step = {
    ...signal,
    ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
    ...(envOverride !== undefined ? { envOverride } : {}),
  };

  const buildTools = await runPip(opts.venvPython, [...hashChecked, "-r", opts.locks.build], {
    ...step,
    pct: 78,
    message: l("Installing the build tools (pip, setuptools, wheel, pybind11)..."),
  });
  if (buildTools.exitCode !== 0) {
    throw stepFailure(l("Installing the build tools failed with exit code {0}.", exitCodeOf(buildTools)), lastLines(buildTools));
  }

  // An isolated build would fetch the sdists' build dependencies unhashed; these builds use the venv's hash-pinned tools.
  const result = await runPip(
    opts.venvPython,
    [...hashChecked, "--no-build-isolation", "--extra-index-url", opts.locks.torchIndexUrl, "-r", opts.locks.packages],
    { ...step, pct: 82, message: l("Installing Python packages...") },
  );
  if (result.exitCode !== 0) {
    throw stepFailure(l("Installing the Python packages failed with exit code {0}.", exitCodeOf(result)), lastLines(result));
  }
}

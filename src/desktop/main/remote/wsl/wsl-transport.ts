// The WSL transport: `wsl.exe -d <distro> --exec /bin/sh -c <stage 0>` through main's launcher with streaming stdio, stage 1 on
// its stdin, and stage 1's status lines until the bridge hands stdout to the protocol. There is no askpass and no host key:
// wsl.exe runs the distro's default user. The package comes from the app's cache through its wslpath (stage1-posix.sh). A
// fixed stage (Make private) starts the same way, so it runs as the user stage 1 does.
import type { Duplex } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { processLauncher, type LaunchedProcess, type Launcher } from '../../../../core/process-launcher';
import { windowsSystemTool } from '../../../../core/system-tools';
import type { CachedPlatform } from '../../../preload/overlay-channels';
import type { ArtifactCache } from '../artifact-cache';
import type { ServerManifest } from '../server-manifest-format';
import { buildPosixStage1, isWslMappableFolder, validateInstallFolder } from '../bootstrap/stage1';
import { STAGE_MARKER } from '../bootstrap/probe-parse';
import { POSIX_STAGE0_SCRIPT } from '../bootstrap/stage0';
import { runGuardedStage, type FixedStageResult } from '../fixed-stage';
import { createTail, followStderr, MAX_STDERR_TAIL_CHARS, runStage, SshConnectError, type Failure, type ProbeReport, type SshAttemptHooks, type StageProcess, type Tail } from '../ssh/ssh-transport';
import { isWslDistroName } from './distro-name';
import { decodeWslOutput, isUtf16leMessage, wslExeEnvironment } from './wsl-list';

// what the distro list says of one distro now; listFailed: wsl.exe did not answer the list
export type DistroListing = 'listed' | 'notListed' | 'listFailed';

export interface WslTransportOptions {
  readonly distro: string;
  // whether wsl.exe lists the distro now; one it does not list, or a list that failed, starts nothing
  readonly listed: () => Promise<DistroListing>;
  // absent: the default ~/.damocles/server
  readonly installFolder?: string;
  // null: the default folder; absent: nothing to clean
  readonly previousInstallFolder?: string | null;
  // aborting before the connect resolves kills wsl.exe and rejects with cancelled
  readonly signal: AbortSignal;
  // the user started or joined the attempt (stage1.ts StageParameters.userStarted), read as stage 1 is built
  readonly userStarted: () => boolean;
  // a wsl attempt reports connecting, then stage 1's steps; it never prompts
  readonly hooks: Pick<SshAttemptHooks, 'step' | 'progress' | 'notice'>;
  installFolderSettled(): Promise<void>;
  readonly manifest: ServerManifest;
  // absent for an unpublished build: the stage never downloads
  readonly releasesUrl?: string;
  readonly artifacts: ArtifactCache;
  readonly log: (line: string) => void;
}

export interface WslTransportDeps {
  readonly launcher: () => Launcher;
  readonly env: Readonly<Record<string, string | undefined>>;
}

const defaultDeps: WslTransportDeps = { launcher: processLauncher, env: process.env };

export interface WslTransportResult {
  readonly stream: Duplex;
  readonly platform: CachedPlatform;
  readonly probe: ProbeReport;
  stderrTail(): string;
  // kills wsl.exe if it still runs; the daemon, detached under WSL's init, and its runs keep running
  dispose(): void;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** wsl.exe's arguments: the distro, the home folder as the working folder, and stage 0 run by /bin/sh with no login shell. */
export function wslStageArgs(distro: string): string[] {
  if (!isWslDistroName(distro)) throw new RangeError('Not a WSL distro name');
  return ['-d', distro, '--cd', '~', '--exec', '/bin/sh', '-c', POSIX_STAGE0_SCRIPT];
}

function failureFor(code: number | null, aborted: boolean, failure: Failure): SshConnectError {
  if (aborted) return failure('cancelled');
  // a Windows exit code is a DWORD; wsl.exe's own failure, -1, arrives as 4294967295
  return failure('unknown', { reason: 'wslExited', exitCode: (code ?? -1) | 0 });
}

/** wsl.exe's stderr as text: the distro's UTF-8, streamed, and wsl.exe's own messages, UTF-16LE from an inbox wsl.exe. */
export function wslStderrDecoder(): { write(chunk: Buffer): string; end(): string } {
  const utf8 = new StringDecoder('utf8');
  return {
    write: (chunk) => (isUtf16leMessage(chunk) ? decodeWslOutput(chunk) : utf8.write(chunk).replaceAll('\0', '')),
    end: () => utf8.end(),
  };
}

// Fails unless the list names the distro now, so nothing starts in one that is gone.
async function requireListed({ distro, listed, signal }: Pick<WslTransportOptions, 'distro' | 'listed' | 'signal'>, failure: Failure): Promise<void> {
  const listing = await listed();
  if (listing === 'listFailed') throw failure('unknown', { reason: 'wslList' });
  if (listing === 'notListed') throw failure('distroNotListed', { distro });
  if (signal.aborted) throw failure('cancelled');
}

/**
 * A started wsl.exe whose own UTF-16LE messages on stdout reach the listener as UTF-8, until the first status line: past it a
 * chunk may be the bridge's protocol bytes, which hold NULs of their own.
 */
function withReadableStdout(child: LaunchedProcess): StageProcess {
  let tail = Buffer.alloc(0);
  let marked = false;
  const read = (chunk: Buffer): Buffer => {
    if (marked) return chunk;
    const seen = Buffer.concat([tail, chunk]);
    marked = seen.includes(STAGE_MARKER);
    // a marker may arrive in two chunks
    tail = seen.subarray(-STAGE_MARKER.length);
    return !marked && isUtf16leMessage(chunk) ? Buffer.from(decodeWslOutput(chunk), 'utf8') : chunk;
  };
  return { ...child, onData: (kind, listener) => child.onData(kind, kind === 'stdout' ? (chunk) => listener(read(chunk)) : listener) };
}

// wsl.exe prints its own failure on stdout, so a line there that is no status line joins the tail, without the NULs a UTF-16LE
// one past the first status line still holds
const toTail = (stderr: Tail) => (line: string): void => stderr.append(`${line.replaceAll('\0', '').replace(/\r$/, '')}\n`);

/** wsl.exe on the launcher; its stderr goes to the tail and to the log line by line. */
function launchWsl(args: readonly string[], stderr: Tail, log: (line: string) => void, failure: Failure, deps: WslTransportDeps): StageProcess {
  let child: LaunchedProcess;
  try {
    // WSL_UTF8 makes wsl.exe's own messages UTF-8; the distro's bytes pass through as they are
    child = deps.launcher().launch({ file: windowsSystemTool('wsl', deps.env), args: [...args], env: { ...wslExeEnvironment(deps.env), WSL_UTF8: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  } catch (err) {
    log(`wsl.exe did not start: ${messageOf(err)}`);
    throw failure('unknown', { reason: 'spawn' });
  }
  followStderr(child, wslStderrDecoder(), stderr.append, log);
  return withReadableStdout(child);
}

export interface WslStageOptions extends Pick<WslTransportOptions, 'distro' | 'listed' | 'signal' | 'log'> {
  // each status line as it arrives, before the stage ends
  readonly onLine?: (line: string) => void;
}

/** A fixed stage in the distro, which wsl.exe starts when it is stopped: the script's status lines and exit code. */
export async function runWslStage(options: WslStageOptions, script: string, deps: WslTransportDeps = defaultDeps): Promise<FixedStageResult> {
  const { log, onLine, signal } = options;
  const args = wslStageArgs(options.distro);
  const stderr = createTail(MAX_STDERR_TAIL_CHARS);
  const failure: Failure = (code, params = {}) => new SshConnectError(code, params, stderr.text());
  if (signal.aborted) throw failure('cancelled');
  await requireListed(options, failure);
  const child = launchWsl(args, stderr, log, failure, deps);
  return runGuardedStage(child, script, { signal, log, onLine, onOther: toTail(stderr), failure, ended: (code) => failureFor(code, false, failure) });
}

/** Starts stage 0 in the distro, runs the probe and the install, and resolves once the bridge authenticated to the daemon. */
export async function startWslTransport(options: WslTransportOptions, deps: WslTransportDeps = defaultDeps): Promise<WslTransportResult> {
  const { hooks, log, signal } = options;
  const args = wslStageArgs(options.distro);
  const stderr = createTail(MAX_STDERR_TAIL_CHARS);
  const failure: Failure = (code, params = {}) => new SshConnectError(code, params, stderr.text());
  if (signal.aborted) throw failure('cancelled');
  for (const folder of [options.installFolder, options.previousInstallFolder]) {
    if (typeof folder !== 'string') continue;
    const check = validateInstallFolder(folder);
    if (!check.ok) throw failure('installFolderInvalid', { reason: check.reason });
  }
  await requireListed(options, failure);
  hooks.step('connecting');
  const cacheFolder = options.artifacts.packageFolder();
  // without a cache to copy from the stage downloads, then asks for the upload, as on SSH
  if (!isWslMappableFolder(cacheFolder)) log(`the package cache ${cacheFolder} is no drive path wslpath maps; the stage downloads or uploads the package`);
  const stage1 = buildPosixStage1({
    manifest: options.manifest,
    userStarted: options.userStarted(),
    ...(options.releasesUrl !== undefined ? { releasesUrl: options.releasesUrl } : {}),
    ...(options.installFolder !== undefined ? { installFolder: options.installFolder } : {}),
    ...(options.previousInstallFolder !== undefined ? { previousInstallFolder: options.previousInstallFolder } : {}),
    ...(isWslMappableFolder(cacheFolder) ? { wslCacheFolder: cacheFolder } : {}),
  });
  const child = launchWsl(args, stderr, log, failure, deps);
  const abort = (): void => child.kill();
  signal.addEventListener('abort', abort, { once: true });
  try {
    const result = await runStage(child, stage1, { ...options, cache: 'artifactFolder', onOther: toTail(stderr) }, failure, (code) => failureFor(code, signal.aborted, failure), () => undefined, log);
    if (signal.aborted) {
      result.stream.destroy();
      throw failure('cancelled');
    }
    return { stream: result.stream, platform: { os: 'linux' }, probe: result.probe, stderrTail: () => stderr.text(), dispose: () => child.kill() };
  } catch (err) {
    if (signal.aborted && !(err instanceof SshConnectError && err.code === 'cancelled')) throw failure('cancelled');
    throw err;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

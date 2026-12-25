import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { ElectronApplication } from '@playwright/test';
import { clampLoadAlign } from '../../../scripts/elf-load-align.ts';
import { seedStubModel, type HermeticHome } from '../../desktop/support/hermetic';
import { STUB_MODEL_ID } from '../../desktop/support/openai-stub';
import { control, expect, hostState } from './remote';
import { runProgram } from './sshd';

// The WSL suite: the app against this computer's WSL distros through wsl.exe (Windows only, never a Docker fixture).
// scripts/test-remote.ts reads it from Playwright's listing: a spec carrying it builds the Linux and Alpine packages and starts no container.
export const WSL_TAG = '@wsl';

// The distros the suite may use, by role; a name wsl.exe does not list skips that distro's cases with the reason.
export const UBUNTU = process.env['DAMOCLES_E2E_WSL_UBUNTU'] ?? 'Ubuntu-24.04';
// The ALPINE and WSL1 cases delete the distro's Damocles data, so only a distro named for this suite may take those roles.
export const ALPINE = process.env['DAMOCLES_E2E_WSL_ALPINE'] ?? 'damocles-e2e-alpine';
export const WSL1 = process.env['DAMOCLES_E2E_WSL1'] ?? 'damocles-e2e-wsl1';
const TEST_DISTRO_PREFIX = 'damocles-e2e-';

const WSL_EXE = `${process.env['SystemRoot'] ?? 'C:\\Windows'}\\System32\\wsl.exe`;
const WSL_TIMEOUT_MS = 10 * 60_000;

export interface ListedDistro {
  readonly name: string;
  readonly state: string;
  readonly version: number;
}

/** The distros `wsl.exe --list --verbose` names, read from its UTF-16LE output; none off Windows or without wsl.exe. */
export async function listedDistros(): Promise<ListedDistro[]> {
  if (process.platform !== 'win32') return [];
  const listed = await new Promise<Buffer>((resolve, reject) => {
    const child = spawn(WSL_EXE, ['--list', '--verbose'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.once('error', reject);
    child.once('close', () => resolve(Buffer.concat(chunks)));
  });
  return listed.toString('utf16le').replaceAll('\0', '').split(/\r?\n/).slice(1).flatMap((row) => {
    const words = row.replace(/^\s*\*?\s*/, '').trim().split(/\s+/);
    return words.length >= 3 ? [{ name: words[0]!, state: words.slice(1, -1).join(' '), version: Number(words.at(-1)) }] : [];
  });
}

/** Why the distro's cases cannot run here, or undefined when wsl.exe lists it and its name suits its role. */
export async function missingDistro(distro: string): Promise<string | undefined> {
  if (process.platform !== 'win32') return 'WSL distros run only on a Windows computer';
  const erased = distro === ALPINE || distro === WSL1;
  const setIt = erased
    ? `set DAMOCLES_E2E_WSL_ALPINE and DAMOCLES_E2E_WSL1 to distros named ${TEST_DISTRO_PREFIX}*; these cases delete that distro's Damocles data`
    : 'set DAMOCLES_E2E_WSL_UBUNTU to a distro it lists';
  if (erased && !distro.startsWith(TEST_DISTRO_PREFIX)) return `${distro} is no test distro (${setIt})`;
  return (await listedDistros()).some((listed) => listed.name === distro) ? undefined : `wsl.exe --list does not name ${distro} (${setIt})`;
}

/** The distro's state as `wsl.exe --list --verbose` shows it, which starts no instance. */
export async function distroState(distro: string): Promise<string | undefined> {
  return (await listedDistros()).find((listed) => listed.name === distro)?.state;
}

/** A /bin/sh script in the distro as its default user; rejects with its output when it exits non-zero. */
export async function inDistro(distro: string, script: string, user?: 'root'): Promise<string> {
  const result = await runProgram(WSL_EXE, ['-d', distro, ...(user ? ['-u', user] : []), '--cd', '~', '--exec', '/bin/sh', '-c', script], undefined, WSL_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`${script} in ${distro} exited with ${result.code}: ${result.stdout}${result.stderr}`);
  return result.stdout;
}

// The argv of every process a server package starts: <install>/<version>-<target>/node/node <same>/dist/<entry>.js
const SERVER_PROCESS = /\/node\/node .*\/dist\/(daemon|core-host|terminal-host|pty-host|formatter-host)\.js\b/;

/** The server package's processes in the distro: the daemon and its bridge, core, the terminal (or an older package's pty) and formatter hosts. */
export async function serverProcesses(distro: string): Promise<string[]> {
  const listed = await inDistro(distro, 'for p in /proc/[0-9]*; do tr "\\0" " " < "$p/cmdline" 2>/dev/null; echo; done');
  return listed.split('\n').filter((line) => SERVER_PROCESS.test(line));
}

/** Ends the distro host's daemon with control.shutdownNow and waits until none of its processes is left. */
export async function shutdownDistroDaemon(app: ElectronApplication, hostId: string, distro: string): Promise<void> {
  await control(app, hostId, 'shutdownNow');
  await expect.poll(() => serverProcesses(distro), { timeout: 60_000 }).toEqual([]);
}

/** Ends the daemon in the distro with no app to ask, and waits until none of its processes is left. */
export async function endDistroDaemon(distro: string): Promise<void> {
  // a daemon's SIGTERM leaves its terminal hosts running, so each host gets its own, which ends its terminals
  await inDistro(distro, 'for p in /proc/[0-9]*; do [ "${p#/proc/}" = "$$" ] && continue; case "$(tr "\\0" " " < "$p/cmdline" 2>/dev/null)" in *"/dist/daemon.js serve"*|*"/dist/terminal-host.js "*) kill "${p#/proc/}";; esac; done');
  await expect.poll(() => serverProcesses(distro), { timeout: 60_000 }).toEqual([]);
}

/**
 * Ends the daemon a case started: through the app while it runs connected to the distro, else in the distro. appProcess is
 * read at launch, since Playwright's handle answers nothing once the app has closed.
 */
export async function endCaseDaemon(app: ElectronApplication, appProcess: ChildProcess, hostId: string, distro: string): Promise<void> {
  const running = appProcess.exitCode === null && appProcess.signalCode === null;
  if (running && (await hostState(app, hostId)) === 'connected') await shutdownDistroDaemon(app, hostId, distro);
  else await endDistroDaemon(distro);
}

/**
 * Ends the distro's instance. A Windows process that read the distro through \\wsl.localhost leaves the 9P redirector's
 * connection behind, which keeps the instance running long after that process exited (over 9 minutes, measured on WSL
 * 3.0.3); only the instance's end drops it.
 */
export async function terminateDistro(distro: string): Promise<void> {
  const result = await runProgram(WSL_EXE, ['--terminate', distro], undefined, WSL_TIMEOUT_MS);
  if (result.code !== 0) throw new Error(`wsl.exe --terminate ${distro} exited with ${result.code}`);
}

/**
 * Writes content to $HOME/<file> in the distro for one case, moving a file already there aside. The returned restore removes the
 * case's file, puts the user's back, and removes the folders the write made while they hold nothing else.
 */
export async function replaceDistroFile(distro: string, file: string, content: string): Promise<() => Promise<void>> {
  const home = (relative: string): string => `"$HOME"/${shQuote(relative)}`;
  const kept = `${file}.damocles-e2e-${process.pid}`;
  const parts = file.split('/').slice(0, -1);
  const folders = parts.map((_, index) => parts.slice(0, index + 1).join('/'));
  const made = (await inDistro(distro, [...folders.map((folder) => `[ -e ${home(folder)} ] || echo ${shQuote(folder)}`), 'true'].join('; '))).split('\n').filter((line) => line !== '');
  await inDistro(distro, [
    `if [ -e ${home(file)} ] || [ -L ${home(file)} ]; then mv ${home(file)} ${home(kept)}; fi`,
    // umask 077: a ~/.damocles made here before stage 1 makes it must pass its privacy check
    ...(parts.length > 0 ? [`umask 077 && mkdir -p ${home(parts.join('/'))}`] : []),
    `printf '%s' ${shQuote(content)} > ${home(file)}`,
  ].join(' && '));
  return async () => {
    await inDistro(distro, [
      `rm -f ${home(file)}`,
      `if [ -e ${home(kept)} ] || [ -L ${home(kept)} ]; then mv ${home(kept)} ${home(file)}; fi`,
      ...made.reverse().map((folder) => `if [ -d ${home(folder)} ] && [ -z "$(ls -A ${home(folder)})" ]; then rmdir ${home(folder)}; fi`),
    ].join(' && '));
  };
}

/** The distro's home, as its default user's shell names it. */
export async function distroHome(distro: string): Promise<string> {
  return (await inDistro(distro, 'printf %s "$HOME"')).trim();
}

/** Adds Alpine's packages a case needs (the test distros are bare minirootfs images), once per distro and run. */
const installed = new Map<string, Promise<string>>();
export function apkAdd(distro: string, packages: string): Promise<string> {
  const key = `${distro} ${packages}`;
  let done = installed.get(key);
  if (!done) {
    done = inDistro(distro, `apk add --no-cache ${packages}`, 'root');
    installed.set(key, done);
  }
  return done;
}

/**
 * Lets a WSL 1 distro run its own Node, which Alpine builds with a PT_LOAD aligned past 4 KiB that WSL 1's loader refuses:
 * clamps /usr/bin/node with the module the server build clamps the packages' Node with. Resolves the version it reports.
 */
export async function clampDistroNode(distro: string): Promise<string> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'damocles-wsl1-node-'));
  try {
    const copy = path.join(dir, 'node');
    const shared = (await inDistro(distro, `wslpath -u ${shQuote(copy)}`)).trim();
    await inDistro(distro, `cp /usr/bin/node ${shQuote(shared)}`, 'root');
    await fs.promises.writeFile(copy, clampLoadAlign(await fs.promises.readFile(copy), `${distro} /usr/bin/node`));
    await inDistro(distro, `install -m 0755 ${shQuote(shared)} /usr/bin/node`, 'root');
    return (await inDistro(distro, 'node --version')).trim();
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

export interface DistroModelStub {
  // the streamed requests the distro's agent made, sub-calls (a title) left out
  turns(): Promise<number>;
  stop(): Promise<void>;
}

export interface DistroModel {
  // the address the stub listens on in the distro
  readonly host: string;
  readonly port: number;
  // restores the distro user's own models.json
  readonly restore: () => Promise<void>;
}

/**
 * The model stub as pi's `openai` provider, the stub running in the distro: a WSL 2 distro in NAT mode reaches no server on this
 * computer. This computer holds the key and routes openai to the stub, since a host's own models.json route never takes this
 * computer's credential; the distro user's own list names the stub model with no key, since a built-in provider's extra model is
 * not carried to a host. By `reach`, the stub listens on the distro's loopback (`computer`), which this computer reaches by WSL's
 * localhost forwarding and the distro's engine only through this computer, or on the distro's own address (`distro`), which both
 * reach directly, so a turn goes on after this computer quit.
 */
export async function prepareDistroModel(distro: string, home: HermeticHome, reach: 'computer' | 'distro'): Promise<DistroModel> {
  const host = reach === 'computer' ? '127.0.0.1' : (await inDistro(distro, "ip route get 1.1.1.1 | sed -n 's/.* src \\([0-9.]*\\).*/\\1/p'")).trim();
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) throw new Error(`${distro} names no IPv4 address of its own: ${host}`);
  const port = 20_000 + (process.pid % 10_000);
  const baseUrl = `http://${host}:${port}/v1`;
  seedStubModel(home, baseUrl);
  const models = { providers: { openai: { baseUrl, api: 'openai-completions', models: [{ id: STUB_MODEL_ID, name: 'Stub model', reasoning: false, input: ['text'], contextWindow: 272000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }] } } };
  return { host, port, restore: await replaceDistroFile(distro, '.damocles/pi/agent/models.json', JSON.stringify(models)) };
}

/** Runs the stub where `model` names with `node` (the distro's, or a given one) from `dir`, which stop removes. */
export async function startDistroModelStub(distro: string, model: Pick<DistroModel, 'host' | 'port'>, dir: string, replies: readonly unknown[], node = 'node'): Promise<DistroModelStub> {
  const { host, port } = model;
  const script = (await inDistro(distro, `wslpath -u ${shQuote(path.join(import.meta.dirname, 'wsl-model-stub.cjs'))}`)).trim();
  await inDistro(distro, [
    `mkdir -p ${shQuote(dir)}`,
    `printf '%s' ${shQuote(JSON.stringify(replies))} > ${shQuote(`${dir}/replies.json`)}`,
    `: > ${shQuote(`${dir}/requests.log`)}`,
  ].join(' && '));
  const ready = `const deadline = Date.now() + 15000; const go = () => require('net').connect(${port}, '${host}').on('connect', () => process.exit(0)).on('error', () => (Date.now() > deadline ? process.exit(1) : setTimeout(go, 100))); go();`;
  // the starting session stays until the stub listens, so its setsid has run before wsl.exe ends the session
  await inDistro(distro, `(setsid ${shQuote(node)} ${shQuote(script)} ${host} ${port} ${shQuote(`${dir}/replies.json`)} ${shQuote(`${dir}/requests.log`)} </dev/null >/dev/null 2>&1 &) && ${shQuote(node)} -e ${shQuote(ready)}`);
  return {
    turns: async () => (await inDistro(distro, `cat ${shQuote(`${dir}/requests.log`)}`)).split('\n').filter((line) => line.includes('/chat/completions') && !line.endsWith('tools=1')).length,
    stop: async () => {
      await inDistro(distro, `pkill -f '[w]sl-model-stub.cjs'; rm -rf ${shQuote(dir)}; true`);
    },
  };
}

/** A POSIX sh single-quoted literal. */
export const shQuote = (text: string): string => `'${text.replaceAll("'", "'\\''")}'`;

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { processLauncher, runProcess, type ProcessExit } from '../../../../../core/process-launcher';
import { findOnAbsolutePathAsync } from '../../../../../core/system-tools';
import { POSIX_STAGE0_SCRIPT } from '../../../../../remote/stage0-script';
import { CONTAINER_DATA_FOLDER, execStageArgs } from '../../../../daemon/container-commands';
import type { ServerManifest } from '../../server-manifest-format';
import { SshConnectError, type StageProcess } from '../../ssh/ssh-transport';
import { localContainerSide, type ContainerSide, type CopyResult } from '../container-side';
import { runContainerStage, startContainerTransport, type ContainerStageOptions, type ContainerTransportOptions } from '../container-transport';

const ID = '28f4e6f33d7eb0c2fa0a1a525fdb39d5ef72c206dbca3f397ed48e8b10aa3a24';
// pinned as scripts/server-targets.ts ALPINE_TARGET_IMAGE pins it
const ALPINE_IMAGE = 'alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a';
const manifest: ServerManifest = {
  version: '3.7.0',
  packages: { 'alpine-x64': { file: 'damocles-server-3.7.0-alpine-x64.tar.gz', sha256: 'a'.repeat(64), size: 10, serverVersion: '3.7.0+0123456789ab' } },
} as unknown as ServerManifest;

// stage 0 under exec: what reached its stdin, and the status lines it answers with
function fakeExec(answer: (stdin: string, emit: (line: string) => void, exit: (code: number) => void) => void): { readonly process: StageProcess; readonly stdin: () => string } {
  const listeners: Array<(chunk: Buffer) => void> = [];
  let written = '';
  let finish = (_exit: ProcessExit): void => undefined;
  const exited = new Promise<ProcessExit>((resolve) => {
    finish = resolve;
  });
  const emit = (line: string): void => {
    for (const listener of listeners) listener(Buffer.from(`${line}\n`));
  };
  return {
    process: {
      onData: (stream, listener) => {
        if (stream === 'stdout') listeners.push(listener);
      },
      write: async (chunk) => {
        written += Buffer.from(chunk).toString('utf8');
        answer(written, emit, (code) => finish({ code, signal: null }));
      },
      end: () => undefined,
      exited,
      closed: exited.then(() => undefined),
      kill: () => finish({ code: null, signal: 'SIGTERM' }),
    },
    stdin: () => written,
  };
}

function side(exec: StageProcess | 'engineMissing', copied: CopyResult, calls: unknown[][]): ContainerSide {
  const unused = (): never => {
    throw new Error('not used by the transport');
  };
  return {
    via: undefined,
    config: unused,
    up: unused,
    prepareData: unused,
    readConfiguration: unused,
    list: unused,
    inspect: unused,
    exec: async (...args) => {
      calls.push(['exec', ...args]);
      return exec;
    },
    copyPackage: async (...args) => {
      calls.push(['copyPackage', ...args]);
      return copied;
    },
  };
}

function options(containerSide: ContainerSide, overrides: Partial<ContainerTransportOptions> = {}): ContainerTransportOptions {
  return {
    side: containerSide,
    engine: 'docker',
    containerId: ID,
    user: 'node',
    dataFolder: true,
    signal: new AbortController().signal,
    userStarted: () => false,
    hooks: { step: () => undefined, progress: () => undefined, notice: () => undefined },
    installFolderSettled: async () => undefined,
    manifest,
    releasesUrl: 'https://example.invalid/releases',
    artifacts: { packageFolder: () => 'C:\\cache', packagePath: async () => 'C:\\cache\\damocles-server-3.7.0-alpine-x64.tar.gz' },
    log: () => undefined,
    ...overrides,
  };
}

// a stage that names the Alpine target, asks for the cache, and starts the bridge once answered
const alpineStage = (answers: string[]) => (stdin: string, emit: (line: string) => void): void => {
  if (!stdin.includes('BEGIN MAIN')) return;
  if (answers.length === 0) {
    answers.push('asked');
    emit('@@DAMOCLES {"kind":"probe","target":"alpine-x64","install":"/home/node/.damocles/server"}');
    emit('@@DAMOCLES {"kind":"cache"}');
    return;
  }
  const answer = stdin.slice(stdin.lastIndexOf('# END PARAMETERS')).match(/\n(ready|none)\n$/)?.[1];
  if (answer && answers.length === 1) {
    answers.push(answer);
    emit('@@DAMOCLES {"kind":"bridge"}');
  }
};

describe('the container transport', () => {
  it('runs stage 0 under exec as the user, gives stage 1 a private cache folder and the data folder, and copies the probed target\'s package into it', async () => {
    const calls: unknown[][] = [];
    const answers: string[] = [];
    const exec = fakeExec(alpineStage(answers));
    const result = await startContainerTransport(options(side(exec.process, 'copied', calls)));
    expect(calls[0]).toEqual(['exec', 'docker', ID, 'node']);
    const folder = /D_CONTAINER_CACHE='(\/tmp\/damocles-cache-[0-9a-f]{24})'/.exec(exec.stdin())?.[1];
    expect(folder).toBeDefined();
    expect(exec.stdin()).toContain(`D_DATA_FOLDER='${CONTAINER_DATA_FOLDER}'`);
    // the Alpine probe's target, into the folder the stage was given
    expect(calls[1]).toEqual(['copyPackage', 'docker', ID, folder, 'alpine-x64']);
    expect(answers).toEqual(['asked', 'ready']);
    expect(result.probe.target).toBe('alpine-x64');
    result.dispose();
  });

  it('answers none when the copy fails, so the stage asks for the upload, and gives an attached container no data folder', async () => {
    const answers: string[] = [];
    const exec = fakeExec(alpineStage(answers));
    const result = await startContainerTransport(options(side(exec.process, 'notCopied', []), { dataFolder: false }));
    expect(answers).toEqual(['asked', 'none']);
    expect(exec.stdin()).toContain("D_DATA_FOLDER=''");
    result.dispose();
  });

  it('fails with containerEngineMissing when no engine is found, and with execExited when stage 0 ends first', async () => {
    const missing = await startContainerTransport(options(side('engineMissing', 'copied', []))).catch((err: unknown) => err);
    expect(missing).toBeInstanceOf(SshConnectError);
    expect((missing as SshConnectError).code).toBe('containerEngineMissing');
    const ended = fakeExec((_stdin, _emit, exit) => exit(126));
    const failed = await startContainerTransport(options(side(ended.process, 'copied', []))).catch((err: unknown) => err);
    expect((failed as SshConnectError).params).toEqual({ reason: 'execExited', exitCode: 126 });
  });

  it('ends the exec and fails as cancelled when the user cancelled while the exec started, writing no stage', async () => {
    const controller = new AbortController();
    let killed = false;
    const exec = fakeExec(() => undefined);
    const process: StageProcess = { ...exec.process, kill: () => { killed = true; exec.process.kill(); } };
    const cancelling: ContainerSide = { ...side(process, 'copied', []), exec: async () => { controller.abort(); return process; } };
    const failed = await startContainerTransport(options(cancelling, { signal: controller.signal })).catch((err: unknown) => err);
    expect(failed).toMatchObject({ code: 'cancelled' });
    expect(killed).toBe(true);
    expect(exec.stdin()).toBe('');
  });

  it('execs stage 0 with /bin/sh as a checked user and container id only', () => {
    expect(execStageArgs(ID, 'node')).toEqual(['exec', '-i', '-u', 'node', '-e', 'SSH_AUTH_SOCK=', ID, '/bin/sh', '-c', POSIX_STAGE0_SCRIPT]);
    expect(() => execStageArgs(ID, '-uroot')).toThrow(RangeError);
    expect(() => execStageArgs('--privileged', 'node')).toThrow(RangeError);
  });
});

describe('a fixed stage in a container', () => {
  const SCRIPT = 'echo repair';
  const stage = (containerSide: ContainerSide, overrides: Partial<ContainerStageOptions> = {}): ContainerStageOptions => ({ side: containerSide, engine: 'docker', containerId: ID, user: 'node', signal: new AbortController().signal, log: () => undefined, ...overrides });

  it('execs as the user a connect runs as, and takes the exit code from the script, since an exec through an SSH host\'s daemon ends with none', async () => {
    const calls: unknown[][] = [];
    const exec = fakeExec((_stdin, emit) => {
      emit('@@DAMOCLES {"kind":"privated"}');
      emit('@@DAMOCLES {"kind":"exit","code":0}');
      // container-side.ts streamProcess ends with a null code
      exec.process.kill();
    });
    const seen: string[] = [];
    expect(await runContainerStage(stage(side(exec.process, 'copied', calls), { onLine: (line) => seen.push(line) }), SCRIPT)).toEqual({ code: 0, lines: ['{"kind":"privated"}'] });
    expect(calls).toEqual([['exec', 'docker', ID, 'node']]);
    expect(seen).toEqual(['{"kind":"privated"}']);
    expect(exec.stdin()).toContain(SCRIPT);
  });

  it('fails with containerEngineMissing when no engine is found, and with execExited when the exec ends before the script', async () => {
    await expect(runContainerStage(stage(side('engineMissing', 'copied', [])), SCRIPT)).rejects.toMatchObject({ code: 'containerEngineMissing', params: { engine: 'docker' } });
    const stopped = fakeExec((_stdin, _emit, exit) => exit(137));
    await expect(runContainerStage(stage(side(stopped.process, 'copied', [])), SCRIPT)).rejects.toMatchObject({ code: 'unknown', params: { reason: 'execExited', exitCode: 137 } });
  });

  it('ends the exec and rejects with cancelled on an abort, writing no script when it came while the exec started', async () => {
    const early = new AbortController();
    const starting = fakeExec(() => undefined);
    const cancelling: ContainerSide = { ...side(starting.process, 'copied', []), exec: async () => { early.abort(); return starting.process; } };
    await expect(runContainerStage(stage(cancelling, { signal: early.signal }), SCRIPT)).rejects.toMatchObject({ code: 'cancelled' });
    expect(starting.stdin()).toBe('');

    const controller = new AbortController();
    const running = fakeExec((_stdin, emit) => emit('@@DAMOCLES {"kind":"step","step":"stop"}'));
    await expect(runContainerStage(stage(side(running.process, 'copied', []), { signal: controller.signal, onLine: () => controller.abort() }), SCRIPT)).rejects.toMatchObject({ code: 'cancelled' });
  });
});

describe('a fixed stage in a running container', { timeout: 120_000 }, async () => {
  const docker = await findOnAbsolutePathAsync(process.platform === 'win32' ? 'docker.exe' : 'docker', process.platform, process.env);
  const run = async (...args: string[]): Promise<string> => (await runProcess({ file: docker!, args, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 90_000 })).stdout.toString('utf8').trim();
  const linux = docker !== undefined && (await run('info', '--format', '{{.OSType}}')) === 'linux';
  const engine = localContainerSide({ launcher: processLauncher, env: process.env, execPath: process.execPath, cliPath: '', artifacts: () => Promise.reject(new Error('no package')) });
  let id = '';
  beforeAll(async () => {
    if (linux) id = await run('run', '-d', '--rm', ALPINE_IMAGE, 'sleep', '110');
  }, 120_000);
  afterAll(async () => {
    if (id !== '') await run('rm', '-f', id);
  });

  it.skipIf(!linux)('ends the script inside the container when the user cancels, though the engine keeps an exec whose client ended (needs Docker with Linux containers)', async () => {
    const controller = new AbortController();
    const options: ContainerStageOptions = { side: engine, engine: 'docker', containerId: id, user: 'root', signal: controller.signal, log: () => undefined, onLine: () => controller.abort() };
    await expect(runContainerStage(options, 'echo first > /tmp/steps\nprintf \'@@DAMOCLES first\\n\'\nsleep 3\necho second >> /tmp/steps')).rejects.toMatchObject({ code: 'cancelled' });
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(await run('exec', id, 'cat', '/tmp/steps')).toBe('first');
  });

  it.skipIf(!linux)('gives the script\'s exit code and its user\'s home (needs Docker with Linux containers)', async () => {
    const options: ContainerStageOptions = { side: engine, engine: 'docker', containerId: id, user: 'nobody', signal: new AbortController().signal, log: () => undefined };
    expect(await runContainerStage(options, 'printf \'@@DAMOCLES %s %s\\n\' "$(id -un)" "$HOME"\nexit 4')).toEqual({ code: 4, lines: ['nobody /'] });
  });
});

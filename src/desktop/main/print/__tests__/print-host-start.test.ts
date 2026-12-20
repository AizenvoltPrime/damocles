import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: true } }));
// each spawn answers the fake child the test made, recording its arguments
const spawned = vi.hoisted(() => ({ make: undefined as (() => unknown) | undefined, args: [] as string[][] }));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (_file: string, args: string[]) => {
    spawned.args.push(args);
    return spawned.make!();
  },
}));
// each dialog watch the host starts, by pid, and how many times one was stopped
const watches = vi.hoisted(() => ({ started: [] as number[], stopped: 0 }));
vi.mock('../raise-print-dialog-win32', () => ({
  raisePrintDialog: vi.fn(),
  watchPrintDialog: (pid: number) => {
    watches.started.push(pid);
    return () => {
      watches.stopped++;
    };
  },
}));

import { PRINT_HOST_DATA_PREFIX, PRINT_HOST_DATA_SWITCH } from '../print-host-protocol';
import { startPrintHost } from '../print-host-start';

class FakeChild extends EventEmitter {
  readonly pid = 4242;
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly sent: unknown[] = [];
  readonly stderr = Object.assign(new EventEmitter(), { setEncoding() { return this; } });
  readonly kill = vi.fn((signal: NodeJS.Signals) => {
    this.signalCode = signal;
    return true;
  });

  send(message: unknown, callback: (err: Error | null) => void): boolean {
    this.sent.push(message);
    callback(null);
    return true;
  }

  exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
}

describe('the print host process', () => {
  let child: FakeChild;
  let logs: string[];
  const made: string[] = [];
  const log = (line: string): void => void logs.push(line);
  const dataOf = (args: readonly string[]): string => args.find((arg) => arg.startsWith(PRINT_HOST_DATA_SWITCH))!.slice(PRINT_HOST_DATA_SWITCH.length);

  beforeEach(() => {
    logs = [];
    spawned.args = [];
    spawned.make = () => {
      child = new FakeChild();
      return child;
    };
  });

  afterEach(() => {
    for (const args of spawned.args) made.push(dataOf(args));
    for (const folder of made.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
  });

  it('starts with a fresh data folder of its own, named for this main, which goes once the host ended', async () => {
    const host = await startPrintHost('main.js', log);
    const data = dataOf(spawned.args[0]!);
    expect(path.dirname(data)).toBe(os.tmpdir());
    expect(path.basename(data).startsWith(`${PRINT_HOST_DATA_PREFIX}${process.pid}-`)).toBe(true);
    expect(fs.existsSync(data)).toBe(true);
    child.emit('spawn');
    child.exit(0);
    expect(await host.exited).toBe('exit code 0');
    expect(fs.existsSync(data)).toBe(false);
  });

  it('removes a data folder whose removal failed at the next start, and says so', async () => {
    const first = await startPrintHost('main.js', log);
    const data = dataOf(spawned.args[0]!);
    const rm = vi.spyOn(fs.promises, 'rm').mockRejectedValueOnce(Object.assign(new Error('EBUSY: resource busy or locked, rm'), { code: 'EBUSY' }));
    try {
      child.emit('spawn');
      child.exit(0);
      await first.exited;
    } finally {
      rm.mockRestore();
    }
    expect(fs.existsSync(data)).toBe(true);
    expect(logs).toContainEqual(expect.stringMatching(/^\[print\] removing the folder .* failed; the next start tries again: EBUSY/));
    await startPrintHost('main.js', log);
    expect(fs.existsSync(data)).toBe(false);
  });

  it('removes the print host folders of a main that is gone, and keeps another kind\'s', async () => {
    const dead = fs.mkdtempSync(path.join(os.tmpdir(), `${PRINT_HOST_DATA_PREFIX}999999999-`));
    const design = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-design-renderer-999999998-'));
    made.push(dead, design);
    await startPrintHost('main.js', log);
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(design)).toBe(true);
  });

  it('passes on a message inside the contract, and kills the host for one outside it, which no listener hears', async () => {
    const host = await startPrintHost('main.js', log);
    const heard: unknown[] = [];
    host.onMessage((message) => heard.push(message));
    child.emit('message', { t: 'loaded' });
    expect(heard).toEqual([{ t: 'loaded' }]);
    expect(child.kill).not.toHaveBeenCalled();
    child.emit('message', { t: 'ended', outcome: 'printed', reason: 'x'.repeat(501) });
    expect(heard).toHaveLength(1);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(logs).toContain('[print] the print host sent a message outside its contract; ending it');
  });

  it('resolves a send once the channel took it, and rejects one once the channel closed', async () => {
    const host = await startPrintHost('main.js', log);
    await host.send({ t: 'end' });
    expect(child.sent).toEqual([{ t: 'end' }]);
    child.connected = false;
    await expect(host.send({ t: 'focus' })).rejects.toThrow('The print host has ended');
    expect(child.sent).toHaveLength(1);
  });

  it('kills a host only while it runs', async () => {
    const host = await startPrintHost('main.js', log);
    host.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);
    host.kill();
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  describe('watching for its print dialog', () => {
    beforeEach(() => {
      watches.started = [];
      watches.stopped = 0;
    });

    it('watches for the host\'s dialog once, and stops when asked, once', async () => {
      const host = await startPrintHost('main.js', log);
      host.watchDialog();
      host.watchDialog();
      expect(watches.started).toEqual([4242]);
      host.stopDialogWatch();
      host.stopDialogWatch();
      expect(watches.stopped).toBe(1);
    });

    it('stops at the kill', async () => {
      const host = await startPrintHost('main.js', log);
      host.watchDialog();
      host.kill();
      expect(watches.stopped).toBe(1);
    });

    it('stops at the host\'s end, and watches nothing after it, since its pid may be another process\'s', async () => {
      const host = await startPrintHost('main.js', log);
      host.watchDialog();
      child.emit('spawn');
      child.exit(0);
      await host.exited;
      expect(watches.stopped).toBe(1);
      host.watchDialog();
      expect(watches.started).toEqual([4242]);
    });
  });
});

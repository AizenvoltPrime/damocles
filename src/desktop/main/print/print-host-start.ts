// Starts the print host process: the app's own executable with PRINT_HOST_SWITCH, on main's thread because its IPC channel
// belongs to the thread that starts it and the launcher has none (docs/perf.md "Starts outside the launcher"). Main's thread
// spawn hook (lockThreadSpawns) holds the spawn lock around it.
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { app } from 'electron';
import { processEnded, removeHostFolder, removeOrphanFolders } from '../design/design-renderer-start';
import { parsePrintHostMessage, printHostEnvironment, PRINT_HOST_DATA_PREFIX, PRINT_HOST_DATA_SWITCH, PRINT_HOST_SWITCH, PRINT_TO_ENV, type MainToPrintHost, type PrintHostToMain } from './print-host-protocol';
import { raisePrintDialog, watchPrintDialog } from './raise-print-dialog-win32';

const MAX_LOG_LINE_CHARS = 500;

export interface PrintHostChild {
  // resolves once the message is written to the channel, so main holds at most the chunk being written
  send(message: MainToPrintHost): Promise<void>;
  // a message outside the contract ends the host and reaches no listener
  onMessage(listener: (message: PrintHostToMain) => void): void;
  // how the process ended, once
  readonly exited: Promise<string>;
  kill(): void;
  // brings the open print dialog to the front
  bringForward(): void;
  // brings the print dialog to the front as it first appears, on Windows; ends at stopDialogWatch, the kill or the host's end
  watchDialog(): void;
  stopDialogWatch(): void;
}

/**
 * `mainScript`: this bundle's file, which an unpackaged Electron needs as its first argument; a packaged app loads its own.
 * `printTo`: the e2e hooks' file the host writes the copy to instead of opening the dialog.
 */
export async function startPrintHost(mainScript: string, log: (line: string) => void, printTo?: string): Promise<PrintHostChild> {
  const folderLog = (line: string): void => log(`[print] ${line}`);
  await removeOrphanFolders(PRINT_HOST_DATA_PREFIX, folderLog);
  const data = await fs.promises.mkdtemp(path.join(os.tmpdir(), `${PRINT_HOST_DATA_PREFIX}${process.pid}-`));
  const args = [...(app.isPackaged ? [] : [path.resolve(mainScript)]), PRINT_HOST_SWITCH, `${PRINT_HOST_DATA_SWITCH}${data}`];
  const env = { ...printHostEnvironment(process.env, process.platform), ...(printTo !== undefined ? { [PRINT_TO_ENV]: path.resolve(printTo) } : {}) };
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced', windowsHide: true, env });
  log(`[print] started the print host (pid ${child.pid ?? 'unknown'})`);
  let partial = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
    const lines = (partial + chunk).split('\n');
    partial = (lines.pop() ?? '').slice(-MAX_LOG_LINE_CHARS);
    for (const line of lines) if (line.trim() !== '') log(`[print-host] ${line.slice(0, MAX_LOG_LINE_CHARS)}`);
  });
  // a later error (a failed kill, an IPC write past the channel's close) would be uncaught without a listener
  child.on('error', (err) => log(`[print] the print host process reported: ${err.message}`));
  // the watch reads windows by the host's pid, which another process may take once the host ended
  let ended = false;
  let stopWatch: (() => void) | undefined;
  const stopDialogWatch = (): void => {
    stopWatch?.();
    stopWatch = undefined;
  };
  const kill = (): void => {
    ended = true;
    stopDialogWatch();
    // SIGKILL: a host frozen in a print dialog's modal loop answers no gentler signal
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  const exited = processEnded(child).then(async (description) => {
    ended = true;
    stopDialogWatch();
    await removeHostFolder(data, folderLog);
    return description;
  });
  const send = (message: MainToPrintHost): Promise<void> => new Promise<void>((resolve, reject) => {
    if (!child.connected) {
      reject(new Error('The print host has ended'));
      return;
    }
    child.send(message, (err) => (err ? reject(err) : resolve()));
  });
  return {
    send,
    onMessage: (listener) => {
      child.on('message', (raw: unknown) => {
        const message = parsePrintHostMessage(raw);
        if (message) {
          listener(message);
          return;
        }
        log('[print] the print host sent a message outside its contract; ending it');
        kill();
      });
    },
    exited,
    kill,
    bringForward: () => {
      if (process.platform === 'win32' && child.pid !== undefined) raisePrintDialog(child.pid, log);
      else send({ t: 'focus' }).catch((err: unknown) => log(`[print] asking the print dialog forward failed: ${err instanceof Error ? err.message : String(err)}`));
    },
    watchDialog: () => {
      if (!ended && stopWatch === undefined && child.pid !== undefined) stopWatch = watchPrintDialog(child.pid, log);
    },
    stopDialogWatch,
  };
}

// dist/console-helper.js: the process that attaches to Windows consoles for the pty host and the terminal host
// (console-processes.ts forks it, with no console of its own), so neither host is ever one of a console's processes. It
// answers each read over its IPC channel and exits when that channel closes, so it never outlives its host.
import { win32Processes } from '../daemon/win32-processes';
import { encodeAnswer, parseRequest } from './console-helper-protocol';
import { consoleApi, consoleReaderOf } from './console-reader';

const send = process.send?.bind(process);
if (!send) throw new Error('the console helper runs only as a forked child');
const read = consoleReaderOf({ api: consoleApi, processes: win32Processes, self: process.pid });

process.on('disconnect', () => process.exit(0));

process.on('message', (message) => {
  const request = parseRequest(message);
  // the host builds every request; its exit is the failure the host falls back from
  if (!request) process.exit(1);
  try {
    send(encodeAnswer({ id: request.id, read: read(request.pid, request.created) }));
  } catch (err) {
    // a read that failed may have left this process attached to a console, so it serves no other
    send(encodeAnswer({ id: request.id, error: err instanceof Error ? err.message : String(err) }), () => process.exit(1));
  }
});

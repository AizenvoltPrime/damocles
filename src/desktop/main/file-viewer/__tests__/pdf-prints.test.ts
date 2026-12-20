import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

import { PRINT_HOST_LIFETIME_MS, type MainToPrintHost, type PrintHostToMain } from '../../print/print-host-protocol';
import type { PrintHostChild } from '../../print/print-host-start';
import { PdfPrints, type PdfPrintsDeps } from '../pdf-prints';

const TAB = 'tab-1';
const NAME = 'lease-agreement.pdf';
const pdf = (size = 64): Uint8Array => {
  const bytes = new Uint8Array(size);
  bytes.set([...'%PDF-'].map((char) => char.charCodeAt(0)));
  return bytes;
};
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

class FakeHost implements PrintHostChild {
  readonly sent: MainToPrintHost[] = [];
  // a send that waits until the test lets it through, as a full pipe does
  hold = false;
  private readonly held: Array<() => void> = [];
  private listener: ((message: PrintHostToMain) => void) | undefined;
  private exit!: (description: string) => void;
  readonly exited = new Promise<string>((resolve) => {
    this.exit = resolve;
  });
  readonly kill = vi.fn(() => this.exit('signal SIGKILL'));
  readonly bringForward = vi.fn();
  readonly watchDialog = vi.fn();
  readonly stopDialogWatch = vi.fn();
  send(message: MainToPrintHost): Promise<void> {
    this.sent.push(message);
    if (!this.hold) return Promise.resolve();
    return new Promise((resolve) => this.held.push(resolve));
  }
  release(): void {
    for (const resolve of this.held.splice(0)) resolve();
  }
  onMessage(listener: (message: PrintHostToMain) => void): void {
    this.listener = listener;
  }
  tell(message: PrintHostToMain): void {
    this.listener!(message);
  }
  end(description: string): void {
    this.exit(description);
  }
}

describe('PdfPrints', () => {
  let hosts: FakeHost[];
  let startFails: boolean;
  let requests: string[];
  let cancels: string[];
  let toasts: string[];
  let changes: number;
  let loaded: number;
  let viewLive: boolean;
  let reads: boolean;
  let disk: 'current' | 'changed' | 'deleted';
  let printsTo: boolean;
  let prints: PdfPrints;

  const deps = (): PdfPrintsDeps => ({
    source: (tabId) => (tabId === TAB ? { name: NAME, sizeBytes: 1000, host: 'build-box' } : undefined),
    requestFromView: (_tabId, requestId) => {
      if (!viewLive) return false;
      requests.push(requestId);
      return true;
    },
    cancelInView: (_tabId, requestId) => cancels.push(requestId),
    loadedBytes: () => loaded,
    reads: () => reads,
    fileState: () => disk,
    startHost: async () => {
      if (startFails) throw new Error('spawn EACCES');
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
    printsTo: () => printsTo,
    error: (message) => toasts.push(message),
    changed: () => {
      changes++;
    },
    t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, at: string) => String(args[Number(at)])),
    log: () => undefined,
  });

  beforeEach(() => {
    hosts = [];
    startFails = false;
    requests = [];
    cancels = [];
    toasts = [];
    changes = 0;
    loaded = 0;
    viewLive = true;
    reads = true;
    disk = 'current';
    printsTo = false;
    prints = new PdfPrints(deps());
  });

  afterEach(() => {
    prints.dispose();
    vi.useRealTimers();
  });

  // starts a print and waits for its request to reach the view and its host to start
  const start = async (): Promise<{ readonly done: Promise<unknown>; readonly requestId: string; readonly host: FakeHost }> => {
    const done = prints.print(TAB);
    await settle();
    return { done, requestId: requests.at(-1)!, host: hosts.at(-1)! };
  };
  const sendCopy = async (requestId: string, chunks: number): Promise<void> => {
    for (let at = 0; at < chunks; at++) await prints.chunk(TAB, requestId, at === 0 ? pdf() : new Uint8Array(32));
    await prints.end(TAB, requestId);
  };

  it('issues a print request to the view and starts one print host', async () => {
    const { requestId } = await start();
    expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(hosts).toHaveLength(1);
    expect(prints.running(TAB)).toBe(true);
  });

  it('shows loading by the view\'s loaded bytes, then preparing by pages, then opening once the copy ended', async () => {
    loaded = 400;
    const { requestId } = await start();
    expect(prints.band(TAB)).toEqual({ phase: 'loading', bytesDone: 400, bytesTotal: 1000 });
    prints.pages(TAB, 1, 3);
    expect(prints.band(TAB)).toEqual({ phase: 'preparing', pagesDone: 1, pagesTotal: 3 });
    prints.pages(TAB, 3, 3);
    expect(prints.band(TAB)).toEqual({ phase: 'preparing', pagesDone: 3, pagesTotal: 3 });
    await sendCopy(requestId, 1);
    expect(prints.band(TAB)).toEqual({ phase: 'opening' });
  });

  it('pipes each chunk to the host as it arrives, holding the next until the host took the last', async () => {
    const { requestId, host } = await start();
    host.hold = true;
    let first = false;
    const writing = prints.chunk(TAB, requestId, pdf(10)).then(() => { first = true; });
    await settle();
    expect(host.sent).toEqual([{ t: 'chunk', bytes: pdf(10) }]);
    expect(first).toBe(false);
    host.release();
    await writing;
    host.hold = false;
    await prints.chunk(TAB, requestId, new Uint8Array([1, 2, 3]));
    await prints.end(TAB, requestId);
    expect(host.sent).toEqual([{ t: 'chunk', bytes: pdf(10) }, { t: 'chunk', bytes: new Uint8Array([1, 2, 3]) }, { t: 'end' }]);
  });

  it('ends once the dialog closed, with no toast for a print or a cancel in the dialog, and kills nothing it need not', async () => {
    for (const outcome of ['printed', 'cancelled'] as const) {
      const { done, requestId, host } = await start();
      await sendCopy(requestId, 2);
      host.tell({ t: 'loaded' });
      expect(prints.band(TAB)).toEqual({ phase: 'opening' });
      host.tell({ t: 'ended', outcome, reason: outcome === 'cancelled' ? 'Print job canceled' : '' });
      host.end('exit code 0');
      await expect(done).resolves.toBe(outcome);
      expect(prints.running(TAB)).toBe(false);
      expect(prints.band(TAB)).toBeUndefined();
    }
    expect(toasts).toEqual([]);
  });

  it('ends the e2e print at the host\'s load, killing the host that wrote the copy', async () => {
    printsTo = true;
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.tell({ t: 'loaded' });
    await expect(done).resolves.toBe('printed');
    expect(host.kill).toHaveBeenCalled();
  });

  it.each<[string, PrintHostToMain, string]>([
    ['no printer', { t: 'ended', outcome: 'no-printer', reason: 'Failed to enumerate printers' }, `Couldn't print ${NAME}. No printer was found on this computer.`],
    ['a failed print', { t: 'ended', outcome: 'failed', reason: 'Print job failed' }, `Couldn't print ${NAME}. The print dialog could not print it.`],
  ])('shows a danger toast for %s', async (_name, message, toast) => {
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.tell(message);
    await expect(done).resolves.toBe('failed');
    expect(toasts).toEqual([toast]);
  });

  it('fails with a toast when the host ends before it answered', async () => {
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.end('exit code 3');
    await expect(done).resolves.toBe('failed');
    expect(toasts).toEqual([`Couldn't print ${NAME}. The print process stopped.`]);
  });

  it('fails with a toast when the host cannot start, ending the view\'s request', async () => {
    startFails = true;
    const done = prints.print(TAB);
    await expect(done).resolves.toBe('failed');
    expect(cancels).toEqual(requests);
    expect(toasts).toEqual([`Couldn't print ${NAME}. The print process stopped.`]);
  });

  it.each<[string, string]>([
    ['missing-glyph', 'A filled field holds a character that can\'t be printed.'],
    ['print-forbidden', 'This PDF doesn\'t allow printing.'],
    ['save-failed', 'The PDF view could not prepare it for printing.'],
    ['not-pdf', 'The PDF view could not prepare it for printing.'],
  ])('fails on the view\'s %s with its toast, and kills the host', async (why, reason) => {
    const { done, requestId, host } = await start();
    prints.stopped(TAB, requestId, why as never);
    await expect(done).resolves.toBe('failed');
    expect(host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([`Couldn't print ${NAME}. ${reason}`]);
  });

  it('fails when the view goes while it prepares the copy', async () => {
    const { done, host } = await start();
    prints.viewGone(TAB);
    await expect(done).resolves.toBe('failed');
    expect(host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([`Couldn't print ${NAME}. The PDF view closed before it was ready to print.`]);
  });

  it('keeps the print when the view goes after the copy reached the host', async () => {
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    prints.viewGone(TAB);
    expect(prints.running(TAB)).toBe(true);
    host.tell({ t: 'ended', outcome: 'printed', reason: '' });
    await expect(done).resolves.toBe('printed');
  });

  it('fails when a remote file\'s host goes away while the view loads it', async () => {
    const { done, requestId } = await start();
    reads = false;
    prints.connectionsChanged();
    await expect(done).resolves.toBe('failed');
    expect(cancels).toEqual([requestId]);
    expect(toasts).toEqual([`Couldn't print ${NAME}. build-box went offline before the rest of ${NAME} loaded.`]);
  });

  it.each([['changed', `Couldn't print ${NAME}. It changed on disk before all of it loaded.`], ['deleted', `Couldn't print ${NAME}. It was deleted on disk before all of it loaded.`]] as const)('fails when the file is %s while the view still loads it, ending the request and the host', async (state, toast) => {
    loaded = 400;
    const { done, requestId, host } = await start();
    disk = state;
    prints.documentChanged(TAB);
    await expect(done).resolves.toBe('failed');
    expect(cancels).toEqual([requestId]);
    expect(host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([toast]);
  });

  it('goes on when the file changes once the view loaded all of it, or once the copy is being built', async () => {
    loaded = 1000;
    const whole = await start();
    disk = 'changed';
    prints.documentChanged(TAB);
    expect(prints.running(TAB)).toBe(true);
    prints.cancel(TAB);
    await whole.done;
    disk = 'current';
    loaded = 400;
    const building = await start();
    prints.pages(TAB, 1, 3);
    disk = 'changed';
    prints.documentChanged(TAB);
    expect(prints.running(TAB)).toBe(true);
    await sendCopy(building.requestId, 1);
    building.host.tell({ t: 'ended', outcome: 'printed', reason: '' });
    await expect(building.done).resolves.toBe('printed');
    expect(toasts).toEqual([]);
  });

  it('refuses a print whose file changed before the view loaded all of it, asking the view nothing and starting no host', async () => {
    loaded = 400;
    disk = 'changed';
    await expect(prints.print(TAB)).resolves.toBe('failed');
    expect(requests).toEqual([]);
    expect(hosts).toEqual([]);
    expect(toasts).toEqual([`Couldn't print ${NAME}. It changed on disk before all of it loaded.`]);
  });

  it('refuses a print whose host is already away before the view loaded all of it, asking the view nothing and starting no host', async () => {
    loaded = 400;
    reads = false;
    await expect(prints.print(TAB)).resolves.toBe('failed');
    expect(requests).toEqual([]);
    expect(hosts).toEqual([]);
    expect(toasts).toEqual([`Couldn't print ${NAME}. build-box went offline before the rest of ${NAME} loaded.`]);
  });

  it('prints with the host away once the view loaded all of it', async () => {
    loaded = 1000;
    reads = false;
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.tell({ t: 'ended', outcome: 'printed', reason: '' });
    await expect(done).resolves.toBe('printed');
  });

  it.each<[string, PrintHostToMain]>([
    ['a dialog\'s end', { t: 'ended', outcome: 'printed', reason: '' }],
    ['a load', { t: 'loaded' }],
  ])('ends a print whose host sends %s before it has the whole copy, ending the view\'s request and killing the host', async (_name, message) => {
    const { done, requestId, host } = await start();
    await prints.chunk(TAB, requestId, pdf());
    host.tell(message);
    await expect(done).resolves.toBe('failed');
    expect(cancels).toEqual([requestId]);
    expect(host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([`Couldn't print ${NAME}. The print process stopped.`]);
  });

  it('cancels with no toast in every phase: the view\'s request ends and the host dies, closing its dialog', async () => {
    const first = await start();
    prints.cancel(TAB);
    await expect(first.done).resolves.toBe('cancelled');
    expect(cancels).toEqual([first.requestId]);
    expect(first.host.kill).toHaveBeenCalled();
    const second = await start();
    await sendCopy(second.requestId, 1);
    second.host.tell({ t: 'loaded' });
    prints.cancel(TAB);
    await expect(second.done).resolves.toBe('cancelled');
    expect(second.host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('refuses a chunk or an end for a request it did not issue, or after the print ended', async () => {
    const { requestId } = await start();
    await expect(prints.chunk(TAB, '1b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f', pdf())).rejects.toThrow();
    prints.cancel(TAB);
    await expect(prints.chunk(TAB, requestId, pdf())).rejects.toThrow();
    await expect(prints.end(TAB, requestId)).rejects.toThrow();
  });

  it('takes one print per tab: a second asks the open dialog forward and starts nothing', async () => {
    const { requestId, host } = await start();
    await expect(prints.print(TAB)).resolves.toBe('running');
    expect(hosts).toHaveLength(1);
    expect(host.sent).toEqual([]);
    expect(host.bringForward).not.toHaveBeenCalled();
    await sendCopy(requestId, 1);
    host.tell({ t: 'loaded' });
    await expect(prints.print(TAB)).resolves.toBe('running');
    expect(host.bringForward).toHaveBeenCalledTimes(1);
    expect(requests).toHaveLength(1);
  });

  it('fails a tab whose view is gone before it asks, starting no host', async () => {
    viewLive = false;
    await expect(prints.print(TAB)).resolves.toBe('failed');
    expect(hosts).toEqual([]);
    expect(toasts).toEqual([`Couldn't print ${NAME}. The PDF view closed before it was ready to print.`]);
  });

  it('ends at its ceiling, counted from the copy\'s end, killing the host, with a toast', async () => {
    vi.useFakeTimers();
    const { done, requestId, host } = await start();
    // a long build of a large remote PDF is no dialog that did not answer
    vi.advanceTimersByTime(2 * PRINT_HOST_LIFETIME_MS);
    expect(prints.running(TAB)).toBe(true);
    await sendCopy(requestId, 1);
    host.tell({ t: 'loaded' });
    vi.advanceTimersByTime(PRINT_HOST_LIFETIME_MS - 1);
    expect(host.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    await expect(done).resolves.toBe('failed');
    expect(host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([`Couldn't print ${NAME}. The print dialog did not answer in time.`]);
  });

  it('kills every host when the tab closes or the app quits, with no toast', async () => {
    const one = await start();
    prints.tabClosed(TAB);
    await expect(one.done).resolves.toBe('cancelled');
    expect(one.host.kill).toHaveBeenCalled();
    const two = await start();
    prints.stopAll();
    await expect(two.done).resolves.toBe('cancelled');
    expect(two.host.kill).toHaveBeenCalled();
    expect(toasts).toEqual([]);
  });

  it('watches for the dialog from the host\'s load, which comes right before it opens the dialog, until the print ends', async () => {
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    expect(host.watchDialog).not.toHaveBeenCalled();
    host.tell({ t: 'loaded' });
    await settle();
    expect(host.watchDialog).toHaveBeenCalledTimes(1);
    expect(host.stopDialogWatch).not.toHaveBeenCalled();
    host.tell({ t: 'ended', outcome: 'printed', reason: '' });
    await expect(done).resolves.toBe('printed');
    await settle();
    expect(host.stopDialogWatch).toHaveBeenCalled();
  });

  it('watches for no dialog when the e2e hooks\' host writes the copy instead', async () => {
    printsTo = true;
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.tell({ t: 'loaded' });
    await expect(done).resolves.toBe('printed');
    await settle();
    expect(host.watchDialog).not.toHaveBeenCalled();
  });

  it.each<[string, (host: FakeHost) => void]>([
    ['the dialog fails', (host) => host.tell({ t: 'ended', outcome: 'failed', reason: 'Print job failed' })],
    ['the band\'s Cancel', () => prints.cancel(TAB)],
    ['the host\'s exit', (host) => host.end('exit code 3')],
    ['the tab\'s close', () => prints.tabClosed(TAB)],
    ['the quit', () => prints.stopAll()],
  ])('stops watching for the dialog at %s', async (_name, end) => {
    const { done, requestId, host } = await start();
    await sendCopy(requestId, 1);
    host.tell({ t: 'loaded' });
    end(host);
    await done;
    await settle();
    expect(host.watchDialog).toHaveBeenCalledTimes(1);
    expect(host.stopDialogWatch).toHaveBeenCalled();
  });

  it('publishes every phase change', async () => {
    const { requestId } = await start();
    const before = changes;
    prints.pages(TAB, 1, 2);
    await sendCopy(requestId, 1);
    expect(changes).toBeGreaterThan(before);
  });
});

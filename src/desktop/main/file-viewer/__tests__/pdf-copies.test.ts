import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));

// a temp file's write or rename that fails, as a full disk or a locked target does; hold makes a write wait for the test
const writer = vi.hoisted(() => ({ writeFails: false, commitFails: false, hold: undefined as (() => Promise<void>) | undefined }));
vi.mock('../../platform/save-file', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../platform/save-file')>();
  return {
    ...actual,
    openSaveFile: async (...args: Parameters<typeof actual.openSaveFile>) => {
      const opened = await actual.openSaveFile(...args);
      return {
        temp: opened.temp,
        write: async (bytes: Uint8Array) => {
          await writer.hold?.();
          if (writer.writeFails) throw new Error('ENOSPC: no space left on device, write');
          return opened.write(bytes);
        },
        commit: async (before?: () => Promise<void>) => {
          if (writer.commitFails) throw new Error('EPERM: operation not permitted, rename');
          return opened.commit(before);
        },
        abort: () => opened.abort(),
      };
    },
  };
});

import type { PdfFormState } from '../../../../shared/file-viewer-api';
import type { ViewerRangeRead } from '../../documents/document-service';
import type { MessageQuestion } from '../../message-dialog';
import { CopyRefused, namesSameFile, PdfCopies, type PdfCopiesDeps, type PdfCopyOutcome, type PdfCopySource } from '../pdf-copies';
import { FILE_CHUNK_BYTES } from '../viewer-page';

const TAB = 'tab-1';
const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
// lets the toast's answer run
const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
};

describe('PdfCopies', () => {
  let dir: string;
  let original: string;
  let bytes: Uint8Array;
  let form: PdfFormState;
  let host: string | undefined;
  let connected: boolean;
  let choices: Array<string | undefined>;
  let dialogs: Array<{ title: string; defaultPath: string }>;
  let questions: MessageQuestion[];
  let answers: Array<number | undefined>;
  let toasts: Array<[string, string, readonly string[]]>;
  let toastAnswer: number | undefined;
  let reads: Array<[number, number]>;
  let readFails: ViewerRangeRead | undefined;
  let requests: string[];
  let requestWaiters: Array<(requestId: string) => void>;
  let dialogWaiters: Array<() => void>;
  // the next copy request main sends the view
  const nextRequest = (): Promise<string> => new Promise((resolve) => requestWaiters.push(resolve));
  const nextDialog = (): Promise<void> => new Promise((resolve) => dialogWaiters.push(resolve));
  let cancels: string[];
  let saved: string[];
  let opened: string[];
  let joined: Array<Promise<unknown>>;
  let downloads: string | undefined;
  // a read at this offset waits for ever, as one on a lost host does, after telling the test it was reached
  let hangFrom: { readonly offset: number; readonly reached: () => void } | undefined;
  // what each read's chunks hold short of its length
  let shortBy: number;
  // a read's chunks after its first, which fail once the test says so, as a host that dropped mid-read
  let laterChunksFail: Promise<never> | undefined;
  // the view's bytes loaded so far
  let loaded: number;
  // the toast's Try Again, which the owner routes through its own refusals
  let retry: (tabId: string) => Promise<PdfCopyOutcome>;
  let retried: string[];
  // runs as a read at an offset starts, before it answers
  let beforeRead: ((offset: number) => Promise<void>) | undefined;
  let copies: PdfCopies;

  const source = (): PdfCopySource => ({ documentId: 'doc-1', name: 'lease-agreement.pdf', localPath: original, ...(host !== undefined ? { host } : {}), sizeBytes: bytes.byteLength, form });

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-copies-'));
    original = path.join(dir, 'lease-agreement.pdf');
    bytes = new Uint8Array(FILE_CHUNK_BYTES * 2 + 123);
    bytes.set(encode('%PDF-1.7'));
    for (let at = 8; at < bytes.byteLength; at++) bytes[at] = at % 251;
    await fs.writeFile(original, bytes);
    form = 'none';
    host = undefined;
    connected = true;
    choices = [];
    dialogs = [];
    questions = [];
    answers = [];
    toasts = [];
    toastAnswer = undefined;
    reads = [];
    readFails = undefined;
    requests = [];
    requestWaiters = [];
    dialogWaiters = [];
    cancels = [];
    saved = [];
    opened = [];
    joined = [];
    downloads = path.join(dir, 'Downloads');
    hangFrom = undefined;
    shortBy = 0;
    laterChunksFail = undefined;
    loaded = 64;
    retry = (tabId) => copies.save(tabId);
    retried = [];
    writer.writeFails = false;
    writer.commitFails = false;
    writer.hold = undefined;
    beforeRead = undefined;
    const deps: PdfCopiesDeps = {
      source: () => source(),
      requestFromView: (_tabId, requestId) => {
        requests.push(requestId);
        requestWaiters.shift()?.(requestId);
        return true;
      },
      cancelInView: (_tabId, requestId) => cancels.push(requestId),
      loadedBytes: () => loaded,
      readRange: async (_id, offset, length) => {
        reads.push([offset, length]);
        await beforeRead?.(offset);
        if (hangFrom?.offset === offset) {
          hangFrom.reached();
          return new Promise<never>(() => undefined);
        }
        if (readFails) return readFails;
        const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + length));
        const yielded = slice.subarray(0, slice.byteLength - shortBy);
        const failing = laterChunksFail;
        return { ok: true, size: bytes.byteLength, offset, length: slice.byteLength, chunks: (async function* () {
          yield yielded.subarray(0, 100);
          if (failing) await failing;
          yield yielded.subarray(100);
        })() };
      },
      reads: () => connected,
      chooseFile: async (options) => {
        dialogs.push({ title: options.title, defaultPath: options.defaultPath });
        dialogWaiters.shift()?.();
        return choices.shift();
      },
      ask: async (question) => {
        questions.push(question);
        return answers.shift();
      },
      notify: async (severity, message, actions) => {
        toasts.push([severity, message, actions]);
        return toastAnswer;
      },
      openCopy: async (filePath) => {
        opened.push(filePath);
      },
      reveal: async () => undefined,
      downloadsDir: () => downloads,
      joinQuit: (work) => joined.push(work),
      saved: (tabId) => saved.push(tabId),
      retry: (tabId) => {
        retried.push(tabId);
        return retry(tabId);
      },
      changed: () => undefined,
      t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])),
      platform: process.platform,
      log: () => undefined,
    };
    copies = new PdfCopies(deps);
  });

  afterEach(async () => {
    copies.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  });

  const entries = async (): Promise<string[]> => (await fs.readdir(dir)).sort();

  it('streams a plain copy from the file in bounded reads into a temp file, renames it, and toasts Open and Show in Folder', async () => {
    const target = path.join(dir, 'lease-agreement copy.pdf');
    choices = [target];
    toastAnswer = 0;
    expect(await copies.save(TAB)).toBe('saved');
    expect(dialogs).toEqual([{ title: 'Save a Copy of lease-agreement.pdf', defaultPath: target }]);
    expect(reads.every(([, length]) => length <= FILE_CHUNK_BYTES)).toBe(true);
    expect(reads.map(([offset]) => offset)).toEqual([0, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2]);
    expect(Buffer.compare(await fs.readFile(target), Buffer.from(bytes))).toBe(0);
    expect(await entries()).toEqual(['lease-agreement copy.pdf', 'lease-agreement.pdf']);
    expect(requests).toEqual([]);
    expect(toasts).toEqual([['info', `Saved a copy of lease-agreement.pdf to ${target}`, ['Open', 'Show in Folder']]]);
    await settle();
    expect(opened).toEqual([target]);
    expect(copies.band(TAB)).toBeUndefined();
  });

  it('writes a filled copy from the view\'s chunks, offers "(filled)" in the PDF\'s folder, and marks the fields saved', async () => {
    form = 'edited';
    const target = path.join(dir, 'lease-agreement (filled).pdf');
    choices = [target];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    await requested;
    expect(dialogs[0]!.defaultPath).toBe(target);
    expect(requests).toHaveLength(1);
    expect(copies.band(TAB)).toEqual({ kind: 'filled', phase: 'loading', bytesDone: 64, bytesTotal: bytes.byteLength });
    await copies.chunk(TAB, requests[0]!, encode('%PDF-1.7 filled '));
    expect(copies.band(TAB)).toEqual({ kind: 'filled', phase: 'writing', bytesDone: 16 });
    await copies.chunk(TAB, requests[0]!, encode('Tenant name'));
    await copies.end(TAB, requests[0]!);
    expect(await outcome).toBe('saved');
    expect(await fs.readFile(target, 'utf8')).toBe('%PDF-1.7 filled Tenant name');
    expect(saved).toEqual([TAB]);
    expect(reads).toEqual([]);
    expect(await entries()).toEqual(['lease-agreement (filled).pdf', 'lease-agreement.pdf']);
  });

  it('opens a remote PDF\'s dialog in this computer\'s Downloads folder', async () => {
    host = 'build-box';
    choices = [undefined];
    expect(await copies.save(TAB)).toBe('cancelled');
    expect(dialogs[0]!.defaultPath).toBe(path.join(dir, 'Downloads', 'lease-agreement copy.pdf'));
    expect(toasts).toEqual([]);
  });

  it('offers the bare name, so the dialog starts in its last folder, when this computer has no Downloads folder', async () => {
    host = 'build-box';
    downloads = undefined;
    choices = [undefined];
    expect(await copies.save(TAB)).toBe('cancelled');
    expect(dialogs[0]!.defaultPath).toBe('lease-agreement copy.pdf');
    expect(toasts).toEqual([]);
  });

  it('refuses the open file\'s own path, then saves at the name chosen after Choose Another Name', async () => {
    const other = path.join(dir, 'other.pdf');
    choices = [original, other];
    answers = [0];
    expect(await copies.save(TAB)).toBe('saved');
    expect(questions).toEqual([{ severity: 'warning', message: 'A copy can\'t replace the PDF it was made from.', detail: 'Choose another name.', actions: ['Choose Another Name'], defaultAction: 0 }]);
    expect(dialogs).toHaveLength(2);
    expect(Buffer.compare(await fs.readFile(original), Buffer.from(bytes))).toBe(0);
    expect(await entries()).toEqual(['lease-agreement.pdf', 'other.pdf']);
  });

  it('ends the save when the refusal is dismissed, leaving the original untouched', async () => {
    choices = [original];
    answers = [undefined];
    expect(await copies.save(TAB)).toBe('cancelled');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('removes the temp file on Cancel during a filled copy, tells the view, and keeps the fields unsaved', async () => {
    form = 'edited';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    await copies.chunk(TAB, await requested, encode('%PDF-1.7'));
    expect((await entries()).some((name) => name.endsWith('.part'))).toBe(true);
    copies.cancel(TAB);
    expect(await outcome).toBe('cancelled');
    expect(cancels).toEqual(requests);
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    expect(saved).toEqual([]);
    expect(toasts).toEqual([]);
    await expect(copies.chunk(TAB, requests[0]!, encode('more'))).rejects.toThrow();
  });

  it('removes the temp file when the view\'s bytes are refused, and toasts the failure with Try Again', async () => {
    form = 'edited';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    await copies.chunk(TAB, await requested, encode('%PDF-1.7'));
    copies.stopped(TAB, requests[0]!, 'out-of-order');
    expect(await outcome).toBe('failed');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    expect(toasts).toEqual([['error', 'Couldn\'t save a copy of lease-agreement.pdf. The PDF view could not save the filled fields.', ['Try Again']]]);
  });

  it('removes the temp file when the view goes, and when the host drops mid-load', async () => {
    form = 'edited';
    host = 'build-box';
    choices = [path.join(dir, 'a.pdf'), path.join(dir, 'b.pdf')];
    let requested = nextRequest();
    const first = copies.save(TAB);
    await requested;
    copies.viewGone(TAB);
    expect(await first).toBe('failed');
    requested = nextRequest();
    const second = copies.save(TAB);
    await requested;
    connected = false;
    copies.connectionsChanged();
    expect(await second).toBe('failed');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    expect(toasts.map(([, message]) => message)).toEqual([
      'Couldn\'t save a copy of lease-agreement.pdf. The PDF view closed before the copy was saved.',
      'Couldn\'t save a copy of lease-agreement.pdf. build-box went offline before the rest of lease-agreement.pdf loaded, so no copy was saved.',
    ]);
  });

  it('removes the temp file when a plain copy\'s read fails, and Try Again runs the save again', async () => {
    host = 'build-box';
    readFails = { ok: false, reason: 'offline' };
    choices = [path.join(dir, 'copy.pdf'), undefined];
    toastAnswer = 0;
    const again = nextDialog().then(nextDialog);
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. build-box went offline before lease-agreement.pdf was copied, so no copy was saved.');
    await again;
    expect(dialogs).toHaveLength(2);
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('never commits a plain copy shorter than the file, when a read\'s chunks end early', async () => {
    shortBy = 10;
    choices = [path.join(dir, 'copy.pdf')];
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. lease-agreement.pdf changed on disk, so no copy was saved.');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('keeps a copy whose rename began when a Cancel comes, and answers saved', async () => {
    form = 'edited';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await copies.chunk(TAB, requestId, encode('%PDF-1.7'));
    const ending = copies.end(TAB, requestId);
    copies.cancel(TAB);
    await ending;
    expect(await outcome).toBe('saved');
    expect(saved).toEqual([TAB]);
    expect(await entries()).toEqual(['copy.pdf', 'lease-agreement.pdf']);
  });

  it('goes on with a filled copy whose page is sending its bytes when the host drops', async () => {
    form = 'edited';
    host = 'build-box';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await copies.chunk(TAB, requestId, encode('%PDF-1.7'));
    connected = false;
    copies.connectionsChanged();
    await copies.end(TAB, requestId);
    expect(await outcome).toBe('saved');
  });

  it('joins each copy to the quit, and stopAll ends it with its temp file gone', async () => {
    form = 'edited';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await copies.chunk(TAB, requestId, encode('%PDF-1.7'));
    expect(joined).toEqual([outcome]);
    expect(copies.current(TAB)).toBe(outcome);
    copies.stopAll();
    await Promise.all(joined);
    expect(await outcome).toBe('cancelled');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    expect(toasts).toEqual([]);
  });

  it('fails a plain copy at once when its host drops while a read waits on it, removing the temp file', async () => {
    host = 'build-box';
    const target = path.join(dir, 'copy.pdf');
    choices = [target];
    // the second window's read waits on a host that never answers again
    const readWaits = new Promise<void>((resolve) => { hangFrom = { offset: FILE_CHUNK_BYTES, reached: resolve }; });
    const outcome = copies.save(TAB);
    await readWaits;
    connected = false;
    copies.connectionsChanged();
    expect(await outcome).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. build-box went offline before lease-agreement.pdf was copied, so no copy was saved.');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('runs one copy at a time per tab', async () => {
    choices = [undefined];
    const first = copies.save(TAB);
    await expect(copies.save(TAB)).rejects.toThrow('already being saved');
    await first;
  });

  it('takes no chunk for a request id it did not issue', async () => {
    form = 'edited';
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    await requested;
    await expect(copies.chunk(TAB, '1b9c2f4e-6a1d-4c3b-9e8f-7a6b5c4d3e2f', encode('%PDF-'))).rejects.toThrow();
    copies.cancel(TAB);
    await outcome;
  });

  it('routes Try Again through the owner, whose refusal (a print started meanwhile) shows its text and starts nothing', async () => {
    host = 'build-box';
    readFails = { ok: false, reason: 'offline' };
    choices = [path.join(dir, 'copy.pdf')];
    toastAnswer = 0;
    retry = () => Promise.reject(new CopyRefused('The PDF is being printed', 'It is being printed. Try again once the print ends.'));
    expect(await copies.save(TAB)).toBe('failed');
    await settle();
    expect(retried).toEqual([TAB]);
    expect(dialogs).toHaveLength(1);
    expect(toasts.at(-1)).toEqual(['error', 'Couldn\'t save a copy of lease-agreement.pdf. It is being printed. Try again once the print ends.', []]);
  });

  const unchanged = async (): Promise<void> => {
    expect(Buffer.compare(await fs.readFile(original), Buffer.from(bytes))).toBe(0);
  };

  it('fails a plain copy whose write fails, removing the temp file and leaving the original as it was', async () => {
    writer.writeFails = true;
    choices = [path.join(dir, 'copy.pdf')];
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts).toEqual([['error', 'Couldn\'t save a copy of lease-agreement.pdf. The copy could not be written: ENOSPC: no space left on device, write', ['Try Again']]]);
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    await unchanged();
  });

  it('fails a filled copy whose write fails, ending the view\'s request and removing the temp file', async () => {
    form = 'edited';
    writer.writeFails = true;
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await expect(copies.chunk(TAB, requestId, encode('%PDF-1.7'))).rejects.toThrow();
    expect(await outcome).toBe('failed');
    expect(cancels).toEqual([requestId]);
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. The copy could not be written: ENOSPC: no space left on device, write');
    expect(saved).toEqual([]);
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('fails a filled copy whose rename fails at its end, removing the temp file and keeping the fields unsaved', async () => {
    form = 'edited';
    writer.commitFails = true;
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await copies.chunk(TAB, requestId, encode('%PDF-1.7'));
    await expect(copies.end(TAB, requestId)).rejects.toThrow('EPERM');
    expect(await outcome).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. The copy could not be written: EPERM: operation not permitted, rename');
    expect(saved).toEqual([]);
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('fails a plain copy whose rename fails, removing the temp file and leaving the original as it was', async () => {
    writer.commitFails = true;
    choices = [path.join(dir, 'copy.pdf')];
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. The copy could not be written: EPERM: operation not permitted, rename');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    await unchanged();
  });

  it('fails when the same-file check cannot stat the chosen path, creating nothing', async () => {
    const stat = vi.spyOn(fs, 'stat').mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied, stat'), { code: 'EACCES' }));
    try {
      choices = [path.join(dir, 'copy.pdf')];
      expect(await copies.save(TAB)).toBe('failed');
    } finally {
      stat.mockRestore();
    }
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. The copy could not be written: EACCES: permission denied, stat');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
    await unchanged();
  });

  it('reads no more of a plain copy stopped during a write, so a read failing later reaches no one', async () => {
    const rejections: unknown[] = [];
    const unhandled = (reason: unknown): void => void rejections.push(reason);
    process.on('unhandledRejection', unhandled);
    try {
      let failRead!: (err: Error) => void;
      const failing = new Promise<never>((_resolve, reject) => { failRead = reject; });
      failing.catch(() => undefined);
      laterChunksFail = failing;
      let release!: () => void;
      const released = new Promise<void>((resolve) => { release = resolve; });
      const writing = new Promise<void>((resolve) => { writer.hold = () => { resolve(); return released; }; });
      choices = [path.join(dir, 'copy.pdf')];
      const outcome = copies.save(TAB);
      await writing;
      writer.hold = undefined;
      copies.cancel(TAB);
      release();
      expect(await outcome).toBe('cancelled');
      failRead(new Error('the host went away'));
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
      expect(rejections).toEqual([]);
      expect(await entries()).toEqual(['lease-agreement.pdf']);
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('checks again just before the rename, so the original moved onto the chosen name meanwhile is never replaced', async () => {
    const target = path.join(dir, 'copy.pdf');
    choices = [target];
    beforeRead = async (offset) => {
      if (offset === FILE_CHUNK_BYTES * 2) await fs.rename(original, target);
    };
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. A copy can\'t replace the PDF it was made from.');
    expect(await entries()).toEqual(['copy.pdf']);
    expect(Buffer.compare(await fs.readFile(target), Buffer.from(bytes))).toBe(0);
  });

  it('fails a filled copy at once when its host is already away and the view has not loaded the whole file', async () => {
    form = 'edited';
    host = 'build-box';
    connected = false;
    choices = [path.join(dir, 'copy.pdf')];
    expect(await copies.save(TAB)).toBe('failed');
    expect(requests).toEqual([]);
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. build-box went offline before the rest of lease-agreement.pdf loaded, so no copy was saved.');
    expect(await entries()).toEqual(['lease-agreement.pdf']);
  });

  it('asks a filled copy of the view while the host is away once the view loaded the whole file', async () => {
    form = 'edited';
    host = 'build-box';
    connected = false;
    loaded = bytes.byteLength;
    choices = [path.join(dir, 'copy.pdf')];
    const requested = nextRequest();
    const outcome = copies.save(TAB);
    const requestId = await requested;
    await copies.chunk(TAB, requestId, encode('%PDF-1.7'));
    await copies.end(TAB, requestId);
    expect(await outcome).toBe('saved');
  });

  it('refuses a path in a session store, writing nothing there, and says why', async () => {
    const sessions = path.join(dir, '.damocles', 'pi', 'agent', 'sessions');
    await fs.mkdir(sessions, { recursive: true });
    choices = [path.join(sessions, 'copy.pdf')];
    expect(await copies.save(TAB)).toBe('failed');
    expect(toasts[0]![1]).toBe('Couldn\'t save a copy of lease-agreement.pdf. It is a Damocles chat file, which only the Damocles engine that owns it saves.');
    expect(await fs.readdir(sessions)).toEqual([]);
  });
});

describe('namesSameFile', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'same-file-'));
    await fs.writeFile(path.join(dir, 'Lease.pdf'), 'x');
  });

  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it('matches the same path written another way, and a hard link to the file', async () => {
    const file = path.join(dir, 'Lease.pdf');
    expect(await namesSameFile(path.join(dir, 'sub', '..', 'Lease.pdf'), file, process.platform)).toBe(true);
    await fs.link(file, path.join(dir, 'linked.pdf'));
    expect(await namesSameFile(path.join(dir, 'linked.pdf'), file, process.platform)).toBe(true);
  });

  it('matches another case of the path on Windows, and only there by name', async () => {
    expect(await namesSameFile('C:\\Users\\A\\LEASE.PDF', 'c:\\users\\a\\lease.pdf', 'win32')).toBe(true);
    expect(await namesSameFile('/home/a/LEASE.PDF', '/home/a/lease.pdf', 'linux')).toBe(false);
  });

  it('reads a Windows path into a WSL distro\'s drive mount as that drive\'s path', async () => {
    expect(await namesSameFile('\\\\wsl$\\Ubuntu\\mnt\\c\\Users\\A\\LEASE.PDF', 'C:\\Users\\A\\lease.pdf', 'win32')).toBe(true);
    expect(await namesSameFile('C:\\Users\\A\\lease.pdf', '\\\\wsl.localhost\\Ubuntu\\mnt\\c\\Users\\A\\lease.pdf', 'win32')).toBe(true);
  });

  it.runIf(process.platform === 'win32')('compares a new name in a WSL drive mount by its drive path, never statting the share', async () => {
    const drive = /^([A-Za-z]):\\(.*)$/.exec(dir)!;
    const throughWsl = `\\\\wsl.localhost\\NoSuchDistro\\mnt\\${drive[1]!.toLowerCase()}\\${drive[2]!}`;
    expect(await namesSameFile(path.join(dir, 'new.pdf'), `${throughWsl}\\Lease.pdf`, 'win32')).toBe(false);
    expect(await namesSameFile(`${throughWsl}\\new.pdf`, path.join(dir, 'Lease.pdf'), 'win32')).toBe(false);
  });

  it('never matches a path that names no file yet, nor another file', async () => {
    await fs.writeFile(path.join(dir, 'other.pdf'), 'y');
    expect(await namesSameFile(path.join(dir, 'new.pdf'), path.join(dir, 'Lease.pdf'), process.platform)).toBe(false);
    expect(await namesSameFile(path.join(dir, 'other.pdf'), path.join(dir, 'Lease.pdf'), process.platform)).toBe(false);
  });
});

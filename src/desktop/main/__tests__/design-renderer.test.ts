import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, protocol: {} }));

import { MAX_CONSOLE_ERRORS } from '../../../shared/design-render';
import { channelSend, failedAnswer, pageConsole, pageOpAnswer } from '../design/design-renderer';
import { MAX_FULL_SHOT_BYTES, MAX_PDF_BYTES, MAX_SCREENSHOT_BYTES, MAX_TEXT_CHARS, parseRendererMessage, RenderRefused } from '../design/design-renderer-protocol';
import type { RunnerPage } from '../design/design-runner';
import { reportFailures } from '../process-failures';

describe('the design renderer process', () => {
  it('forwards at most MAX_CONSOLE_ERRORS console errors a page, so a page logging in a loop sends main no more', () => {
    const sent: unknown[] = [];
    const first = pageConsole(1, (message) => sent.push(message));
    const second = pageConsole(2, (message) => sent.push(message));
    for (let index = 0; index < 500; index++) first(`error ${index}`);
    second('TypeError: x');
    expect(sent).toHaveLength(MAX_CONSOLE_ERRORS + 1);
    expect(sent.at(-1)).toEqual({ t: 'console', page: 2, text: 'TypeError: x' });
  });

  it('sends nothing once its channel is disconnected', () => {
    const send = vi.fn();
    channelSend({ send, connected: false })({ t: 'ready' });
    expect(send).not.toHaveBeenCalled();
    channelSend({ send, connected: true })({ t: 'ready' });
    expect(send).toHaveBeenCalledWith({ t: 'ready' });
  });

  it('logs an uncaught exception and exits instead of showing Electron\'s dialog, and logs a rejection', () => {
    const target = new EventEmitter();
    const lines: string[] = [];
    const exit = vi.fn();
    reportFailures(target as unknown as NodeJS.Process, 'design-renderer', (line) => lines.push(line), exit);
    target.emit('uncaughtException', new Error('boom'));
    expect(exit).toHaveBeenCalledWith(1);
    target.emit('unhandledRejection', new Error('late'));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(lines.some((line) => line.startsWith('[design-renderer] uncaught exception') && line.includes('boom'))).toBe(true);
    expect(lines.some((line) => line.startsWith('[design-renderer] unhandled rejection') && line.includes('late'))).toBe(true);
  });

  it('refuses a PDF or capture past its bound itself, since main ends a renderer that answers one', async () => {
    const pdf = new Uint8Array(MAX_PDF_BYTES + 1);
    const shot = new Uint8Array(MAX_SCREENSHOT_BYTES + 1);
    const page = { pdf: async () => pdf, screenshot: async () => shot } as unknown as RunnerPage;
    // the outcome as text, so a failure never prints megabytes
    const outcome = (answer: Promise<unknown>): Promise<string> => answer.then(() => 'answered', (err: Error) => err.message);
    expect(await outcome(pageOpAnswer(page, 'pdf', []))).toBe('The PDF is larger than 64 MiB');
    expect(await outcome(pageOpAnswer(page, 'screenshot', [390, 800, 1]))).toBe('The capture is larger than 32 MiB');
    const fits = { pdf: async () => pdf.subarray(1), screenshot: async () => shot.subarray(1) } as unknown as RunnerPage;
    expect((await pageOpAnswer(fits, 'pdf', []) as Uint8Array).byteLength).toBe(MAX_PDF_BYTES);
    expect((await pageOpAnswer(fits, 'screenshot', [390, 800, 1]) as Uint8Array).byteLength).toBe(MAX_SCREENSHOT_BYTES);
  });

  it("hands an export page's PDF size to the page and names the page limit when its print passes the bound", async () => {
    const sizes: unknown[] = [];
    const page = { pdf: async (size: unknown) => {
      sizes.push(size);
      return new Uint8Array(size === undefined ? 8 : MAX_PDF_BYTES + 1);
    } } as unknown as RunnerPage;
    expect((await pageOpAnswer(page, 'pdf', []) as Uint8Array).byteLength).toBe(8);
    await expect(pageOpAnswer(page, 'pdf', [{ width: 390, height: 16_384 }])).rejects.toEqual(new RenderRefused('pdfTooLarge'));
    expect(sizes).toEqual([undefined, { width: 390, height: 16_384 }]);
  });

  it('hands the full-height shot to the page and refuses one past its bound itself, naming the limit', async () => {
    const shot = new Uint8Array(MAX_FULL_SHOT_BYTES + 1);
    const fullShot = vi.fn(async () => shot);
    const outcome = (answer: Promise<unknown>): Promise<string> => answer.then(() => 'answered', (err: Error) => err.message);
    expect(await outcome(pageOpAnswer({ fullShot } as unknown as RunnerPage, 'fullShot', [2560, 16_384]))).toBe(new RenderRefused('fullShotTooLarge').message);
    await expect(pageOpAnswer({ fullShot } as unknown as RunnerPage, 'fullShot', [2560, 16_384])).rejects.toBeInstanceOf(RenderRefused);
    expect(fullShot).toHaveBeenCalledWith(2560, 16_384);
    const fits = { fullShot: async () => shot.subarray(1) } as unknown as RunnerPage;
    expect((await pageOpAnswer(fits, 'fullShot', [2560, 16_384]) as Uint8Array).byteLength).toBe(MAX_FULL_SHOT_BYTES);
  });

  it('answers its own refusal with a typed code main parses, and any other failure as text alone', () => {
    const refused = failedAnswer(4, new RenderRefused('pdfTooLarge'));
    expect(refused).toEqual({ t: 'done', id: 4, ok: false, error: 'The PDF is larger than 64 MiB', refusal: 'pdfTooLarge' });
    expect(parseRendererMessage(refused)).toEqual(refused);
    const failed = failedAnswer(5, new Error('x'.repeat(MAX_TEXT_CHARS + 1)));
    expect(failed).toEqual({ t: 'done', id: 5, ok: false, error: 'x'.repeat(MAX_TEXT_CHARS) });
    expect(parseRendererMessage(failed)).toEqual(failed);
    expect(parseRendererMessage({ ...refused, refusal: 'toString' })).toBeUndefined();
  });

  it("hands the sweep op to the page's sweep, one call for every width", async () => {
    const sweep = vi.fn(async () => [[320, 320, 320]]);
    expect(await pageOpAnswer({ sweep } as unknown as RunnerPage, 'sweep', [[320, 328], 900])).toEqual([[320, 320, 320]]);
    expect(sweep).toHaveBeenCalledWith([320, 328], 900);
  });
});

import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: {}, BrowserWindow: class {}, protocol: {} }));

import { MAX_CONSOLE_ERRORS } from '../../../shared/design-render';
import { channelSend, pageConsole, pageOpAnswer, reportFailures } from '../design/design-renderer';
import { MAX_PDF_BYTES, MAX_SCREENSHOT_BYTES } from '../design/design-renderer-protocol';
import type { RunnerPage } from '../design/design-runner';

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
    reportFailures(target as unknown as NodeJS.Process, (line) => lines.push(line), exit);
    target.emit('uncaughtException', new Error('boom'));
    expect(exit).toHaveBeenCalledWith(1);
    target.emit('unhandledRejection', new Error('late'));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(lines.some((line) => line.includes('uncaught exception') && line.includes('boom'))).toBe(true);
    expect(lines.some((line) => line.includes('unhandled rejection') && line.includes('late'))).toBe(true);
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

  it("hands the sweep op to the page's sweep, one call for every width", async () => {
    const sweep = vi.fn(async () => [[320, 320, 320]]);
    expect(await pageOpAnswer({ sweep } as unknown as RunnerPage, 'sweep', [[320, 328], 900])).toEqual([[320, 320, 320]]);
    expect(sweep).toHaveBeenCalledWith([320, 328], 900);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', async () => (await import('./fake-overlay-electron')).fakeOverlayElectron());

import { MAX_HOST_NAME_LENGTH, MAX_OVERLAY_ITEMS, MAX_OVERLAY_LABEL_LENGTH, MAX_OVERLAY_TEXT_LENGTH, OVERLAY_CHANNELS, type OverlayAnswer, type QuitPdfRow } from '../../preload/overlay-channels';
import type { MessageQuestion } from '../message-dialog';
import { OverlayHost, parseOverlayAnswer, parseQuitPdfsRequest, quitPdfsChoice } from '../overlay';
import { OVERLAY_PAGE_URL } from '../protocol';
import { askFilledPdfs } from '../quit-pdfs';
import { fakeOverlayWindow, type FakeOverlayView } from './fake-overlay-electron';

const IN_FOLDER: QuitPdfRow = { name: 'lease.pdf', where: { kind: 'folder', path: 'C:/work/docs' } };
const ON_HOST: QuitPdfRow = { name: 'form.pdf', where: { kind: 'host', host: 'prod-1' } };

describe('quitPdfs request', () => {
  it('takes rows in a folder or on a host within the bounds, and nothing else', () => {
    expect(parseQuitPdfsRequest([IN_FOLDER, ON_HOST])).toEqual({ kind: 'quitPdfs', pdfs: [IN_FOLDER, ON_HOST] });
    expect(parseQuitPdfsRequest(Array.from({ length: MAX_OVERLAY_ITEMS }, () => IN_FOLDER))).toBeDefined();
    expect(parseQuitPdfsRequest([])).toBeUndefined();
    expect(parseQuitPdfsRequest(Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, () => IN_FOLDER))).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, extra: 1 }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, where: { ...IN_FOLDER.where, extra: 1 } }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, where: { kind: 'url', path: 'C:/work/docs' } }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, where: { kind: 'folder', host: 'prod-1' } }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, name: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH) }])).toBeDefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, name: 'x'.repeat(MAX_OVERLAY_LABEL_LENGTH + 1) }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...IN_FOLDER, where: { kind: 'folder', path: 'x'.repeat(MAX_OVERLAY_TEXT_LENGTH + 1) } }])).toBeUndefined();
    expect(parseQuitPdfsRequest([{ ...ON_HOST, where: { kind: 'host', host: 'x'.repeat(MAX_HOST_NAME_LENGTH * 2) } }])).toBeDefined();
    expect(parseQuitPdfsRequest([{ ...ON_HOST, where: { kind: 'host', host: 'x'.repeat(MAX_HOST_NAME_LENGTH * 2 + 1) } }])).toBeUndefined();
  });

  it('answers cancel, discard or save with no other field; dismissed is cancel', () => {
    const request = parseQuitPdfsRequest([IN_FOLDER])!;
    expect(parseOverlayAnswer({ kind: 'quitPdfs', choice: 'save' }, request)).toEqual({ kind: 'quitPdfs', choice: 'save' });
    expect(parseOverlayAnswer({ kind: 'quitPdfs', choice: 'discard' }, request)).toEqual({ kind: 'quitPdfs', choice: 'discard' });
    expect(parseOverlayAnswer({ kind: 'quitPdfs', choice: 'cancel' }, request)).toEqual({ kind: 'quitPdfs', choice: 'cancel' });
    expect(parseOverlayAnswer({ kind: 'quitPdfs', choice: 'save', extra: 1 }, request)).toBeUndefined();
    expect(parseOverlayAnswer({ kind: 'quitPdfs', choice: 'quit' }, request)).toBeUndefined();
    expect(quitPdfsChoice({ kind: 'dismissed' })).toBe('cancel');
    expect(quitPdfsChoice({ kind: 'quitPdfs', choice: 'discard' })).toBe('discard');
  });
});

describe('quitPdfs on the overlay', () => {
  let host: OverlayHost;
  const view = (): FakeOverlayView => host.view as unknown as FakeOverlayView;
  const own = () => ({ sender: view().webContents, senderFrame: { url: OVERLAY_PAGE_URL, parent: null } });
  const lastRequestId = (): string => (view().webContents.send.mock.calls.filter(([sent]) => sent === OVERLAY_CHANNELS.request).at(-1)![1] as { requestId: string }).requestId;
  const MENU = { kind: 'menu', label: 'Actions', anchor: { x: 0, y: 0, width: 1, height: 1 }, items: [{ kind: 'item', id: 'a', label: 'A' }] } as const;

  beforeEach(() => {
    vi.useFakeTimers();
    host = new OverlayHost({
      window: fakeOverlayWindow() as never,
      preloadPath: 'preload-overlay.js',
      state: () => ({ locale: 'en', platform: 'win32' }),
      focusOutside: () => {},
      awaitActivation: () => {},
      modeChanged: () => undefined,
      popupsClosed: () => {},
      canRasterize: () => {},
      log: () => {},
    });
    host.load();
    view().webContents.emit('did-finish-load');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stacks over a popup on screen, and a popup asked for later neither dismisses it nor answers it', async () => {
    void host.request(MENU, undefined);
    const menuId = lastRequestId();
    view().webContents.ipc.emit(OVERLAY_CHANNELS.ack, own(), menuId);
    view().webContents.ipc.emit(OVERLAY_CHANNELS.shown, own(), menuId);
    const answer = host.request(parseQuitPdfsRequest([IN_FOLDER])!, undefined);
    const id = lastRequestId();
    view().webContents.ipc.emit(OVERLAY_CHANNELS.ack, own(), id);
    view().webContents.ipc.emit(OVERLAY_CHANNELS.shown, own(), id);
    expect(host.isOpen('menu')).toBe(true);
    expect(host.isOpen('quitPdfs')).toBe(true);
    const later = host.request(MENU, undefined);
    expect(host.isOpen('quitPdfs')).toBe(true);
    view().webContents.ipc.emit(OVERLAY_CHANNELS.answer, own(), id, { kind: 'quitPdfs', choice: 'discard' });
    await expect(answer).resolves.toEqual({ kind: 'quitPdfs', choice: 'discard' });
    void later;
  });
});

describe('askFilledPdfs', () => {
  const t = (message: string, ...args: Array<string | number>): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)]));

  function asker(overlay: ((request: unknown) => Promise<OverlayAnswer>) | undefined, answer: number | undefined) {
    const asked: MessageQuestion[] = [];
    const lines: string[] = [];
    const reveal = vi.fn();
    const ask = (rows: readonly QuitPdfRow[]) => askFilledPdfs(rows, { overlay, reveal, ask: async (question) => (asked.push(question), answer), t, log: (line) => lines.push(line) });
    return { ask, asked, lines, reveal };
  }

  it('asks on the overlay, showing the window first, and maps its answer', async () => {
    const overlay = vi.fn(async () => ({ kind: 'quitPdfs', choice: 'save' }) as OverlayAnswer);
    const { ask, asked, reveal } = asker(overlay, undefined);
    expect(await ask([IN_FOLDER])).toBe('save');
    expect(overlay).toHaveBeenCalledWith({ kind: 'quitPdfs', pdfs: [IN_FOLDER] });
    expect(reveal).toHaveBeenCalled();
    expect(asked).toEqual([]);
  });

  it('falls back to the message box when the rows exceed the overlay\'s bounds, naming every PDF', async () => {
    const overlay = vi.fn(async () => ({ kind: 'dismissed' }) as OverlayAnswer);
    const { ask, asked } = asker(overlay, 1);
    const rows = Array.from({ length: MAX_OVERLAY_ITEMS + 1 }, (_unused, index) => ({ ...IN_FOLDER, name: `p${index}.pdf` }));
    expect(await ask(rows)).toBe('discard');
    expect(overlay).not.toHaveBeenCalled();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ message: `Save copies of ${MAX_OVERLAY_ITEMS + 1} PDFs with filled fields?`, actions: ['Save Copies…', 'Don\'t Save'], cancelLabel: 'Cancel', defaultAction: 0 });
    expect(asked[0]!.detail).toContain(`p${MAX_OVERLAY_ITEMS}.pdf in C:/work/docs`);
  });

  it('falls back to the message box when the overlay fails, in the singular for one PDF, and its Cancel is cancel', async () => {
    const { ask, asked, lines } = asker(async () => { throw new Error('The overlay did not respond'); }, undefined);
    expect(await ask([ON_HOST])).toBe('cancel');
    expect(lines.at(-1)).toContain('The overlay did not respond');
    expect(asked).toEqual([{
      severity: 'warning',
      message: 'Save a copy of form.pdf with filled fields?',
      detail: 'The original never changes. Filled fields are lost if you don\'t save a copy.\n\nform.pdf on prod-1',
      actions: ['Save a Copy…', 'Don\'t Save'],
      cancelLabel: 'Cancel',
      defaultAction: 0,
    }]);
  });

  it('asks with the message box when no overlay exists, and Save Copies… is save', async () => {
    const { ask, asked } = asker(undefined, 0);
    expect(await ask([IN_FOLDER, ON_HOST])).toBe('save');
    expect(asked[0]!.detail).toBe('The originals never change. Filled fields are lost if you don\'t save copies.\n\nlease.pdf in C:/work/docs\nform.pdf on prod-1');
  });
});

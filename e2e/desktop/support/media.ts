import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { expect } from './fixtures';
import { REPO_ROOT } from './hermetic';
import { onMainWindow } from './shell';

// The media fixtures (fixtures/media/README.md) and what the media specs do with them: padded copies, a long WAV, and the
// isolated view reached from main, which no shell DOM query can see into.

export const VIEWER_SCHEME = 'damocles-viewer:';
export const MEDIA_FIXTURES = path.join(REPO_ROOT, 'e2e', 'desktop', 'fixtures', 'media');

export const fixture = (name: string): Buffer => fs.readFileSync(path.join(MEDIA_FIXTURES, name));

/** Whether a viewer strip's buttons, at least one, all sit wholly below its message. */
export function buttonsBelowMessage(strip: Locator): Promise<boolean> {
  return strip.evaluate((element) => {
    const bottom = element.querySelector('p')!.getBoundingClientRect().bottom;
    const buttons = [...element.querySelectorAll('button')];
    if (buttons.length === 0) throw new Error('the strip has no button');
    return buttons.every((button) => button.getBoundingClientRect().top >= bottom);
  });
}

interface Box {
  readonly type: string;
  readonly start: number;
  readonly size: number;
  readonly header: number;
}

function boxesIn(bytes: Buffer, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  for (let at = start; at < end;) {
    const small = bytes.readUInt32BE(at);
    const type = bytes.toString('latin1', at + 4, at + 8);
    const [size, header] = small === 1 ? [Number(bytes.readBigUInt64BE(at + 8)), 16] : [small === 0 ? end - at : small, 8];
    if (size < header || at + size > end) throw new Error(`a broken ${type} box at ${at}`);
    boxes.push({ type, start: at, size, header });
    at += size;
  }
  return boxes;
}

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl']);

// Moves every chunk offset of the sample tables by `shift` bytes, in place.
function shiftChunkOffsets(bytes: Buffer, box: Box, shift: number): void {
  for (const child of boxesIn(bytes, box.start + box.header, box.start + box.size)) {
    if (CONTAINERS.has(child.type)) shiftChunkOffsets(bytes, child, shift);
    if (child.type !== 'stco' && child.type !== 'co64') continue;
    const count = bytes.readUInt32BE(child.start + child.header + 4);
    const first = child.start + child.header + 8;
    for (let i = 0; i < count; i++) {
      if (child.type === 'stco') bytes.writeUInt32BE(bytes.readUInt32BE(first + i * 4) + shift, first + i * 4);
      else bytes.writeBigUInt64BE(bytes.readBigUInt64BE(first + i * 8) + BigInt(shift), first + i * 8);
    }
  }
}

/** An MP4 (moov before mdat) grown to exactly `total` bytes by a free box between them, so its samples sit past the padding. */
export function padMp4(source: Buffer, total: number): Buffer {
  const bytes = Buffer.from(source);
  const top = boxesIn(bytes, 0, bytes.length);
  const moov = top.find((box) => box.type === 'moov');
  const mdat = top.find((box) => box.type === 'mdat');
  if (!moov || !mdat || moov.start > mdat.start) throw new Error('the MP4 needs its moov box before its mdat box');
  const shift = total - bytes.length;
  if (shift < 8 || shift > 0xffff_ffff) throw new Error(`a free box cannot add ${shift} bytes`);
  shiftChunkOffsets(bytes, moov, shift);
  const free = Buffer.alloc(shift);
  free.writeUInt32BE(shift, 0);
  free.write('free', 4, 'latin1');
  return Buffer.concat([bytes.subarray(0, mdat.start), free, bytes.subarray(mdat.start)]);
}

/** `seconds` of 8 kHz, 8-bit mono PCM silence, 8000 bytes a second. */
export function wav(seconds: number): Buffer {
  const rate = 8000;
  const samples = rate * seconds;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + samples, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate, 28);
  header.writeUInt16LE(1, 32);
  header.writeUInt16LE(8, 34);
  header.write('data', 36);
  header.writeUInt32LE(samples, 40);
  return Buffer.concat([header, Buffer.alloc(samples, 128)]);
}

/** How many viewer views the window holds, and how many of them show. */
export async function viewerViews(app: ElectronApplication): Promise<{ readonly url: string; readonly visible: boolean; readonly bounds: Electron.Rectangle }[]> {
  return onMainWindow(app, ({ electron: { WebContentsView }, window }, scheme) => window.contentView.children.flatMap((view) => (view instanceof WebContentsView && view.webContents.getURL().startsWith(scheme)
    ? [{ url: view.webContents.getURL(), visible: view.getVisible(), bounds: view.getBounds() }]
    : [])), VIEWER_SCHEME);
}

/**
 * Runs `code` in the one shown viewer view as its page's own script would, once exactly one shows; `gesture` runs it as a
 * user's click would, which play(), requestFullscreen() and requestPictureInPicture() need.
 */
export async function inViewer<T>(app: ElectronApplication, code: string, gesture = false): Promise<T> {
  await expect.poll(async () => (await viewerViews(app)).filter((view) => view.visible).length, { message: 'one viewer view shows', timeout: 60_000 }).toBe(1);
  const ran = await onMainWindow(app, async ({ electron: { WebContentsView }, window }, [scheme, script, withGesture]) => {
    const view = window.contentView.children.find((child) => child instanceof WebContentsView && child.getVisible() && child.webContents.getURL().startsWith(scheme)) as Electron.WebContentsView | undefined;
    return view ? { value: await (view.webContents.executeJavaScript(script, withGesture) as Promise<T>) } : undefined;
  }, [VIEWER_SCHEME, code, gesture] as const);
  if (!ran) throw new Error('the viewer view stopped showing');
  return ran.value;
}

/** The shown viewer view as a Playwright page, for queries by role and name. */
export async function viewerPage(app: ElectronApplication): Promise<Page> {
  const visibleUrl = async (): Promise<string | undefined> => (await viewerViews(app)).find((view) => view.visible)?.url;
  await expect.poll(visibleUrl, { message: 'a viewer view shows', timeout: 60_000 }).toBeDefined();
  const url = (await visibleUrl())!;
  return app.windows().find((page) => page.url() === url) ?? app.waitForEvent('window', { predicate: (page) => page.url() === url });
}

/** Resolves with the result of a media event the page's element fires after `action` runs in it with a user gesture. */
export function mediaEvent(app: ElectronApplication, event: string, action: string, selector = 'video, audio'): Promise<unknown> {
  return inViewer(app, `(async () => {
    const media = document.querySelector(${JSON.stringify(selector)});
    const fired = new Promise((resolve) => media.addEventListener(${JSON.stringify(event)}, () => resolve(true), { once: true }));
    await (async () => { ${action} })();
    return fired;
  })()`, true);
}

/** Takes the shown video into fullscreen as its native button does, and resolves once the window entered with it. */
export async function enterVideoFullScreen(app: ElectronApplication): Promise<void> {
  await onMainWindow(app, ({ window: win }) => {
    (globalThis as unknown as { __e2eEntered: Promise<void> }).__e2eEntered = new Promise<void>((resolve) => win.once('enter-full-screen', () => resolve()));
  });
  await inViewer(app, 'document.querySelector("video").requestFullscreen()', true);
  await app.evaluate(() => (globalThis as unknown as { __e2eEntered: Promise<void> }).__e2eEntered);
}

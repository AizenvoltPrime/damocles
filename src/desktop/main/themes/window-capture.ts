// A capture of a page's own frame: the window's pages for ThemeRead's screenshot, and the theme renderer's offscreen page.
// webContents.capturePage and an offscreen 'paint' frame copy what the compositor holds then, which under software
// compositing is often from before a change the page has already drawn.

/** The part of a WebContents a capture uses. */
export interface CaptureContents {
  readonly debugger: {
    isAttached(): boolean;
    attach(protocolVersion?: string): void;
    detach(): void;
    sendCommand(method: string, params?: object): Promise<unknown>;
  };
  isDestroyed(): boolean;
}

// Chromium's Page.captureScreenshot failure when the surface copy held no image (page_handler.cc)
const NO_SURFACE_IMAGE = 'Unable to capture screenshot';

/**
 * A PNG of the page in device pixels, from a frame it presented after the call: Page.captureScreenshot from the surface forces a
 * redraw and copies once that frame was presented, so the image holds everything the page drew before the call. A copy that
 * held no image, as when the GPU process crashes during it and Chromium starts another, is taken again once `presented`
 * says the page presented a new frame; it fails as it did when `presented` answers false.
 */
export async function presentedFrame(contents: CaptureContents, presented: () => Promise<boolean>): Promise<Uint8Array> {
  try {
    return await surfaceFrame(contents);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== NO_SURFACE_IMAGE || contents.isDestroyed() || !(await presented())) throw err;
    return surfaceFrame(contents);
  }
}

async function surfaceFrame(contents: CaptureContents): Promise<Uint8Array> {
  const ours = !contents.debugger.isAttached();
  if (ours) contents.debugger.attach('1.3');
  try {
    const answer = await contents.debugger.sendCommand('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }) as { data?: unknown } | undefined;
    if (typeof answer?.data !== 'string') throw new Error('The page returned no capture');
    return new Uint8Array(Buffer.from(answer.data, 'base64'));
  } finally {
    if (ours && !contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
  }
}

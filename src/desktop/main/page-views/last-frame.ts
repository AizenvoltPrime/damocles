import { nativeImage, type Debugger, type NativeImage, type WebContents } from 'electron';
import { MAX_DESIGN_LAST_FRAME_CHARS } from '../../preload/shell-channels';

const LAST_FRAME_WIDTH = 960;
const LAST_FRAME_QUALITY = 70;

export type LastFrame = { readonly url: string } | { readonly none: string };

/**
 * What a view shows now, as a JPEG data URL at most LAST_FRAME_WIDTH px wide and MAX_DESIGN_LAST_FRAME_CHARS long, kept while
 * its host reconnects; else why none is kept. Ask it while the view still shows: a hidden view's surface may already be gone.
 */
export async function captureLastFrame(contents: Pick<WebContents, 'capturePage'>): Promise<LastFrame> {
  return lastFrameOf(await contents.capturePage());
}

export type ScreencastContents = Pick<WebContents, 'isDestroyed'> & { readonly debugger: Pick<Debugger, 'isAttached' | 'attach' | 'detach' | 'sendCommand' | 'on' | 'off'> };

/**
 * The first frame the compositor presents of a shown page after the call; undefined when none came within `ms`, as for a
 * hidden view or a busy page. A single copy (capturePage, Page.captureScreenshot) fails while the view has no presented
 * surface, as when the GPU process restarts after a crash; a screencast's first frame waits for one. Rejects when another
 * debugger holds the page or the page goes.
 */
export function presentedImage(contents: ScreencastContents, ms: number): Promise<NativeImage | undefined> {
  return new Promise((resolve, reject) => {
    contents.debugger.attach('1.3');
    let ended = false;
    // once only: a later session may hold the debugger by the time the start command settles
    const end = (settle: () => void): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      contents.debugger.off('message', onMessage);
      contents.debugger.off('detach', onDetach);
      // detaching ends the screencast
      if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
      settle();
    };
    const onMessage = (_event: unknown, method: string, params: { data?: unknown }): void => {
      if (method !== 'Page.screencastFrame') return;
      const { data } = params;
      end(typeof data === 'string' ? () => resolve(nativeImage.createFromBuffer(Buffer.from(data, 'base64'))) : () => reject(new Error('The page returned no frame')));
    };
    const onDetach = (_event: unknown, reason: string): void => end(() => reject(new Error(`The page's debugger detached: ${reason}`)));
    const timer = setTimeout(() => end(() => resolve(undefined)), ms);
    contents.debugger.on('message', onMessage);
    contents.debugger.on('detach', onDetach);
    contents.debugger.sendCommand('Page.startScreencast', { format: 'png' }).catch((err: unknown) => end(() => reject(err)));
  });
}

/** An image as captureLastFrame keeps it. */
export function lastFrameOf(image: Pick<NativeImage, 'isEmpty' | 'getSize' | 'resize' | 'toJPEG'>): LastFrame {
  const size = image.getSize();
  if (image.isEmpty() || size.width === 0 || size.height === 0) return { none: 'was empty' };
  const scaled = size.width > LAST_FRAME_WIDTH ? image.resize({ width: LAST_FRAME_WIDTH }) : image;
  const url = `data:image/jpeg;base64,${scaled.toJPEG(LAST_FRAME_QUALITY).toString('base64')}`;
  return url.length > MAX_DESIGN_LAST_FRAME_CHARS ? { none: `is ${url.length} characters, over the cap` } : { url };
}

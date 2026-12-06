import { nativeImage, type NativeImage, type WebContents } from 'electron';
import { MAX_DESIGN_LAST_FRAME_CHARS } from '../../preload/shell-channels';
import { presentedFrame, type CaptureContents } from '../themes/window-capture';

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

/**
 * A frame the page presented after the call, as captureLastFrame keeps it; none when none came within `ms`. capturePage
 * copies whatever the compositor holds, which for a view that only now shows is nothing yet; CDP forces a redraw. A hidden
 * view and a busy page present nothing, so the capture still waiting at `ms` is ended.
 */
export async function presentedLastFrame(contents: CaptureContents, ms: number): Promise<LastFrame> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  const png = await Promise.race([presentedFrame(contents), late]).finally(() => clearTimeout(timer));
  if (png === undefined) {
    if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach();
    return { none: `was not presented within ${ms} ms` };
  }
  return lastFrameOf(nativeImage.createFromBuffer(Buffer.from(png)));
}

function lastFrameOf(image: Pick<NativeImage, 'isEmpty' | 'getSize' | 'resize' | 'toJPEG'>): LastFrame {
  const size = image.getSize();
  if (image.isEmpty() || size.width === 0 || size.height === 0) return { none: 'was empty' };
  const scaled = size.width > LAST_FRAME_WIDTH ? image.resize({ width: LAST_FRAME_WIDTH }) : image;
  const url = `data:image/jpeg;base64,${scaled.toJPEG(LAST_FRAME_QUALITY).toString('base64')}`;
  return url.length > MAX_DESIGN_LAST_FRAME_CHARS ? { none: `is ${url.length} characters, over the cap` } : { url };
}

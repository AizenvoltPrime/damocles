import type { WebContents } from 'electron';
import { MAX_DESIGN_LAST_FRAME_CHARS } from '../../preload/shell-channels';

const LAST_FRAME_WIDTH = 960;
const LAST_FRAME_QUALITY = 70;

/**
 * What a view shows now, as a JPEG data URL at most LAST_FRAME_WIDTH px wide and MAX_DESIGN_LAST_FRAME_CHARS long, kept while
 * its host reconnects; else why none is kept. Ask it while the view still shows: a hidden view's surface may already be gone.
 */
export async function captureLastFrame(contents: Pick<WebContents, 'capturePage'>): Promise<{ readonly url: string } | { readonly none: string }> {
  const image = await contents.capturePage();
  const size = image.getSize();
  if (image.isEmpty() || size.width === 0 || size.height === 0) return { none: 'was empty' };
  const scaled = size.width > LAST_FRAME_WIDTH ? image.resize({ width: LAST_FRAME_WIDTH }) : image;
  const url = `data:image/jpeg;base64,${scaled.toJPEG(LAST_FRAME_QUALITY).toString('base64')}`;
  return url.length > MAX_DESIGN_LAST_FRAME_CHARS ? { none: `is ${url.length} characters, over the cap` } : { url };
}

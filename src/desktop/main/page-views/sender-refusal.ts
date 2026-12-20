// The sender check of every page view bridge: artifact pages and file viewers.
// A leaf module: tsconfig.desktop-preload.json compiles it through artifact-bridge.ts, so it reaches no facade.
import type { WebContents, WebFrameMain } from 'electron';
import { originOf } from '../security';

/** An IPC event from a page view's preload, as a bridge reads it. */
export interface PageCallEvent {
  readonly sender: WebContents;
  readonly senderFrame: Pick<WebFrameMain, 'detached' | 'processId' | 'routingId' | 'url' | 'origin'> | null;
}

/**
 * Why `event` is not a page call main accepts: the sender must be a live view of the caller's kind (`absent` names the
 * refusal when it is not), the frame its current main frame (a stale document's frame is detached or reads null; a
 * WebFrameMain wrapper's identity is not stable, its process and routing ids are), and both the committed URL's origin and
 * Chromium's security origin the view's own. Undefined when it passes.
 */
export function senderRefusal(event: PageCallEvent, view: { readonly origin: string } | undefined, absent: string): string | undefined {
  if (!view) return absent;
  const frame = event.senderFrame;
  if (frame === null || frame.detached) return 'a frame that is gone';
  const main = event.sender.mainFrame;
  if (frame.processId !== main.processId || frame.routingId !== main.routingId) return 'not its main frame';
  if (originOf(frame.url) !== view.origin || frame.origin !== view.origin) return 'another origin';
  return undefined;
}

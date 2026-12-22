import { randomBytes } from 'node:crypto';
import { WebContentsView } from 'electron';
import { leavePageOnPartKeys, type PartStep } from '../page-focus';
import { registerLockedContents } from '../security';

/** A view's origin token: 16 random bytes in lower-case hex, since Chromium lower-cases a standard scheme's host. */
export const newViewToken = (): string => randomBytes(16).toString('hex');

export interface PageViewOptions {
  // an in-memory partition whose session cancels every request off the view's scheme and has the refusing proxy (D79)
  readonly partition: string;
  // `<scheme>://<token>`, the only origin the view may navigate within (D81)
  readonly origin: string;
  readonly preload?: string;
  // Focus Next or Previous Part, from the editor part the view belongs to
  readonly focusPart: (step: PartStep) => void;
  // the page's HTML fullscreen stays inside the view; the owner takes the window to fullscreen
  readonly disableHtmlFullscreenWindowResize?: true;
}

/**
 * A hidden page view with D79's preferences, locked to its origin before its first load (D81), WebRTC limited to proxied UDP,
 * the part keys taken from its page, and a page's cancelling beforeunload never holding main's reload. The owner adds it to
 * the window and loads it.
 */
export function buildPageView(options: PageViewOptions): WebContentsView {
  const view = new WebContentsView({
    webPreferences: {
      partition: options.partition,
      ...(options.preload !== undefined ? { preload: options.preload } : {}),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      javascript: true,
      disableDialogs: true,
      devTools: false,
      spellcheck: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      // Electron focuses a WebContents when it navigates; a page loading must leave focus where it is.
      focusOnNavigation: false,
      ...(options.disableHtmlFullscreenWindowResize ? { disableHtmlFullscreenWindowResize: true } : {}),
    },
  });
  const contents = view.webContents;
  registerLockedContents(contents, options.origin);
  // WebRTC's sockets bypass webRequest and CSP; with UDP only through the session's refusing proxy, ICE reaches no host.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
  view.setBackgroundColor('#ffffff');
  view.setVisible(false);
  leavePageOnPartKeys(contents, options.focusPart);
  contents.on('will-prevent-unload', (event) => event.preventDefault());
  return view;
}

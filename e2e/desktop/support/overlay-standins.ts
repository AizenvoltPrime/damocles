import type { ElectronApplication } from '@playwright/test';
import { OVERLAY_CHANNELS, type OverlayRequest } from '../../../src/desktop/preload/overlay-channels';
import { OVERLAY_URL } from './shell';

// Stand-ins for what main holds, for specs and review captures: main's own pushes on `held` channels stop reaching the overlay page,
// whose states the test then delivers as main sends them, and a call the page makes is answered without main.

type StandInContents = Electron.WebContents & { standIn?: Electron.WebContents['send']; standInRequest?: unknown };

/** Main's own pushes on the held channels stop reaching the overlay page, once per launch; toOverlay's go through the original send. */
export async function holdMainPushes(app: ElectronApplication, held: readonly string[]): Promise<void> {
  await app.evaluate(({ webContents }, [url, channels, request]) => {
    const overlay = webContents.getAllWebContents().find((contents) => contents.getURL() === url)! as StandInContents;
    if (overlay.standIn) throw new Error('holdMainPushes already holds the channels of its first call');
    const send = overlay.send.bind(overlay);
    overlay.standIn = send;
    overlay.send = (channel: string, ...args: unknown[]) => {
      if (channel === request) overlay.standInRequest = (args[0] as { readonly request?: unknown }).request;
      if (!channels.includes(channel)) send(channel, ...args);
    };
  }, [OVERLAY_URL, held, OVERLAY_CHANNELS.request] as const);
}

/** The last popup main asked the overlay page for since holdMainPushes. */
export function lastRequest(app: ElectronApplication): Promise<OverlayRequest | undefined> {
  return app.evaluate(({ webContents }, url) => (webContents.getAllWebContents().find((contents) => contents.getURL() === url)! as StandInContents).standInRequest, OVERLAY_URL) as Promise<OverlayRequest | undefined>;
}

export async function toOverlay(app: ElectronApplication, channel: string, payload: unknown): Promise<void> {
  await app.evaluate(({ webContents }, [url, name, value]) => {
    (webContents.getAllWebContents().find((contents) => contents.getURL() === url)! as StandInContents).standIn!(name, value);
  }, [OVERLAY_URL, channel, payload] as const);
}

/** Answers a call of the overlay page as main does for a host it saved, which a stand-in host is not. */
export async function answerOverlayCall(app: ElectronApplication, channel: string, value: unknown): Promise<void> {
  await app.evaluate(({ webContents }, [url, name, result]) => {
    const overlay = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
    overlay.ipc.removeHandler(name);
    overlay.ipc.handle(name, () => ({ ok: true, value: result }));
  }, [OVERLAY_URL, channel, value] as const);
}

/** Leaves a call of the overlay page unanswered, as main does while the run it started goes on. */
export async function holdOverlayCall(app: ElectronApplication, channel: string): Promise<void> {
  await app.evaluate(({ webContents }, [url, name]) => {
    const overlay = webContents.getAllWebContents().find((contents) => contents.getURL() === url)!;
    // a reply Electron finds garbage collected rejects the page's call, so each stays reachable
    const unanswered = ((globalThis as { __e2eUnanswered?: unknown[] }).__e2eUnanswered ??= []);
    overlay.ipc.removeHandler(name);
    overlay.ipc.handle(name, () => new Promise((resolve) => unanswered.push(resolve)));
  }, [OVERLAY_URL, channel] as const);
}

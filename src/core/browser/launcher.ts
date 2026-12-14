import { existsSync, promises as fsp } from 'fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'path';
import { chromium, type BrowserContext } from 'patchright';
import { l } from '../l10n';
import { LocalizedError, type LocalizedText } from '../../shared/localized-text';
import { log } from '../logger';
import { findOnAbsolutePath } from '../executable-path';

let cachedBrowserPath: string | null = null;

async function fileExists(filePath: string): Promise<boolean> {
  return fsp.access(filePath).then(() => true, () => false);
}

/**
 * Locate a system Chrome/Edge install. Patchright's `channel:'chrome'` normally discovers the branded
 * Chrome itself, but on machines where the channel is unavailable (Chrome missing, only Edge present)
 * we fall back to an explicit `executablePath`. Kept identical to the pre-Patchright discovery order so
 * behaviour is unchanged. Returns `null` when nothing is found so the caller can rely on `channel:'chrome'`.
 */
export async function findBrowser(): Promise<string | null> {
  if (cachedBrowserPath) return cachedBrowserPath;

  if (process.platform === 'win32') {
    const env = process.env;
    const paths = [
      join(env['PROGRAMFILES'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(env['PROGRAMFILES(X86)'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(env['LOCALAPPDATA'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(env['PROGRAMFILES'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(env['PROGRAMFILES(X86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
    for (const p of paths) {
      if (await fileExists(p)) {
        cachedBrowserPath = p;
        return p;
      }
    }
  } else if (process.platform === 'darwin') {
    const paths = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
    for (const p of paths) {
      if (await fileExists(p)) {
        cachedBrowserPath = p;
        return p;
      }
    }
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium-browser', 'chromium', 'microsoft-edge-stable', 'microsoft-edge']) {
      const resolved = findOnAbsolutePath(name, process.platform, process.env);
      if (resolved) {
        cachedBrowserPath = resolved;
        return resolved;
      }
    }
  }
  return null;
}

// Children before the parent row they reference.
const DOWNLOAD_HISTORY_TABLES = ['downloads_url_chains', 'downloads_slices', 'downloads'] as const;

/**
 * Empty Chrome's download history in the profile before a launch. Chromium 152 and later crash the
 * browser on a download started under `Browser.setDownloadBehavior`, which Playwright always sends,
 * once the profile's History already holds a download row: the download bubble cache dereferences a
 * freed DownloadItem (microsoft/playwright#42506). Remove this once the Chromium fix ships.
 *
 * Damocles keeps its own download list, so the rows hold nothing it reads. Chrome keeps History locked
 * while it runs, so the zero-timeout write lock fails on a live profile and nothing is touched.
 */
export function clearDownloadHistory(userDataDir: string): void {
  const file = join(userDataDir, 'Default', 'History');
  if (!existsSync(file)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { timeout: 0 });
    db.exec('BEGIN IMMEDIATE');
    const present = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    for (const table of DOWNLOAD_HISTORY_TABLES) {
      if (present.get(table)) db.exec(`DELETE FROM ${table}`);
    }
    db.exec('COMMIT');
  } catch (err) {
    log(`[Browser] Download history left in place — ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // Closing rolls back a transaction SQLite has not already rolled back itself, so a failure never blocks the launch.
    db?.close();
  }
}

export interface LaunchBrowserOptions {
  userDataDir: string;
  headless: boolean;
  viewport: { width: number; height: number };
  deviceScaleFactor: number;
  devToolsPort: boolean;
  // a remote authority's context: every connection goes through its client-network proxy, with Chrome's loopback bypass,
  // QUIC and non-proxied WebRTC UDP off (client-network-proxy.ts); a local context has none
  network?: { server: string; args: readonly string[] };
}

// Extra flags Patchright does NOT manage that we still want. The flags Patchright's launch patch owns
// are deliberately absent: it removes --enable-automation / --disable-extensions / --disable-default-apps
// / --disable-popup-blocking / --disable-component-update and adds --disable-blink-features=AutomationControlled
// itself, so re-adding them would either be redundant or (for --enable-automation) actively harmful to
// stealth. Playwright already injects --no-first-run and --no-default-browser-check via chromiumSwitches,
// so we only add the genuinely-missing extras here.
// Chrome keeps only the last --disable-features switch, so this one carries the list Playwright's chromiumSwitches passes
// (patchright-core), which it would otherwise replace; launcher-args.test.ts fails when that list gains a feature.
const PLAYWRIGHT_DISABLED_FEATURES = [
  'AvoidUnnecessaryBeforeUnloadCheckSync',
  'BoundaryEventDispatchTracksNodeRemoval',
  'DestroyProfileOnBrowserClose',
  'DialMediaRouteProvider',
  'GlobalMediaControls',
  'HttpsUpgrades',
  'LensOverlay',
  'MediaRouter',
  'PaintHolding',
  'ThirdPartyStoragePartitioning',
  'Translate',
  'AutoDeElevate',
  'RenderDocument',
  'OptimizationHints',
  'msForceBrowserSignIn',
  'msEdgeUpdateLaunchServicesPreferredVersion',
];
const DAMOCLES_DISABLED_FEATURES = [
  // cookies keep working on strict sites
  'ThirdPartyCookiePhaseout',
  'TrackingProtection3pcd',
  'SameSiteByDefaultCookies',
  'CookiesWithoutSameSiteMustBeSecure',
  // FedCM's account chooser is browser UI the screencast never shows, so sites fall back to their popup or redirect sign-in
  'FedCm',
  'FedCmIdpSigninStatusEnabled',
  'FedCmAutoSelectedFlag',
  // Damocles tries https first, falls back to http and marks the page not secure; Chrome's HTTPS-First mode would upgrade
  // that http load again and end on a warning page the screencast never shows
  'HttpsFirstBalancedModeAutoEnable',
];

const CURATED_EXTRA_ARGS = [
  '--disable-translate',
  '--autoplay-policy=no-user-gesture-required',
  `--disable-features=${[...new Set([...PLAYWRIGHT_DISABLED_FEATURES, ...DAMOCLES_DISABLED_FEATURES])].join(',')}`,
];

/**
 * Launch system Chrome through Patchright's persistent context.
 *
 * Key decisions (see mission-brief open questions):
 *  - `channel:'chrome'` launches the branded system Chrome with NO Chromium download. `executablePath`
 *    is only supplied as a fallback when no branded Chrome/Edge is discoverable.
 *  - #4 (new headless): Playwright emits a plain `--headless` for `channel:'chrome'` + `headless:true`.
 *    On Chrome 128+ plain `--headless` already selects the new headless implementation, but to be
 *    explicit and future-proof we drop Playwright's `--headless` via `ignoreDefaultArgs` and pass
 *    `--headless=new` ourselves, forcing the new headless surface deterministically.
 *  - Off-screen window: `--window-position=-32000,-32000` parks the window far off-screen. In new
 *    headless there is no OS window (so it is a harmless no-op); in the HEADFUL path (headless:false)
 *    it prevents the focus-steal/flash, preserving the pre-Patchright behaviour.
 *  - `--remote-debugging-port=0` (only when `devToolsPort`) makes Chrome pick a free port and write it
 *    to the DevToolsActivePort file in the user-data-dir; the DevTools button reads that file.
 *    Playwright drives its own connection over a pipe, so the port coexists. The port is
 *    unauthenticated on loopback and attached to the logged-in profile, so any local process can
 *    attach and drive the browser as the user, so it stays off unless `damocles.browser.devToolsPort`
 *    enables it.
 */
export async function launchBrowserContext(opts: LaunchBrowserOptions): Promise<BrowserContext> {
  const { userDataDir, headless, viewport, deviceScaleFactor, devToolsPort, network } = opts;
  if (process.getuid?.() === 0) throw new LocalizedError(runningAsRootMessage());

  const args = [
    '--window-position=-32000,-32000',
    '--window-size=1920,1080',
    ...CURATED_EXTRA_ARGS,
    ...(network?.args ?? []),
  ];

  if (devToolsPort) {
    args.push('--remote-debugging-port=0');
  }

  // Force the new headless surface (see #4 above). Only meaningful when launching headless.
  const ignoreDefaultArgs: string[] = [];
  if (headless) {
    ignoreDefaultArgs.push('--headless');
    args.push('--headless=new');
    // Playwright's default headless args include --mute-audio, which mutes media at the process
    // level regardless of in-page volume. New headless (--headless=new) routes audio to the host,
    // so drop the flag to let videos play sound.
    ignoreDefaultArgs.push('--mute-audio');
  }

  const executablePath = await findBrowser();
  if (!executablePath) {
    log('[Browser] No branded Chrome/Edge discovered — relying on Patchright channel:chrome resolution');
  }

  clearDownloadHistory(userDataDir);
  try {
    return await chromium.launchPersistentContext(userDataDir, {
      channel: 'chrome',
      // Playwright defaults this to false and adds --no-sandbox, which would render untrusted pages in the
      // user's logged-in profile without Chromium's sandbox.
      chromiumSandbox: true,
      headless,
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor,
      acceptDownloads: true,
      args,
      ...(network ? { proxy: { server: network.server } } : {}),
      ...(ignoreDefaultArgs.length > 0 ? { ignoreDefaultArgs } : {}),
      ...(executablePath ? { executablePath } : {}),
    });
  } catch (err) {
    const sandboxMessage = sandboxFailureMessage(err instanceof Error ? err.message : String(err));
    if (sandboxMessage) {
      log(`[Browser] Chromium could not start its sandbox — ${err instanceof Error ? err.message : String(err)}`);
      throw new LocalizedError(sandboxMessage, { cause: err });
    }
    if (!network) throw err;
    // Patchright's launch error quotes Chrome's command line and its logs, which name this computer's paths (the profile,
    // the executable); a remote context's error reaches the target, so only this log keeps them
    log(`[Browser] Chromium could not start for a remote host — ${err instanceof Error ? err.message : String(err)}`);
    throw new LocalizedError(l('The browser could not start on the computer that shows this chat. Damocles\' log there has the details.'), { cause: err });
  }
}

// Chromium's sandbox stays on, so these launches fail; the messages say how to fix the environment instead.
function runningAsRootMessage(): LocalizedText {
  return l('The browser cannot start while Damocles runs as root, because Chromium refuses to run as root with its sandbox on. Run Damocles as a normal user; in a container, run it as a non-root user.');
}

function sandboxFailureMessage(launchError: string): LocalizedText | null {
  if (/Running as root without --no-sandbox/i.test(launchError)) return runningAsRootMessage();
  if (/No usable sandbox/i.test(launchError)) {
    return l("The browser cannot start because Chromium found no usable sandbox on this system. Enable unprivileged user namespaces, or install your distribution's Chrome or Chromium package, which sets up the chrome-sandbox helper or the AppArmor profile it needs.");
  }
  return null;
}

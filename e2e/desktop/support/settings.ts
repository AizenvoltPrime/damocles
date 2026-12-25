import { expect, type ElectronApplication, type Locator, type Page } from '@playwright/test';
import type { SettingsSectionId } from '../../../src/shared/settings-sections';
import type { OverlaySettingsAttached } from '../../../src/desktop/preload/overlay-channels';
import { writeUserSettings, type HermeticHome } from './hermetic';
import { readyOverlay } from './overlay';
import { onMainWindow, OVERLAY_URL, overlayPage, shellPage } from './shell';

export const settingsModal = (overlay: Page): Locator => overlay.getByTestId('settings-modal');
export const settingsRow = (overlay: Page, id: string): Locator => overlay.getByTestId(`settings-row-${id}`);
export const settingsNav = (overlay: Page, section: SettingsSectionId): Locator => overlay.getByTestId(`settings-nav-${section}`);

/**
 * Opens the desktop settings modal from the title-bar gear, as a user does, and returns the overlay page that draws it.
 * With `section`, the nav then opens that section.
 */
export async function openSettingsModal(app: ElectronApplication, section?: SettingsSectionId): Promise<Page> {
  const shell = await shellPage(app);
  await shell.getByTestId('open-settings').click();
  const overlay = await overlayPage(app);
  await expect(settingsModal(overlay)).toBeVisible();
  if (section) {
    await settingsNav(overlay, section).click();
    // a narrow modal replaces its nav with the section's page and a Back button
    const selected = settingsNav(overlay, section).and(overlay.locator('[aria-selected="true"]'));
    await expect(selected.or(settingsModal(overlay).getByRole('button', { name: 'Back to all settings', exact: true }))).toBeVisible();
  }
  return overlay;
}

/** A built-in account's sub-page, opened from its row's action, and its "Sign-in and key" group shown. */
export interface BuiltinAccountPage {
  page: Locator;
  /** The sign-in and key panel. */
  panel: Locator;
  /** The account's status line in the page header. */
  status: Locator;
}

/** `action`: the row button's name; without one, the button that opens the account's page, whatever it is labelled. */
export async function openBuiltinAccount(overlay: Page, account: string, action?: RegExp): Promise<BuiltinAccountPage> {
  const row = settingsRow(overlay, `account-${account}`);
  await (action === undefined ? row.locator(`[data-opener="builtin:${account}"]`) : row.getByRole('button', { name: action }).first()).click();
  const panel = overlay.getByTestId(`builtin-auth-${account}`);
  const toggle = panel.getByTestId('builtin-auth-toggle');
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const page = overlay.getByTestId('accounts-sub-page');
  return { page, panel, status: page.getByTestId('builtin-provider-status') };
}

/** Back from a sub-page to the Models & accounts list. */
export async function backToAccounts(overlay: Page): Promise<void> {
  await overlay.getByTestId('accounts-sub-page-back').click();
  await expect(overlay.getByTestId('accounts-sub-page')).toHaveCount(0);
}

/**
 * Waits on the Accounts page until core has answered the modal's state request. The modal starts from reset stores whose
 * defaults look like real answers; core posts the Memory judge status after the settings and every account's status, and
 * only that post fills TypeSafe's judge line. Leaves the provider list shown.
 */
export async function waitForSettingsState(overlay: Page): Promise<void> {
  await openBuiltinAccount(overlay, 'typesafe');
  await expect(overlay.getByTestId('memory-judge')).toBeVisible();
  await backToAccounts(overlay);
  await expect(overlay.getByTestId('memory-judge')).toHaveCount(0);
}

type AttachmentGlobals = typeof window & { __e2eSettingsAttached?: OverlaySettingsAttached[] };

/** Records, from now on, every re-attach main pushes to the open modal; settingsAttachments reads them. */
export async function recordSettingsAttachments(overlay: Page): Promise<void> {
  await overlay.evaluate(() => {
    const globals = window as AttachmentGlobals;
    if (globals.__e2eSettingsAttached) return;
    const seen: OverlaySettingsAttached[] = [];
    globals.__e2eSettingsAttached = seen;
    window.damoclesOverlay!.onSettingsAttached((attached) => seen.push(attached));
  });
}

export const settingsAttachments = (overlay: Page): Promise<OverlaySettingsAttached[]> => overlay.evaluate(() => (window as AttachmentGlobals).__e2eSettingsAttached ?? []);

/** Marks the element, so a later check tells the same element from a remounted copy. */
export const markElement = (element: Locator): Promise<void> => element.evaluate((node) => node.setAttribute('data-e2e-kept', ''));

/** Closes the modal with its close button and waits until the exit has played and the modal is gone. */
export async function closeSettingsModal(overlay: Page): Promise<void> {
  await overlay.getByRole('button', { name: 'Close (Esc)' }).first().click();
  await expect(settingsModal(overlay)).toHaveCount(0);
}

/** Chooses `option` in a segmented control inside `row`. */
export async function chooseSegment(row: Locator, option: string): Promise<void> {
  await row.getByRole('button', { name: option, exact: true }).click();
  await expect(row.getByRole('button', { name: option, exact: true })).toHaveAttribute('aria-pressed', 'true');
}

/** Main's value of the damocles.desktop.* setting `key`, as its settings service reads it now. */
export async function desktopSetting(app: ElectronApplication, key: string): Promise<unknown> {
  const overlay = await readyOverlay(app);
  return overlay.evaluate(async (name) => (await window.damoclesOverlay!.getPrefs()).values[name], key);
}

/** Merges `values` (damocles.desktop.* keys) into the user settings file and resolves once main reads each of them. */
export async function applyUserSettings(app: ElectronApplication, h: HermeticHome, values: Record<string, unknown>): Promise<void> {
  writeUserSettings(h, values);
  for (const [key, value] of Object.entries(values)) await expect.poll(() => desktopSetting(app, key), key).toEqual(value);
}

// A content size every CI runner shows as asked. A launch fits its window to the screen, which is 1024x768 on the macOS and
// Windows runners, and macOS also clamps a window taller than its screen (about 677 px of content there).
export const PORTABLE_CONTENT_SIZE = { width: 1280, height: 640 } as const;

/**
 * Sets the window's content area, the size every view lays out in, and resolves once the shell page and a shown overlay
 * lay out at the size the window took: setContentSize returns before any renderer has it, and the OS may clamp it.
 */
export async function setContentSize(app: ElectronApplication, width: number, height: number): Promise<void> {
  await onMainWindow(app, ({ window: win }, [w, h]) => {
    if (win.isMaximized()) win.unmaximize();
    win.setContentSize(w, h);
  }, [width, height] as const);
  await expect.poll(() => onMainWindow(app, async ({ window: win }, overlayUrl) => {
    const [contentWidth, contentHeight] = win.getContentSize() as [number, number];
    // Both fill the content area; a hidden overlay keeps the bounds it last had.
    const overlay = (win.contentView.children as Electron.WebContentsView[]).find((view) => view.webContents?.getURL() === overlayUrl && view.getVisible());
    const pages = [win.webContents, ...(overlay ? [overlay.webContents] : [])];
    const behind = await Promise.all(pages.map(async (contents) => {
      const zoom = contents.getZoomFactor();
      const [innerWidth, innerHeight] = await contents.executeJavaScript('[innerWidth, innerHeight]') as [number, number];
      const laidOut = Math.abs(innerWidth - contentWidth / zoom) < 1 && Math.abs(innerHeight - contentHeight / zoom) < 1;
      return laidOut ? [] : [`${contents.getURL()} lays out at ${innerWidth}x${innerHeight} (zoom ${zoom}), the window is ${contentWidth}x${contentHeight}`];
    }));
    return behind.flat();
  }, OVERLAY_URL)).toEqual([]);
}

/** Sets the window's content to `width` at the portable height, and fails when the window did not take that width. */
export async function setContentWidth(app: ElectronApplication, width: number): Promise<void> {
  await setContentSize(app, width, PORTABLE_CONTENT_SIZE.height);
  const taken = await onMainWindow(app, ({ window: win }) => win.getContentSize()[0]!);
  // a display scaled by a fraction rounds the width to its own pixels
  expect(Math.abs(taken - width), `the window took ${taken} px`).toBeLessThanOrEqual(1);
}

/** The modal's footer, "Edit settings.json": it closes the modal and opens `scope` in the selected chat's JSON editor. */
export async function editSettingsFile(app: ElectronApplication, scope: 'user' | 'project' | 'local'): Promise<void> {
  const overlay = await openSettingsModal(app);
  await overlay.getByTestId('settings-footer').click();
  await overlay.getByTestId(`settings-edit-json-${scope}`).click();
  await expect(settingsModal(overlay)).toHaveCount(0);
}

import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { failureAlert, hostCard, openConnect, stepRow } from './connect-ui';
import { dropConnection, expect, hostState } from './remote';
import { TARGET_HOME } from './sshd';

// Make private and Make private and start fresh as a user runs them from a refused host; every default is the SSH fixture prod-1.
const HOST = 'prod-1';
const DATA = `${TARGET_HOME}/.damocles`;

/**
 * A /bin/sh line that prints the pid of each daemon process of the distro or container it runs in, one a line; [d] keeps the
 * shell running it, whose own command line holds the pattern, out of the list.
 */
export const LIST_DAEMONS = 'for p in /proc/[0-9]*; do case "$(tr "\\0" " " < "$p/cmdline" 2>/dev/null)" in */dist/[d]aemon.js\\ serve*) echo "${p#/proc/}";; esac; done';

export const repairFailure = (overlay: Page): Locator => overlay.getByTestId('repair-failure');
export const repairStep = (overlay: Page, step: string): Locator => overlay.locator(`[data-repair-step="${step}"]`);
/** The labels and states of the connect the running or ended repair started, in order. */
export const repairConnectSteps = (overlay: Page): Locator => overlay.locator('[data-repair-connect] li');

/** Ends the host's connection as a network loss does, and waits until the reconnect loop met stage 1's refusal. */
export async function loseRefusedHost(app: ElectronApplication, hostId: string): Promise<void> {
  await dropConnection(app, hostId);
  await expect.poll(() => hostState(app, hostId), { timeout: 120_000 }).toBe('failed');
}

/**
 * Opens the Connect dialog and connects the host by its card, resolving with the overlay once stage 1 refused its folder.
 * noAuthenticating: the host is reached over no ssh, so its timeline has no Authenticating step.
 */
export async function refusedConnect(app: ElectronApplication, { card = (page) => hostCard(page, HOST), noAuthenticating = false }: { readonly card?: (overlay: Page) => Locator; readonly noAuthenticating?: boolean } = {}): Promise<Page> {
  const overlay = await openConnect(app);
  await card(overlay).click();
  await expect(stepRow(overlay, 'checking')).toHaveAttribute('data-state', 'failed', { timeout: 120_000 });
  if (noAuthenticating) await expect(stepRow(overlay, 'authenticating')).toHaveCount(0);
  await expect(failureAlert(overlay)).toBeVisible();
  return overlay;
}

/** Runs Make private from the refusal through its confirmation. */
export async function makePrivate(overlay: Page, { name = HOST, folder = DATA }: { readonly name?: string; readonly folder?: string } = {}): Promise<void> {
  await overlay.getByRole('button', { name: 'Make private...', exact: true }).click();
  const dialog = overlay.getByRole('alertdialog', { name: `Make ${folder} private?`, exact: true });
  await dialog.getByRole('button', { name: 'Make private', exact: true }).click();
  await expect(overlay.getByRole('heading', { name: `Repair ${name}`, exact: true })).toBeVisible();
}

export const startFreshButton = (overlay: Page): Locator => overlay.getByRole('button', { name: 'Make private and start fresh...', exact: true });
export const startFreshConfirmation = (overlay: Page, name = HOST): Locator => overlay.getByRole('alertdialog', { name: `Make private and start fresh on ${name}?`, exact: true });

/** Runs Make private and start fresh from the refusal, or from another opener, through its confirmation, which names where the old folder goes. */
export async function startFresh(overlay: Page, { name = HOST, quarantine = `${DATA}-quarantine-<time>`, opener = startFreshButton(overlay) }: { readonly name?: string; readonly quarantine?: string; readonly opener?: Locator } = {}): Promise<void> {
  await opener.click();
  const dialog = startFreshConfirmation(overlay, name);
  await expect(dialog.getByTestId('repair-write-steps')).toContainText(`Moves it aside to ${quarantine}, kept private for your review.`);
  await dialog.getByRole('button', { name: 'Stop and start fresh', exact: true }).click();
  await expect(overlay.getByRole('heading', { name: `Repair ${name}`, exact: true })).toBeVisible();
}

/** Clicks Try again under the failure and waits for the run it starts to end at code again. */
export async function tryAgainMeets(overlay: Page, code: string): Promise<void> {
  // a fast run may fail again between two polls, but the new run always renders its failure anew
  const before = await repairFailure(overlay).elementHandle();
  await overlay.locator('[data-failure-actions]').getByRole('button', { name: 'Try again', exact: true }).click();
  await expect.poll(() => before!.evaluate((element) => element.isConnected), { timeout: 120_000 }).toBe(false);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', code, { timeout: 120_000 });
}

/** Waits for the write repair's success and resolves the quarantine it names. */
export async function freshAndPrivate(overlay: Page, name = HOST): Promise<string> {
  await expect(overlay.getByTestId('repair-done')).toHaveText(`${name} is private again and runs a fresh, checked server.`, { timeout: 300_000 });
  return (await overlay.getByTestId('repair-quarantine').locator('code').textContent()) ?? '';
}

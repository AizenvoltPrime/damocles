import type { Locator, Page } from '@playwright/test';
import { expectNoAxeViolations } from '../desktop/support/axe';
import { failureAlert, hostCard, openConnect, stepRow } from './support/connect-ui';
import { newPassword, usePasswords } from './support/credentials';
import { daemonPids, shutdownHostDaemon } from './support/daemon-teardown';
import { makePrivate, refusedConnect, repairFailure, repairStep, startFreshButton, startFreshConfirmation, tryAgainMeets } from './support/repair-ui';
import { addHost, dropConnection, exitControlMaster, expect, hostState, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { DEPLOY_USER, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// Make private for a ~/.damocles other accounts can only read (D16; design S11, S12 and S13, read): it confirms, makes the
// folder private, deletes and names the sign-ins and keys other accounts could read, and connects again, stopping nothing.
const DATA = `${TARGET_HOME}/.damocles`;
const APP = '/srv/app';

const readConfirmation = (overlay: Page): Locator => overlay.getByRole('alertdialog', { name: `Make ${DATA} private?`, exact: true });

/** `<mode> <path>` lines of entries below ~/.damocles ('' for the folder itself) that existed before the repair. */
const modes = async (fixture: SshdFixture, entries: readonly string[]): Promise<string[]> =>
  (await fixture.sh(entries.map((entry) => `stat -c '%a %n' '${DATA}${entry}'`).join(' && '), TARGET_USER)).split('\n').filter(Boolean);

test('S11 to S13: a 0755 ~/.damocles with an MCP token others can read is made private, the token deleted and named, and the running server kept', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const [daemon] = await daemonPids(fixture);
  expect(daemon).toBeGreaterThan(0);
  // as a colleague's tool would leave it: the home folder opened and an MCP token written under umask 022
  await fixture.sh(`chmod 755 ${DATA} && (umask 022 && mkdir -p ${DATA}/mcp/oauth/sha256-a && printf '{}' > ${DATA}/mcp/oauth/sha256-a/tokens.json)`, TARGET_USER);
  await dropConnection(app, hostId);
  await expect.poll(() => hostState(app, hostId), { timeout: 120_000 }).not.toBe('connected');

  const overlay = await refusedConnect(app);
  // S11 default: the read refusal with its cause, Make private... first
  await expect(failureAlert(overlay)).toContainText(`Other accounts on prod-1 can read ${DATA}, so Damocles did not start there.`);
  await expect(failureAlert(overlay).getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA} can be read by every account.`);
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(['Make private...', 'Retry', 'Show log', 'Edit host']);
  await overlay.getByRole('button', { name: 'Make private...', exact: true }).click();
  await expect(readConfirmation(overlay)).toBeVisible();
  await overlay.getByRole('button', { name: 'Cancel', exact: true }).press('Escape');
  await expect(readConfirmation(overlay)).toBeHidden();
  await overlay.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(overlay.getByRole('button', { name: 'Cancel Esc', exact: true })).toBeVisible();
  await expect(overlay.getByRole('button', { name: 'Retry', exact: true })).toBeVisible({ timeout: 120_000 });
  await makePrivate(overlay);

  // S13 read-done: the token named with its next step, the folder private inside and out, and the same daemon serving
  await expect(overlay.getByTestId('repair-done')).toHaveText(`${DATA} on prod-1 is private again.`, { timeout: 120_000 });
  const deleted = overlay.getByRole('list', { name: 'Deleted because other accounts could read them:', exact: true });
  await expect(deleted.getByRole('listitem')).toHaveCount(1);
  await expect(deleted.getByRole('listitem')).toContainText('MCP authorizations');
  await expect(deleted.getByRole('listitem')).toContainText('Authorize each MCP server again.');
  await expect(overlay.getByRole('progressbar', { name: 'Repairing prod-1', exact: true })).toHaveAttribute('aria-valuetext', 'Repaired');
  await expectNoAxeViolations(overlay, '[role="dialog"]');
  expect(await fixture.sh(`test -e ${DATA}/mcp/oauth/sha256-a && echo kept || echo gone`, TARGET_USER)).toBe('gone\n');
  expect(await modes(fixture, ['', '/mcp', '/mcp/oauth', '/server'])).toEqual([`700 ${DATA}`, `700 ${DATA}/mcp`, `700 ${DATA}/mcp/oauth`, `700 ${DATA}/server`]);
  expect(await hostState(app, hostId)).toBe('connected');
  expect(await daemonPids(fixture)).toEqual([daemon]);
  await overlay.getByRole('button', { name: 'Open folder on prod-1...', exact: true }).click();
  await expect(overlay.getByRole('dialog', { name: 'Open a folder on prod-1' })).toBeVisible();
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S12 read: the confirmation lists what it does, keeps Tab inside, adds the keys line for Damocles\' SSH keys, and read-nothing says nothing was readable', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // a key only its owner reads: counted for the keys line, never deleted
  await fixture.sh(`umask 077 && mkdir -m 755 ${DATA} && mkdir ${DATA}/ssh && : > ${DATA}/ssh/id_ed25519`, TARGET_USER);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await refusedConnect(app);
  const opener = overlay.getByRole('button', { name: 'Make private...', exact: true });
  await opener.click();
  const dialog = readConfirmation(overlay);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Damocles keeps running on prod-1. This:');
  await expect(dialog.getByRole('listitem')).toHaveText([
    `Makes ${DATA} and everything in it readable only by you.`,
    'Stops and restarts nothing.',
    'Deletes any sign-in, key or authorization stored there that other accounts could read, so you sign in again. The result lists them.',
  ]);
  await expect(dialog.getByTestId('repair-keys-later')).toHaveText('These keys belong to the Damocles app on prod-1. When it next opens, it lists the hosts that trust them and replaces the keys there.');
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  const confirm = dialog.getByRole('button', { name: 'Make private', exact: true });
  await expect(cancel).toBeFocused();
  await overlay.keyboard.press('Tab');
  await expect(confirm).toBeFocused();
  await overlay.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await overlay.keyboard.press('Shift+Tab');
  await expect(confirm).toBeFocused();
  await expectNoAxeViolations(overlay, '[role="alertdialog"]');
  await cancel.click();
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();

  await makePrivate(overlay);
  await expect(overlay.getByTestId('repair-done')).toHaveText(`${DATA} on prod-1 is private again. No sign-ins or keys were readable.`, { timeout: 180_000 });
  await expect(overlay.getByRole('list', { name: 'Deleted because other accounts could read them:' })).toHaveCount(0);
  expect(await fixture.sh(`ls ${DATA}/ssh`, TARGET_USER)).toBe('id_ed25519\n');
  expect(await modes(fixture, ['', '/ssh', '/ssh/id_ed25519'])).toEqual([`700 ${DATA}`, `700 ${DATA}/ssh`, `600 ${DATA}/ssh/id_ed25519`]);
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S13 needsFullRepair: a folder another account can now change stops the read repair with its cause, and Make private and start fresh... opens the write confirmation', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  await fixture.sh(`umask 077 && mkdir -m 755 ${DATA} && printf '{}' > ${DATA}/hooks.json`, TARGET_USER);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toContainText(`Other accounts on prod-1 can read ${DATA}`);
  // between the refusal and the repair, another account is given write
  await fixture.sh(`setfacl -m u:${DEPLOY_USER}:rw- ${DATA}/hooks.json`, TARGET_USER);
  await makePrivate(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'needsFullRepair', { timeout: 120_000 });
  await expect(repairFailure(overlay)).toContainText(`Another account on prod-1 can now change files in ${DATA}, not only read them, so making it private is not enough.`);
  await expect(repairFailure(overlay).getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA}/hooks.json can be changed by user ${DEPLOY_USER} (ACL).`);
  // nothing changed
  expect(await fixture.sh(`stat -c %a ${DATA}`, TARGET_USER)).toBe('755\n');
  const opener = startFreshButton(overlay);
  await opener.click();
  const write = startFreshConfirmation(overlay);
  await expect(write).toBeVisible();
  await expect(write.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await overlay.keyboard.press('Escape');
  await expect(write).toBeHidden();
  await expect(opener).toBeFocused();
});

test('S13 read-notMadePrivate: a folder the user cannot close names the OS\'s reason and the command to run, which Copy copies, and Try again meets it again', { tag: SSH_TAG }, async ({ clipboard, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // root's folder holding dev's server folder, which the classification allows and only root may chmod
  await fixture.sh(`mkdir -m 755 ${DATA} && mkdir -m 700 ${DATA}/server && chown ${TARGET_USER}:${TARGET_USER} ${DATA}/server`, 'root');
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await clipboard.writeText(app, '');
  const overlay = await refusedConnect(app);
  await makePrivate(overlay);
  const command = `chmod 700 '${DATA}'`;
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'notMadePrivate', { timeout: 120_000 });
  await expect(repairFailure(overlay)).toContainText(`${DATA} on prod-1 could not be made private: Operation not permitted. Run this on prod-1, then try again:`);
  await expect(repairFailure(overlay).getByTestId('command-box')).toContainText(command);
  await repairFailure(overlay).getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(repairFailure(overlay).getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(overlay.getByTestId('command-copied')).toHaveText('Command copied');
  expect(await clipboard.readText(app)).toBe(command);
  await expect(repairFailure(overlay).getByRole('button', { name: 'Copy', exact: true })).toBeVisible({ timeout: 5_000 });
  await tryAgainMeets(overlay, 'notMadePrivate');
  expect(await fixture.sh(`stat -c %a ${DATA}`, TARGET_USER)).toBe('755\n');
});

test('S13 Cancel Esc during the run ends it at the password prompt and closes the dialog, changing nothing', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: ['PreferredAuthentications password'] });
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  await fixture.sh(`umask 077 && mkdir -m 755 ${DATA}`, TARGET_USER);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await openConnect(app);
  await hostCard(overlay, 'prod-1').click();
  await overlay.getByLabel('Password', { exact: true }).fill(password);
  await overlay.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(stepRow(overlay, 'checking')).toHaveAttribute('data-state', 'failed', { timeout: 120_000 });
  // the stage's own ssh asks again once Damocles' master connection is gone
  await exitControlMaster(app, hostId);
  await makePrivate(overlay);
  const field = repairStep(overlay, 'private').getByLabel('Password', { exact: true });
  await expect(field).toBeVisible({ timeout: 60_000 });
  await expect(overlay.getByRole('button', { name: 'Cancel Esc', exact: true })).toBeVisible();
  await field.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();
  expect(await fixture.sh(`stat -c %a ${DATA}`, TARGET_USER)).toBe('755\n');
});

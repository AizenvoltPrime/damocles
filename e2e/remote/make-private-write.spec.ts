import type { Page } from '@playwright/test';
import { expectNoAxeViolations } from '../desktop/support/axe';
import { failureAlert, folderBrowser, hostCard, openCard, openConnect, stepRow } from './support/connect-ui';
import { newPassword, usePasswords } from './support/credentials';
import { daemonPids, shutdownHostDaemon } from './support/daemon-teardown';
import { holdDaemonLock, holdInstallLock, plantOtherMachines, quarantines } from './support/repair-fixtures';
import { refusedConnect, repairFailure, repairStep, startFresh, startFreshButton, startFreshConfirmation, tryAgainMeets } from './support/repair-ui';
import { addHost, exitControlMaster, expect, hostState, openRemoteFolder, remoteEnv, remoteProjectKey, setInstallFolder, SSH_TAG, test } from './support/remote';
import { installedVersion, LINUX_TARGET } from './support/release-mirror';
import { DEPLOY_USER, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// Make private and start fresh for a ~/.damocles another account could change (D17; design S11, S12 and S13, write): it
// confirms, stops Damocles, makes the folder private, moves it aside and installs a checked server, and names what to revoke.
const DATA = `${TARGET_HOME}/.damocles`;
const APP = '/srv/app';
const QUARANTINE = new RegExp(`^${TARGET_HOME}/\\.damocles-quarantine-\\d{8}-\\d{6}(-\\d+)?$`);
const QUARANTINE_TEXT = `${TARGET_HOME}/\\.damocles-quarantine-\\d{8}-\\d{6}(-\\d+)?`;
const WRITE_TEXT = `Another account on prod-1 can change files in ${DATA}, so its server, settings and extensions may have been changed. Damocles did not start there.`;
const PENDING_TEXT = `A repair of ${DATA} is still needed, so Damocles did not start on prod-1. Make private and start fresh does it.`;
const START_FRESH = 'Make private and start fresh...';
const ACTIONS = [START_FRESH, 'Retry', 'Show log', 'Edit host'];

/** A ~/.damocles whose hooks.json another account may change through a named ACL: stage 1 refuses it as write. */
async function writableHome(fixture: SshdFixture, extra: readonly string[] = []): Promise<void> {
  await fixture.sh([
    'umask 077',
    `mkdir -m 700 ${DATA} ${DATA}/server`,
    `printf '{}' > ${DATA}/hooks.json`,
    ...extra,
    `setfacl -m u:${DEPLOY_USER}:r-x ${DATA}`,
    `setfacl -m u:${DEPLOY_USER}:rw- ${DATA}/hooks.json`,
  ].join(' && '), TARGET_USER);
}

/**
 * Cancels the run in progress: the dialog closes by itself once a run that did nothing ended, and stays on the result of one that
 * had moved the folder or failed by then, which Escape closes.
 */
async function cancelRun(overlay: Page): Promise<void> {
  const dialog = overlay.getByTestId('connect-dialog');
  await overlay.getByRole('button', { name: 'Cancel Esc', exact: true }).click();
  await expect.poll(async () => (await dialog.isHidden()) || (await dialog.locator('[data-failure-actions]').isVisible()), { timeout: 60_000 }).toBe(true);
  if (await dialog.isVisible()) await overlay.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
}

test('S11 to S13 write: the refusal offers Make private and start fresh on the timeline and the card; the confirmation keeps Tab inside; the run moves the folder aside and names what to revoke', { tag: SSH_TAG }, async ({ clipboard, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // a Damocles SSH key (D22's line) and an MCP token, both left in the old folder
  await writableHome(fixture, [`mkdir ${DATA}/ssh ${DATA}/mcp ${DATA}/mcp/oauth ${DATA}/mcp/oauth/sha256-a`, `: > ${DATA}/ssh/id_ed25519`, `printf '{}' > ${DATA}/mcp/oauth/sha256-a/tokens.json`]);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await clipboard.writeText(app, '');
  let overlay = await refusedConnect(app);

  // S11 write: the refusal with its cause, Make private and start fresh... first
  await expect(failureAlert(overlay)).toContainText(WRITE_TEXT);
  await expect(failureAlert(overlay).getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA}/hooks.json can be changed by user ${DEPLOY_USER} (ACL).`);
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(ACTIONS);
  // S12 write journey: Escape on Cancel, Cancel, then the run
  const opener = startFreshButton(overlay);
  await opener.click();
  const dialog = startFreshConfirmation(overlay);
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText(`Another account could change files in ${DATA}, so Damocles does not trust what is in it. This:`);
  await expect(dialog.getByTestId('repair-write-steps').locator('[data-step-text]')).toHaveText([
    'Stops Damocles on prod-1: its terminals and running chats end.',
    `Makes ${DATA} private.`,
    `Moves it aside to ${DATA}-quarantine-<time>, kept private for your review. Chats' git worktrees move too, with their unsaved work: Damocles reconnects them to their projects, and the result lists each.`,
    'Installs a fresh, checked server. Chats, memories and settings on prod-1 no longer appear in Damocles; they stay in the moved folder.',
  ]);
  // stage 1 refused, so no daemon connection lists running work
  await expect(dialog.getByRole('list', { name: 'Running on prod-1', exact: true })).toHaveCount(0);
  await expect(dialog.getByTestId('repair-revoke-note').locator('p')).toHaveText([
    'Sign-ins and keys left in the moved folder may have been copied: revoke them. The result lists them.',
    'These keys belong to the Damocles app on prod-1. When it next opens, it lists the hosts that trust them and replaces the keys there.',
  ]);
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).press('Escape');
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  // S11 journey: Retry meets the same refusal
  await overlay.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(overlay.getByRole('button', { name: 'Cancel Esc', exact: true })).toBeVisible();
  await expect(overlay.getByRole('button', { name: 'Retry', exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(failureAlert(overlay)).toContainText(WRITE_TEXT);
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();

  // S11 card-write: the primary under the failure line, Reconnect outlined
  const shown = await openCard(app);
  overlay = shown.overlay;
  const card = shown.card;
  await expect(card.getByTestId('host-card-failure')).toContainText(WRITE_TEXT);
  await expect(card.getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA}/hooks.json can be changed by user ${DEPLOY_USER} (ACL).`);
  const cardOpener = card.getByTestId('host-card-repair');
  await expect(cardOpener).toHaveText(START_FRESH);
  await expect(card.getByTestId('host-card-connect')).toHaveText('Reconnect');
  await expect(card.getByTestId('host-card-connect')).toHaveClass(/\bborder\b/);
  await cardOpener.click();
  await expect(dialog).toBeVisible();
  // the Tab trap: Cancel first, then Stop and start fresh, and round again
  const cancel = dialog.getByRole('button', { name: 'Cancel', exact: true });
  const confirm = dialog.getByRole('button', { name: 'Stop and start fresh', exact: true });
  await expect(cancel).toBeFocused();
  await overlay.keyboard.press('Tab');
  await expect(confirm).toBeFocused();
  await overlay.keyboard.press('Tab');
  await expect(cancel).toBeFocused();
  await overlay.keyboard.press('Shift+Tab');
  await expect(confirm).toBeFocused();
  await expectNoAxeViolations(overlay, '[role="alertdialog"]');
  await confirm.click();
  await expect(overlay.getByRole('heading', { name: 'Repair prod-1', exact: true })).toBeVisible();

  // S13 success
  await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });
  await expect(overlay.getByRole('progressbar', { name: 'Repairing prod-1', exact: true })).toHaveAttribute('aria-valuetext', 'Repaired');
  await expect(repairStep(overlay, 'quarantine').locator('[data-repair-sub]')).toHaveText([new RegExp(`^To ${QUARANTINE_TEXT}\\.$`)]);
  const box = overlay.getByTestId('repair-quarantine');
  await expect(overlay.getByTestId('repair-quarantine-heading')).toHaveText('The old folder, kept private for your review:');
  const quarantine = (await box.locator('code').textContent()) ?? '';
  expect(quarantine).toMatch(QUARANTINE);
  await box.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(box.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(box.getByTestId('command-copied')).toHaveText('Path copied');
  expect(await clipboard.readText(app)).toBe(quarantine);
  await expect(overlay.getByTestId('repair-evidence')).toHaveText(`Cause: ${DATA}/hooks.json could be changed by user ${DEPLOY_USER} (ACL).`);
  const revoke = overlay.getByRole('list', { name: 'Revoke these sign-ins and keys left in the old folder:', exact: true });
  await expect(revoke.getByRole('listitem')).toHaveCount(2);
  await expect(revoke.getByRole('listitem').filter({ hasText: 'SSH key .damocles/ssh/id_ed25519' })).toContainText('Open Damocles on prod-1: it lists the hosts that trust this key and replaces it there.');
  await expect(revoke.getByRole('listitem').filter({ hasText: 'MCP authorizations' })).toContainText('Revoke them in each MCP server\'s settings, then authorize each MCP server again.');
  await expectNoAxeViolations(overlay, '[role="dialog"]');
  expect(await fixture.sh(`stat -c %a '${quarantine}' && stat -c %a ${DATA}`, TARGET_USER)).toBe('700\n700\n');
  await overlay.getByRole('button', { name: 'Open folder on prod-1...', exact: true }).click();
  await expect(folderBrowser(overlay, 'prod-1')).toBeVisible();
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S13 password: the stop step asks for the password in its row, and Cancel Esc during the run closes the dialog', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: ['PreferredAuthentications password'] });
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  await writableHome(fixture);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await openConnect(app);
  await hostCard(overlay, 'prod-1').click();
  await overlay.getByLabel('Password', { exact: true }).fill(password);
  await overlay.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(stepRow(overlay, 'checking')).toHaveAttribute('data-state', 'failed', { timeout: 120_000 });
  // the stage's own ssh asks again once Damocles' master connection is gone
  await exitControlMaster(app, hostId);
  await startFresh(overlay);
  const field = repairStep(overlay, 'stop').getByLabel('Password', { exact: true });
  await expect(field).toBeVisible({ timeout: 60_000 });
  await field.fill(password);
  await expect(field).toHaveValue(password);
  await repairStep(overlay, 'stop').getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(repairStep(overlay, 'stop')).toHaveAttribute('data-state', 'done', { timeout: 120_000 });
  await cancelRun(overlay);
});

test('S13 quarantineFailed, then S11 pending-alone on the timeline and the card, then the repair from the card finishes it', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  await writableHome(fixture);
  // no write on the home for its owner either, so dev cannot rename the folder in it
  await fixture.sh(`chmod 555 ${TARGET_HOME}`, 'root');
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  let overlay = await refusedConnect(app);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'quarantineFailed', { timeout: 120_000 });
  await expect(repairFailure(overlay).locator('p').first()).toHaveText(new RegExp(`^${DATA} is private now, but it could not be moved to ${QUARANTINE_TEXT}: Permission denied\\. Nothing else changed\\. Show log has the details\\.$`));
  await expect(repairStep(overlay, 'quarantine')).toHaveAttribute('data-state', 'failed');
  await expect(repairStep(overlay, 'quarantine').locator('[data-repair-sub]')).toHaveText([new RegExp(`^To ${QUARANTINE_TEXT}\\.$`)]);
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(['Try again', 'Show log']);
  await tryAgainMeets(overlay, 'quarantineFailed');
  expect(await fixture.sh(`stat -c %a ${DATA} && test -f ${DATA}/server/repair-pending && echo marked`, TARGET_USER)).toBe('700\nmarked\n');
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();

  // S11 pending-alone: the marker refuses the next connect, naming no other host
  overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toHaveText(PENDING_TEXT);
  await expect(failureAlert(overlay).getByTestId('failure-evidence')).toHaveCount(0);
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(ACTIONS);
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();
  const shown = await openCard(app);
  overlay = shown.overlay;
  const card = shown.card;
  await expect(card.getByTestId('host-card-failure')).toHaveText(PENDING_TEXT);
  await expect(card.getByTestId('host-card-connect')).toHaveClass(/\bborder\b/);
  await fixture.sh(`chmod 755 ${TARGET_HOME}`, 'root');
  await startFresh(overlay, { opener: card.getByTestId('host-card-repair') });
  await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });
  expect(await fixture.sh(`test -e ${DATA}/server/repair-pending && echo marked || echo clear`, TARGET_USER)).toBe('clear\n');
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S13 notMadePrivate: a ~/.damocles the user does not own stops the write repair before anything moves, and Try again meets it again', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // root's folder holding dev's server folder and a file another account owns: the class is write, and only root may chmod it
  await fixture.sh([
    `mkdir -m 755 ${DATA} ${DATA}/server`,
    `chown ${TARGET_USER}:${TARGET_USER} ${DATA}/server`,
    `chmod 700 ${DATA}/server`,
    `printf '{}' > ${DATA}/hooks.json`,
    `chown ${DEPLOY_USER}:${DEPLOY_USER} ${DATA}/hooks.json`,
  ].join(' && '), 'root');
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await refusedConnect(app);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'notMadePrivate', { timeout: 120_000 });
  await expect(repairStep(overlay, 'private')).toHaveAttribute('data-state', 'failed');
  await expect(repairFailure(overlay).locator('p').first()).toHaveText(`${DATA} on prod-1 could not be made private: Operation not permitted. Nothing was moved. Show log has the details.`);
  await expect(repairFailure(overlay).getByTestId('command-box')).toHaveCount(0);
  await tryAgainMeets(overlay, 'notMadePrivate');
  expect(await fixture.sh(`stat -c %a ${DATA}`, 'root')).toBe('755\n');
  expect(await quarantines(fixture)).toEqual([]);
});

test('S13 deleteFailed: a server version the user cannot delete in the configured install folder is named after the move, and Try again leaves the fresh folder and connects', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // the image's install folder, dev's own
  const install = '/opt/damocles';
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await setInstallFolder(app, hostId, install);
  await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  await shutdownHostDaemon(app, hostId, fixture);
  const version = `${install}/${TARGET_USER}/${installedVersion(LINUX_TARGET)}`;
  // root's folder inside the version folder, which dev cannot empty
  await fixture.sh(`mkdir ${version}/held && : > ${version}/held/file`, 'root');
  await fixture.sh([`(umask 077 && printf '{}' > ${DATA}/hooks.json)`, `setfacl -m u:${DEPLOY_USER}:r-x ${DATA}`, `setfacl -m u:${DEPLOY_USER}:rw- ${DATA}/hooks.json`].join(' && '), TARGET_USER);
  const overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toContainText(WRITE_TEXT);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'deleteFailed', { timeout: 120_000 });
  // nothing says that the versions are deleted
  await expect(repairStep(overlay, 'quarantine').locator('[data-repair-sub]')).toHaveText([new RegExp(`^To ${QUARANTINE_TEXT}\\.$`)]);
  await expect(repairFailure(overlay).locator('p').first()).toHaveText(new RegExp(`^The old folder is in ${QUARANTINE_TEXT}, but the server versions in ${install}/${TARGET_USER} could not be deleted\\. Show log has the details\\.$`));
  await expect(overlay.getByTestId('repair-quarantine')).toHaveCount(0);
  // the version folder was moved aside before the delete, so no runnable server stays behind
  expect(await fixture.sh(`test -d ${install}/${TARGET_USER}/.staging-repair-${installedVersion(LINUX_TARGET)}/held && echo kept; test -e ${version} && echo runnable || true`, TARGET_USER)).toBe('kept\n');
  const moved = await quarantines(fixture);
  expect(moved).toHaveLength(1);
  // the folder moved, so Try again only connects, and its result still names the old folder
  await overlay.locator('[data-failure-actions]').getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });
  await expect(overlay.getByTestId('repair-quarantine').locator('code')).toHaveText(moved);
  expect(await quarantines(fixture)).toEqual(moved);
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S13 otherMachines, then S11 pending naming those hosts, and Cancel Esc during a Retry run and during a Try again run', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  await writableHome(fixture);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  let overlay = await refusedConnect(app);
  await plantOtherMachines(fixture, ['build-02', 'build-03']);
  const otherMachines = 'The folder is private now, but build-02 and build-03 still run Damocles from it. Finish the repair from build-02 and build-03; until then no host starts Damocles there.';
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'otherMachines', { timeout: 120_000 });
  await expect(repairStep(overlay, 'quarantine')).toHaveAttribute('data-state', 'failed');
  await expect(repairFailure(overlay).locator('p').first()).toHaveText(otherMachines);
  await tryAgainMeets(overlay, 'otherMachines');
  expect(await fixture.sh(`stat -c %a ${DATA} && test -f ${DATA}/server/repair-pending && echo marked`, TARGET_USER)).toBe('700\nmarked\n');
  await overlay.keyboard.press('Escape');
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();

  // S11 pending: the marker refuses the next connect naming the hosts that still run, and opens the write confirmation
  overlay = await refusedConnect(app);
  const pending = `A repair of ${DATA} is not finished, so Damocles did not start on prod-1. build-02 and build-03 still run Damocles from the folder: finish the repair from there, or run it again here once Damocles has stopped on build-02 and build-03.`;
  await expect(failureAlert(overlay)).toHaveText(pending);
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(ACTIONS);
  await startFreshButton(overlay).click();
  await expect(startFreshConfirmation(overlay)).toBeVisible();
  await expect(startFreshConfirmation(overlay).getByTestId('repair-revoke-note').locator('p')).toHaveCount(1);
  await overlay.keyboard.press('Escape');
  await expect(startFreshConfirmation(overlay)).toBeHidden();
  // Cancel Esc during a Retry run ends the attempt and closes the dialog
  await overlay.getByRole('button', { name: 'Retry', exact: true }).click();
  await overlay.getByRole('button', { name: 'Cancel Esc', exact: true }).click();
  await expect(overlay.getByTestId('connect-dialog')).toBeHidden();
  expect(await hostState(app, hostId)).not.toBe('connected');

  // Cancel Esc during a Try again run of the repair
  overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toHaveText(pending);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'otherMachines', { timeout: 120_000 });
  await overlay.locator('[data-failure-actions]').getByRole('button', { name: 'Try again', exact: true }).click();
  await cancelRun(overlay);
});

// daemonRunning needs a daemon that starts in the fresh run folder while the stage runs, which only the stage's own tests reach
test('S13 installInProgress: a held lock of the configured install folder stops the move, locks held in the old run and server folders do not, and Try again finishes once it is released', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // the image's install folder, dev's own
  const install = '/opt/damocles';
  await writableHome(fixture);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await setInstallFolder(app, hostId, install);
  const overlay = await refusedConnect(app);
  const holders = [await holdDaemonLock(fixture), await holdInstallLock(fixture), await holdInstallLock(fixture, `${install}/${TARGET_USER}`)];
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'installInProgress', { timeout: 120_000 });
  await expect(repairStep(overlay, 'quarantine')).toHaveAttribute('data-state', 'failed');
  await expect(repairFailure(overlay).locator('p').first()).toHaveText('Another device is installing the Damocles server on prod-1, so nothing was moved. Try again once it finishes.');
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(['Try again', 'Show log']);
  expect(await quarantines(fixture)).toEqual([]);
  // the run folder's and the server folder's held locks went aside, so neither stopped the repair
  expect(await fixture.sh(`cd ${DATA}/server && ls -d .run-*-aside-*/daemon.lock .install.lock-aside-*/owner | wc -l`, TARGET_USER)).toBe('2\n');
  // every holder ends first: one that touches the fresh daemon's lock, or removes it, ends that daemon
  for (const release of holders) await release();
  await overlay.locator('[data-failure-actions]').getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });
  // the fresh daemon keeps its lock: it still runs once the lock's time moved on by two refreshes (LOCK_UPDATE_MS, 5 s)
  const daemon = await daemonPids(fixture);
  expect(daemon).toHaveLength(1);
  const refreshedAt = async (): Promise<number> => Number(await fixture.sh(`stat -c %Y ${DATA}/server/run-*/daemon.lock`, TARGET_USER));
  const first = await refreshedAt();
  await expect.poll(refreshedAt, { timeout: 30_000 }).toBeGreaterThanOrEqual(first + 10);
  expect(await daemonPids(fixture)).toEqual(daemon);
  await shutdownHostDaemon(app, hostId, fixture);
});

// The stage's status lines main parses in place of ssh (DAMOCLES_E2E_REPAIR_STAGE): no target process survives a KILL, and no
// real script exits with a bare code.
const stageLines = (code: number, lines: readonly object[]): string => JSON.stringify({ code, lines: lines.map((line) => JSON.stringify(line)) });

test('S13 stillRunning: the processes still running are named with the kill command, which Copy copies, and Try again meets them again', { tag: SSH_TAG }, async ({ clipboard, launch, mirror, ssh, sshd }) => {
  test.setTimeout(300_000);
  const fixture = await sshd('prod-1');
  await writableHome(fixture);
  const stage = stageLines(1, [{ kind: 'step', step: 'stop' }, { kind: 'stopping', pids: '4121 4188' }, { kind: 'killed', pids: '4121 4188' }, { kind: 'fail', code: 'stillRunning', params: { pids: '4121 4188' } }]);
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_REPAIR_STAGE: stage } });
  await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await clipboard.writeText(app, '');
  const overlay = await refusedConnect(app);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'stillRunning', { timeout: 60_000 });
  await expect(repairStep(overlay, 'stop')).toHaveAttribute('data-state', 'failed');
  await expect(overlay.getByRole('progressbar', { name: 'Repairing prod-1', exact: true })).toHaveAttribute('aria-valuetext', 'Failed at Stop Damocles on prod-1');
  await expect(repairFailure(overlay).locator('p').first()).toHaveText('These Damocles processes still run on prod-1: 4121, 4188. End them, then try again; if one stays, restart prod-1:');
  const command = repairFailure(overlay).getByTestId('command-box');
  await expect(command.locator('code')).toHaveText('kill -9 4121 4188');
  await command.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(command.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  await expect(command.getByTestId('command-copied')).toHaveText('Command copied');
  expect(await clipboard.readText(app)).toBe('kill -9 4121 4188');
  await expectNoAxeViolations(overlay, '[role="dialog"]');
  await tryAgainMeets(overlay, 'stillRunning');
});

test('S13 stageFailed: a stage that exits with a code names it, and Try again meets it again', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(300_000);
  const fixture = await sshd('prod-1');
  await writableHome(fixture);
  const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), DAMOCLES_E2E_REPAIR_STAGE: stageLines(1, [{ kind: 'step', step: 'stop' }]) } });
  await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const overlay = await refusedConnect(app);
  await startFresh(overlay);
  await expect(repairFailure(overlay)).toHaveAttribute('data-code', 'stageFailed', { timeout: 60_000 });
  await expect(repairStep(overlay, 'stop')).toHaveAttribute('data-state', 'failed');
  await expect(repairFailure(overlay).locator('p').first()).toHaveText('The repair on prod-1 stopped: its script exited with code 1. Show log has the details.');
  await expect(overlay.locator('[data-failure-actions]').getByRole('button')).toHaveText(['Try again', 'Show log']);
  await tryAgainMeets(overlay, 'stageFailed');
});

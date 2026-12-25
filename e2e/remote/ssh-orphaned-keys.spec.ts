import * as fs from 'node:fs';
import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { editorTab } from '../desktop/support/editor';
import type { HermeticHome } from '../desktop/support/hermetic';
import { overlayClosed } from '../desktop/support/overlay';
import { writeSavedHosts } from '../desktop/support/private-home';
import { overlayPage, shellPage } from '../desktop/support/shell';
import { closeConnect, connectDialogClosed, firstConnection, hostCard, openCard, openConnect } from './support/connect-ui';
import { newPassword, userAuthorizedKeys, usePasswords } from './support/credentials';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { makeDamoclesKey, ownKeyFile, ownKeyLine, recordedKey } from './support/damocles-keys';
import { connectAnswering, PASSWORD_PROMPT, storedHost } from './support/host-settings-ui';
import { expect, hostState, remoteEnv, SSH_TAG, test } from './support/remote';
import { freeLoopbackPort, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// D20, D23; S17 and S18: host records whose Damocles key file is gone while the host still trusts its line.
const KEYS = `${TARGET_HOME}/.ssh/authorized_keys`;
const CONFIG = ['PreferredAuthentications publickey,password'];
const OWNERSHIP_TEXT = `${KEYS} on prod-1 belongs to another account, so Damocles could not remove the old key. Ask the host's admin to run this, then try again:`;

interface Seeded {
  readonly id: string;
  readonly name: string;
  readonly fixture: SshdFixture;
}

// Each record's own key as Set up passwordless login made it: the pair here, its line in the account's authorized_keys, and the
// record naming both. Resolves the public lines in order.
async function seedOwnKeys(home: Pick<HermeticHome, 'userData' | 'damoclesDir'>, records: readonly Seeded[]): Promise<string[]> {
  const lines: string[] = [];
  for (const { id, fixture } of records) {
    const line = await makeDamoclesKey(ownKeyFile(home, id));
    await fixture.sh(`umask 077 && mkdir -p ${TARGET_HOME}/.ssh && cat >> ${KEYS}`, TARGET_USER, `${line}\n`);
    lines.push(line);
  }
  writeSavedHosts(home, Object.fromEntries(records.map(({ id, name }, index) => [id, {
    id, kind: 'ssh', destination: { kind: 'alias', alias: name }, name, platform: { os: 'linux' }, recentFolders: [], settings: {},
    identityFile: ownKeyFile(home, id), installedKey: recordedKey(lines[index]!, KEYS),
  }])));
  return lines;
}

// The key pair goes from this computer, as a repair or the user deletes it.
function dropKey(home: Pick<HermeticHome, 'damoclesDir'>, hostId: string): void {
  for (const file of [ownKeyFile(home, hostId), `${ownKeyFile(home, hostId)}.pub`]) fs.rmSync(file, { force: true });
}

// The window gaining focus, which checks the key files again.
const focusCheck = (app: ElectronApplication): Promise<void> => app.evaluate(({ app: electron }) => {
  electron.emit('browser-window-focus');
});

async function connectWith(app: ElectronApplication, hostId: string, name: string, answers: Parameters<typeof connectAnswering>[4]): Promise<string[]> {
  const connect = await openConnect(app);
  const asked = await connectAnswering(app, connect, hostId, () => hostCard(connect, name).click(), answers);
  await closeConnect(connect);
  return asked;
}

const markedBanner = (shell: Page): Locator => shell.getByTestId('marked-hosts-banner');
const batch = (overlay: Page, title: string): Locator => overlay.getByRole('dialog', { name: title, exact: true });
const rowOf = (dialog: Locator, hostId: string): Locator => dialog.locator(`[data-testid="replace-keys-host"][data-host="${hostId}"]`);
const stateOf = (dialog: Locator, hostId: string): Locator => rowOf(dialog, hostId).getByTestId('replace-keys-state');
const oldKeyNotice = (card: Locator, code: 'oldKeyTrusted' | 'oldKeyRemoved'): Locator => card.locator(`[data-testid="host-notice"][data-code="${code}"]`);

test('the banner replaces the keys on a connected host and one that asks its password; an unreachable host waits, and its next connect removes its line', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const [first, second, third] = [await sshd('prod-1', { config: CONFIG }), await sshd('prod-2', { config: CONFIG }), await sshd('target3', { config: CONFIG })];
  // prod-3 first names a loopback port nothing listens on, so its connect is refused; it reaches its sshd later
  const closed = await freeLoopbackPort();
  ssh.addBlock('prod-3', ['HostName 127.0.0.1', `Port ${closed}`, `User ${TARGET_USER}`, ...CONFIG]);
  const passwords = [newPassword(), newPassword(), newPassword()] as const;
  await usePasswords(first, { dev: passwords[0] });
  await usePasswords(second, { dev: passwords[1] });
  await usePasswords(third, { dev: passwords[2] });
  const ids = ['h0e2eorphanone', 'h0e2eorphantwo', 'h0e2eorphanthree'] as const;
  const old = await seedOwnKeys(home, [{ id: ids[0], name: 'prod-1', fixture: first }, { id: ids[1], name: 'prod-2', fixture: second }, { id: ids[2], name: 'prod-3', fixture: third }]);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });

  // prod-1 signs in with its key, asking nothing; then the three key files go while Damocles runs and prod-3 goes away
  expect(await connectWith(app, ids[0], 'prod-1', {})).toEqual([]);
  for (const id of ids) dropKey(home, id);
  await focusCheck(app);

  // S18: the banner names the three marked hosts; each record no longer gives ssh the missing file
  const shell = await shellPage(app);
  const banner = markedBanner(shell);
  await expect(banner).toHaveAccessibleName('3 hosts still trust keys Damocles no longer has.');
  await expect(banner).toContainText('Anyone with a copy of those keys can sign in there: prod-1, prod-2, and prod-3.');
  for (const id of ids) {
    expect(storedHost(home, id)).toMatchObject({ revokePending: true, retiredKeys: [{ file: KEYS }] });
    expect([storedHost(home, id)!.identityFile, storedHost(home, id)!.installedKey]).toEqual([undefined, undefined]);
  }

  // S17's journey: Start runs the hosts in order; prod-1 is connected, so only prod-2 asks for its password, in its row
  await banner.getByRole('button', { name: 'Replace the keys on 3 hosts', exact: true }).click();
  const overlay = await overlayPage(app);
  const dialog = batch(overlay, 'Replace the keys on 3 hosts');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Start', exact: true })).toBeFocused();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  const field = rowOf(dialog, ids[1]).getByRole('textbox', { name: 'Password', exact: true });
  await expect(field).toBeVisible({ timeout: 180_000 });
  await expect(field).toBeFocused();
  await expect(stateOf(dialog, ids[0])).toHaveText('Replaced');
  await expect(rowOf(dialog, ids[0])).toContainText(`Removed the old key from ${KEYS}.`);
  await field.fill(passwords[1]);
  await expect(field).toHaveValue(passwords[1]);
  await rowOf(dialog, ids[1]).getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByText('2 of 3 hosts now sign in with new keys.', { exact: true })).toBeVisible({ timeout: 300_000 });
  await expect(dialog.getByText('1 host is not reachable: Damocles removes its old key the next time you connect to it.', { exact: true })).toBeVisible();
  await expect(stateOf(dialog, ids[1])).toHaveText('Replaced');
  await expect(stateOf(dialog, ids[2])).toHaveText('Later');
  await expect(rowOf(dialog, ids[2])).toContainText('prod-3 is not reachable: Connection refused. Damocles removes the old key the next time you connect to prod-3.');
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();

  // the old lines are gone from both hosts, each trusting its record's new key; prod-3 still holds its old line
  expect(await userAuthorizedKeys(first)).toEqual([ownKeyLine(home, ids[0])]);
  expect(await userAuthorizedKeys(second)).toEqual([ownKeyLine(home, ids[1])]);
  expect(await userAuthorizedKeys(third)).toEqual([old[2]]);
  for (const id of [ids[0], ids[1]]) {
    expect(storedHost(home, id)).not.toHaveProperty('revokePending');
    expect(storedHost(home, id)).toMatchObject({ identityFile: ownKeyFile(home, id) });
  }
  expect(storedHost(home, ids[2])).toMatchObject({ revokePending: true });
  // each host went back to the connection it had
  expect(await hostState(app, ids[0])).toBe('connected');
  expect(await hostState(app, ids[1])).not.toBe('connected');

  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(banner).toHaveAccessibleName('1 host still trusts a key Damocles no longer has.');
  await expect(banner.getByRole('button', { name: 'Replace the key on 1 host', exact: true })).toBeVisible();

  // prod-3 comes back: its next connect removes the line before anything else, and its card says so
  fs.writeFileSync(ssh.config, fs.readFileSync(ssh.config, 'utf8').replace(`Port ${closed}`, `Port ${third.port}`));
  expect(await connectWith(app, ids[2], 'prod-3', { [PASSWORD_PROMPT]: { answer: passwords[2] } })).toEqual([PASSWORD_PROMPT]);
  expect(await userAuthorizedKeys(third)).toEqual([]);
  await expect(banner).toBeHidden();
  const { overlay: cardOverlay, card } = await openCard(app, 'prod-3');
  const removed = oldKeyNotice(card, 'oldKeyRemoved');
  await expect(removed).toContainText(`Removed the old key from ${KEYS}.`);
  await expect(removed).toContainText('Set up passwordless login to sign in without a password again.');
  await expect(oldKeyNotice(card, 'oldKeyTrusted')).toHaveCount(0);
  await expect(card.getByTestId('host-card-sign-in')).toHaveText('Signs in with a password');
  await expect(card.getByRole('button', { name: 'Set up passwordless login', exact: true })).toBeVisible();
  await closeConnect(cardOverlay);
  // the batch left prod-2 disconnected with its daemon running
  expect(await connectWith(app, ids[1], 'prod-2', {})).toEqual([]);
  await shutdownHostDaemon(app, ids[0], first);
  await shutdownHostDaemon(app, ids[1], second);
  await shutdownHostDaemon(app, ids[2], third);
});

test('a removed key file copied back before the batch is never used again: the host ends with a new key, which the next connect signs in with; a host key the row asks about is refused, then accepted', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const id = 'h0e2ecopiedback';
  const [old] = await seedOwnKeys(home, [{ id, name: 'prod-1', fixture }]);
  const pair = [ownKeyFile(home, id), `${ownKeyFile(home, id)}.pub`].map((file) => ({ file, bytes: fs.readFileSync(file) }));
  dropKey(home, id);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });

  // the launch check gave the key up; its file comes back, and the record still names it as given up
  const shell = await shellPage(app);
  const banner = markedBanner(shell);
  await expect(banner).toHaveAccessibleName('1 host still trusts a key Damocles no longer has.');
  for (const { file, bytes } of pair) fs.writeFileSync(file, bytes, { mode: 0o600 });
  await focusCheck(app);
  expect(storedHost(home, id)).toMatchObject({ revokePending: true, retiredKeys: [{ entry: old!.split(' ').slice(0, 2).join(' '), file: KEYS }] });
  expect([storedHost(home, id)!.identityFile, storedHost(home, id)!.installedKey]).toEqual([undefined, undefined]);

  // known_hosts was cleared: the row's ssh asks about the host key, over the batch; refused, the host waits for later
  fs.writeFileSync(ssh.knownHosts, '');
  const overlay = await overlayPage(app);
  const dialog = batch(overlay, 'Replace the key on 1 host');
  const question = firstConnection(overlay, 'prod-1');
  await banner.getByRole('button', { name: 'Replace the key on 1 host', exact: true }).click();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(question).toBeVisible({ timeout: 180_000 });
  await expect(question.getByTestId('host-key-fingerprint')).toHaveText(`ED25519 ${await fixture.fingerprint()}`);
  await question.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(stateOf(dialog, id)).toHaveText('Later', { timeout: 60_000 });
  await expect(rowOf(dialog, id)).toContainText('prod-1 was not connected: its host key was not accepted. Damocles removes the old key the next time you connect to prod-1.');
  await expect(question).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await overlayClosed(app);
  expect(await userAuthorizedKeys(fixture)).toEqual([old]);

  // accepted, the batch goes on to the password, and the host ends with a key made now
  await banner.getByRole('button', { name: 'Replace the key on 1 host', exact: true }).click();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(question).toBeVisible({ timeout: 180_000 });
  await question.getByRole('button', { name: 'Connect', exact: true }).click();
  const field = rowOf(dialog, id).getByRole('textbox', { name: 'Password', exact: true });
  await expect(field).toBeVisible({ timeout: 180_000 });
  await field.fill(password);
  await rowOf(dialog, id).getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByTestId('replace-keys-summary')).toHaveText('prod-1 now signs in with a new key.', { timeout: 300_000 });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(banner).toBeHidden();
  const made = ownKeyLine(home, id);
  expect(made).not.toBe(old);
  expect(await userAuthorizedKeys(fixture)).toEqual([made]);
  expect(storedHost(home, id)).toMatchObject({ identityFile: ownKeyFile(home, id), installedKey: { entry: made.split(' ').slice(0, 2).join(' '), file: KEYS } });
  for (const gone of ['retiredKeys', 'revokePending']) expect(storedHost(home, id)).not.toHaveProperty(gone);

  // the batch left the host disconnected; the next connect signs in with the new key and asks nothing
  expect(await hostState(app, id)).not.toBe('connected');
  expect(await connectWith(app, id, 'prod-1', {})).toEqual([]);
  expect(await hostState(app, id)).toBe('connected');
  await shutdownHostDaemon(app, id, fixture);
});

test('S17 journey: build-01 connected, build-02 asks its password, gpu-01 unreachable, mac-mini fails until Try again', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const builds = await sshd('build-01', { config: CONFIG });
  // a ControlPath of its own: on macOS and Linux it would ride the master of build-01, the same address and user, and ask nothing
  ssh.addHost('build-02', builds, [...CONFIG, 'ControlPath /nonexistent/master']);
  const mac = await sshd('mac-mini', { config: CONFIG });
  const gpu = await sshd('gpu-target', { config: CONFIG });
  ssh.addBlock('gpu-01', ['HostName 127.0.0.1', `Port ${await freeLoopbackPort()}`, `User ${TARGET_USER}`, ...CONFIG]);
  const password = newPassword();
  await usePasswords(builds, { dev: password });
  await usePasswords(mac, { dev: password });
  const ids = ['h0e2ebuild01', 'h0e2ebuild02', 'h0e2egpu01', 'h0e2emacmini'] as const;
  await seedOwnKeys(home, [{ id: ids[0], name: 'build-01', fixture: builds }, { id: ids[1], name: 'build-02', fixture: builds }, { id: ids[2], name: 'gpu-01', fixture: gpu }, { id: ids[3], name: 'mac-mini', fixture: mac }]);
  // mac-mini's authorized_keys belongs to root: its old line cannot go until the admin gives it back
  await mac.sh(`chown root ${KEYS} && chmod 644 ${KEYS}`);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  expect(await connectWith(app, ids[0], 'build-01', {})).toEqual([]);
  for (const id of ids) dropKey(home, id);
  await focusCheck(app);

  const shell = await shellPage(app);
  const banner = markedBanner(shell);
  await expect(banner).toContainText('Anyone with a copy of those keys can sign in there: build-01, build-02, gpu-01, and 1 more.');
  await banner.getByRole('button', { name: 'Replace the keys on 4 hosts', exact: true }).click();
  const overlay = await overlayPage(app);
  const dialog = batch(overlay, 'Replace the keys on 4 hosts');
  await expect(dialog).toBeVisible();

  // the design's journey, by role and accessible name
  await overlay.getByRole('button', { name: 'Start', exact: true }).click();
  const field = overlay.getByRole('textbox', { name: 'Password', exact: true });
  await expect(field).toBeVisible({ timeout: 180_000 });
  await field.fill(password);
  await expect(field).toHaveValue(password);
  await overlay.getByRole('button', { name: 'Continue', exact: true }).click();
  // mac-mini asks for its password too, in its own row
  await expect(rowOf(dialog, ids[3]).getByRole('textbox', { name: 'Password', exact: true })).toBeVisible({ timeout: 300_000 });
  await rowOf(dialog, ids[3]).getByRole('textbox', { name: 'Password', exact: true }).fill(password);
  await rowOf(dialog, ids[3]).getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(overlay.getByText('2 of 4 hosts now sign in with new keys.', { exact: true })).toBeVisible({ timeout: 300_000 });
  await expect(overlay.getByText('1 host failed: Try again in its row, or Show log for the details.', { exact: true })).toBeVisible();
  await expect(rowOf(dialog, ids[3]).getByTestId('replace-keys-failure')).toContainText(`${KEYS} on mac-mini belongs to another account`);
  await expect(rowOf(dialog, ids[3]).getByTestId('command-box')).toContainText(`sudo chown dev '${KEYS}'`);
  await mac.sh(`chown ${TARGET_USER} ${KEYS} && chmod 600 ${KEYS}`);
  await overlay.getByRole('button', { name: 'Try again on mac-mini', exact: true }).click();
  // Try again connects mac-mini again: on macOS and Linux over its master connection, which asks nothing; Windows clients have none
  if (process.platform === 'win32') {
    await expect(rowOf(dialog, ids[3]).getByRole('textbox', { name: 'Password', exact: true })).toBeVisible({ timeout: 300_000 });
    await rowOf(dialog, ids[3]).getByRole('textbox', { name: 'Password', exact: true }).fill(password);
    await rowOf(dialog, ids[3]).getByRole('button', { name: 'Continue', exact: true }).click();
  }
  await expect(overlay.getByText('3 of 4 hosts now sign in with new keys.', { exact: true })).toBeVisible({ timeout: 300_000 });
  await overlay.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(overlay.getByRole('dialog', { name: 'Replace the keys on 4 hosts', exact: true })).toBeHidden();
  // in the app, the banner holds the batch's way back: gpu-01 alone is left
  await expect(banner.getByRole('button', { name: 'Replace the key on 1 host', exact: true })).toBeVisible();
  expect(await userAuthorizedKeys(mac)).toEqual([ownKeyLine(home, ids[3])]);
  expect(await userAuthorizedKeys(builds)).toEqual([ownKeyLine(home, ids[0]), ownKeyLine(home, ids[1])]);
  // the batch left both daemons running; the one of build-01 and build-02 keeps one connection per device, so build-02's turn ended build-01's
  expect(await connectWith(app, ids[0], 'build-01', {})).toEqual([]);
  expect(await connectWith(app, ids[3], 'mac-mini', {})).toEqual([]);
  await shutdownHostDaemon(app, ids[0], builds);
  await shutdownHostDaemon(app, ids[3], mac);
});

test('S17: Cancel before Start changes nothing; Show typed text; Escape while running stops after this host with the cancelled summary', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  ssh.addHost('prod-2', fixture, CONFIG);
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const ids = ['h0e2ecancelone', 'h0e2ecanceltwo'] as const;
  const old = await seedOwnKeys(home, [{ id: ids[0], name: 'prod-1', fixture }, { id: ids[1], name: 'prod-2', fixture }]);
  for (const id of ids) dropKey(home, id);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });

  // the launch check marked both
  const shell = await shellPage(app);
  const banner = markedBanner(shell);
  await expect(banner).toHaveAccessibleName('2 hosts still trust keys Damocles no longer has.');
  const overlay = await overlayPage(app);
  const dialog = batch(overlay, 'Replace the keys on 2 hosts');

  // Cancel before Start: the dialog goes, nothing ran, and the banner stays
  await banner.getByRole('button', { name: 'Replace the keys on 2 hosts', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('replace-keys-count')).toHaveText('2 hosts');
  await expect(stateOf(dialog, ids[0])).toHaveText('Waiting');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await overlayClosed(app);
  expect(await userAuthorizedKeys(fixture)).toEqual(old);
  await expect(banner).toBeVisible();

  // Start again; prod-1 asks its password, whose typed text the eye button shows
  await banner.getByRole('button', { name: 'Replace the keys on 2 hosts', exact: true }).click();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  const field = rowOf(dialog, ids[0]).getByRole('textbox', { name: 'Password', exact: true });
  await expect(field).toBeVisible({ timeout: 180_000 });
  await expect(rowOf(dialog, ids[0]).getByRole('list', { name: 'Steps on prod-1', exact: true })).toContainText('Connect to prod-1');
  await expect(dialog.getByTestId('replace-keys-count')).toHaveText('0 of 2 done');
  await field.fill(password);
  await expect(field).toHaveAttribute('type', 'password');
  const eye = rowOf(dialog, ids[0]).getByRole('button', { name: 'Show typed text', exact: true });
  await eye.click();
  await expect(field).toHaveAttribute('type', 'text');
  await expect(eye).toHaveAttribute('aria-pressed', 'true');

  // Escape while running is Cancel after this host: it waits for prod-1, then stops
  await field.focus();
  await overlay.keyboard.press('Escape');
  const stopping = dialog.getByRole('button', { name: 'Stopping after prod-1...', exact: true });
  await expect(stopping).toBeVisible();
  await expect(stopping).toHaveAttribute('aria-disabled', 'true');
  await rowOf(dialog, ids[0]).getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(dialog.getByTestId('replace-keys-summary')).toHaveText('Stopped after prod-1. 1 of 2 hosts now sign in with new keys; the hosts it did not reach still trust their old keys, and the banner stays.', { timeout: 300_000 });
  await expect(stateOf(dialog, ids[0])).toHaveText('Replaced');
  await expect(stateOf(dialog, ids[1])).toHaveText('Not started');
  expect(await userAuthorizedKeys(fixture)).toEqual([old[1], ownKeyLine(home, ids[0])]);
  expect(storedHost(home, ids[1])).toMatchObject({ revokePending: true });
  await expect(dialog.getByRole('button', { name: 'Close', exact: true })).toBeFocused();
  await overlay.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(banner).toHaveAccessibleName('1 host still trusts a key Damocles no longer has.');

  // Not now hides the banner for this run
  await banner.getByRole('button', { name: 'Not now', exact: true }).click();
  await expect(banner).toBeHidden();
  // the batch left prod-1 disconnected with its daemon running
  expect(await connectWith(app, ids[0], 'prod-1', {})).toEqual([]);
  await shutdownHostDaemon(app, ids[0], fixture);
});

test('S18 card and D23: Replace the key now on a connected card; a removal another account\'s file refuses shows the fix, Try again and Show log', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  ssh.addHost('prod-2', fixture, CONFIG);
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const ids = ['h0e2ecardone', 'h0e2ecardtwo'] as const;
  const old = await seedOwnKeys(home, [{ id: ids[0], name: 'prod-1', fixture }, { id: ids[1], name: 'prod-2', fixture }]);
  // prod-1's key went before this launch, and authorized_keys now belongs to root
  dropKey(home, ids[0]);
  // readable, so the removal finds the line and refuses on the owner alone
  await fixture.sh(`chown root ${KEYS} && chmod 644 ${KEYS}`);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });

  // offline, the notice has no button: the footer's Connect removes the key
  let { overlay, card } = await openCard(app, 'prod-1');
  let trusted = oldKeyNotice(card, 'oldKeyTrusted');
  await expect(trusted).toHaveText('prod-1 still trusts a key Damocles no longer has. Damocles removes it the next time you connect to prod-1.');
  await expect(trusted.getByRole('button')).toHaveCount(0);
  await expect(card.getByTestId('host-card-sign-in')).toHaveText('Signs in with a password');
  await expect(card.getByRole('button', { name: 'Set up passwordless login', exact: true })).toHaveCount(0);
  await closeConnect(overlay);

  // the connect's removal meets a file another account owns: the mark stays, with the cause and the admin's command
  expect(await connectWith(app, ids[0], 'prod-1', { [PASSWORD_PROMPT]: { answer: password } })).toEqual([PASSWORD_PROMPT]);
  ({ overlay, card } = await openCard(app, 'prod-1'));
  trusted = oldKeyNotice(card, 'oldKeyTrusted');
  const failure = trusted.getByTestId('old-key-failure');
  await expect(failure).toHaveAttribute('data-code', 'ownership');
  await expect(failure.getByTestId('old-key-failure-text')).toHaveText(OWNERSHIP_TEXT);
  await expect(failure.getByTestId('command-box')).toContainText(`sudo chown dev '${KEYS}'`);
  expect(await userAuthorizedKeys(fixture)).toEqual(old);
  expect(storedHost(home, ids[0])).toMatchObject({ revokePending: true });

  // fixed on the host, Try again removes the line alone; the notice becomes the success line
  await fixture.sh(`chown ${TARGET_USER} ${KEYS} && chmod 600 ${KEYS}`);
  await failure.getByRole('button', { name: 'Try again', exact: true }).click();
  const removed = oldKeyNotice(card, 'oldKeyRemoved');
  await expect(removed).toContainText(`Removed the old key from ${KEYS}.`);
  await expect(card.getByRole('heading', { level: 2, name: 'prod-1' })).toBeFocused();
  expect(await userAuthorizedKeys(fixture)).toEqual([old[1]]);
  expect(storedHost(home, ids[0])).not.toHaveProperty('revokePending');

  // Show log lists each try of the removal
  await card.getByRole('button', { name: 'Show log', exact: true }).last().click();
  await connectDialogClosed(overlay);
  const shell = await shellPage(app);
  await editorTab(shell, 'prod-1: ssh output').click();
  const document = shell.getByRole('tabpanel', { name: 'prod-1: ssh output' });
  await expect(document).toContainText('== Remove the old key ==');
  await expect(document).toContainText('ownership');
  await expect(document).toContainText(`removed the own key line in ${KEYS}`);

  // prod-2 signs in with its key; its key file then goes while it is connected: Replace the key now opens the batch on it alone
  expect(await connectWith(app, ids[1], 'prod-2', {})).toEqual([]);
  dropKey(home, ids[1]);
  await focusCheck(app);
  ({ overlay, card } = await openCard(app, 'prod-2'));
  await oldKeyNotice(card, 'oldKeyTrusted').getByRole('button', { name: 'Replace the key now', exact: true }).click();
  const dialog = batch(overlay, 'Replace the key on 1 host');
  await expect(dialog).toBeVisible();
  await expect(rowOf(dialog, ids[1])).toBeVisible();
  await dialog.getByRole('button', { name: 'Start', exact: true }).click();
  await expect(dialog.getByTestId('replace-keys-summary')).toHaveText('prod-2 now signs in with a new key.', { timeout: 300_000 });
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await userAuthorizedKeys(fixture)).toEqual([ownKeyLine(home, ids[1])]);
  expect(await hostState(app, ids[1])).toBe('connected');
  await closeConnect(overlay);
  // one daemon serves both records of the account; prod-2's record is the one still connected to it
  await shutdownHostDaemon(app, ids[1], fixture);
});

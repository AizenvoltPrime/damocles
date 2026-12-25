import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Locator } from '@playwright/test';
import { editorTab } from '../desktop/support/editor';
import type { HermeticHome } from '../desktop/support/hermetic';
import { shellPage } from '../desktop/support/shell';
import { answerDialogs } from '../desktop/support/ui';
import { closeConnect, connectDialogClosed, hostCard, openCard, openConnect, openInBrowser } from './support/connect-ui';
import { newPassword, userAuthorizedKeys, usePasswords } from './support/credentials';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { makeDamoclesKey, ownKeyLine, seedLegacyHosts, sharedKeyFile } from './support/damocles-keys';
import { connectAnswering, PASSWORD_PROMPT, recordedNoticeSteps, recordNoticeSteps, removeServerDialog, sshFingerprint, storedHost } from './support/host-settings-ui';
import { expect, remoteEnv, SSH_TAG, test } from './support/remote';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// D18, D13; S15 and S9: host records an older Damocles set up with the one key every record shared, and their move to keys of
// their own.
const APP = '/srv/app';
const KEYS = `${TARGET_HOME}/.ssh/authorized_keys`;
const CONFIG = ['PreferredAuthentications publickey,password'];
const NOTICE = 'signs in with a key that every host shared in older Damocles versions';
const REMOVE_SHARED = 'Remove the shared key from ~/.ssh/authorized_keys';

// The shared key as an older Damocles made it on this computer, and its line in the account's authorized_keys.
async function sharedKey(home: Pick<HermeticHome, 'damoclesDir'>, fixture: SshdFixture): Promise<string> {
  const line = await makeDamoclesKey(sharedKeyFile(home));
  await fixture.sh(`umask 077 && mkdir -p ${TARGET_HOME}/.ssh && cat >> ${KEYS}`, TARGET_USER, `${line}\n`);
  return line;
}

// The first connect of a host, answering the prompts given, which opens /srv/app as its project.
async function connectFirst(app: ElectronApplication, hostId: string, name: string, answers: Parameters<typeof connectAnswering>[4]): Promise<string[]> {
  const connect = await openConnect(app);
  const asked = await connectAnswering(app, connect, hostId, () => hostCard(connect, name).click(), answers);
  await openInBrowser(connect, name, APP);
  return asked;
}

const notices = (card: Locator): Locator => card.getByRole('list', { name: 'Notices', exact: true });
const sharedNotice = (card: Locator): Locator => card.locator('[data-testid="host-notice"][data-code="sharedKey"]');

test('two legacy records on one account: moving one to its own key takes the shared line away, the other then shows keyRefused and moves too, and the shared key leaves this computer', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  ssh.addHost('prod-2', fixture, CONFIG);
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const shared = await sharedKey(home, fixture);
  const [first, second] = ['h0e2esharedone', 'h0e2esharedtwo'] as const;
  seedLegacyHosts(home, [{ id: first, name: 'prod-1' }, { id: second, name: 'prod-2' }], shared, KEYS);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await answerDialogs(app, { 'on prod-1?': 'Trust Folder', 'on prod-2?': 'Trust Folder' });

  // prod-1 signs in with the shared key, asking nothing
  const before = (await fixture.authentications()).length;
  expect(await connectFirst(app, first, 'prod-1', {})).toEqual([]);
  expect((await fixture.authentications()).slice(before)).toContain(`Accepted publickey dev ${sshFingerprint(shared)}`);

  // S9: while its key box is ticked, Remove Damocles server names the other record still on the shared key; Cancel is
  // focused and Escape answers it
  let { overlay, card } = await openCard(app, 'prod-1');
  await card.getByRole('button', { name: 'Remove Damocles server...', exact: true }).click();
  const removal = removeServerDialog(overlay);
  await expect(removal).toHaveAccessibleName('Remove the Damocles server from prod-1?');
  await expect(removal.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  const note = removal.getByTestId('remove-server-shared-key');
  await expect(note).toHaveText('prod-2 also signs in with the key Damocles used to share between hosts. If it signs in to the same account as prod-1, it asks for a password after this until you set up passwordless login for it again.');
  await removal.getByRole('checkbox', { name: 'Remove the key Damocles installed', exact: true }).click();
  await expect(note).toBeHidden();
  await removal.getByRole('checkbox', { name: 'Remove the key Damocles installed', exact: true }).click();
  await expect(note).toBeVisible();
  await overlay.keyboard.press('Escape');
  await expect(removal).toBeHidden();
  await expect(card).toBeVisible();

  // S15's journey: the notice holds the only setup action, runs the four steps, then leaves with focus on the card heading
  await expect(notices(card)).toContainText(NOTICE);
  await expect(card.getByRole('button', { name: 'Set up passwordless login', exact: true })).toHaveCount(0);
  await expect(card.getByTestId('host-card-sign-in')).toHaveText('Signs in with your SSH key');
  await recordNoticeSteps(overlay, 'sharedKey');
  await card.getByRole('button', { name: 'Move to its own key', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Move to its own key', exact: true })).toBeHidden();
  await expect(card.getByRole('list', { name: 'Setting up passwordless login on prod-1', exact: true })).toContainText(REMOVE_SHARED);
  await expect(card.getByText('prod-1 now signs in with its own key.', { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(card.getByText(`Removed the old key from ${KEYS}.`, { exact: true })).toBeVisible();
  await expect(notices(card)).toBeHidden();
  await expect(card.getByText('Signs in with your SSH key', { exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { level: 2, name: 'prod-1' })).toBeFocused();
  // the fourth step ran only after the first three were done
  const seen = await recordedNoticeSteps(overlay);
  expect(seen).toContain('done,done,done,running');
  expect(seen.filter((steps) => steps.endsWith(',running') || steps.endsWith(',done')).every((steps) => steps.startsWith('done,done,done,'))).toBe(true);

  // on the host the shared line is gone and prod-1's own is there; prod-2 still holds the shared key, so it stays here
  const firstKey = ownKeyLine(home, first);
  expect(await userAuthorizedKeys(fixture)).toEqual([firstKey]);
  expect(storedHost(home, first)).toMatchObject({ identityFile: path.join(home.damoclesDir, 'ssh', `id_ed25519-${first}`), installedKey: { entry: firstKey.split(' ').slice(0, 2).join(' ') } });
  expect(storedHost(home, first)).not.toHaveProperty('sharedInstalledKey');
  expect(storedHost(home, second)).toMatchObject({ identityFile: sharedKeyFile(home), sharedInstalledKey: { file: KEYS } });
  expect(fs.existsSync(sharedKeyFile(home))).toBe(true);
  await closeConnect(overlay);
  await shutdownHostDaemon(app, first, fixture);

  // prod-2 offers the shared key, which the host no longer takes: the password signs in and the card says keyRefused
  expect(await connectFirst(app, second, 'prod-2', { [PASSWORD_PROMPT]: { answer: password } })).toEqual([PASSWORD_PROMPT]);
  ({ overlay, card } = await openCard(app, 'prod-2'));
  const refused = card.locator('[data-testid="host-notice"][data-code="keyRefused"]');
  await expect(refused).toContainText("prod-2 asked for a password instead of taking Damocles' key");
  // keyRefused holds the same setup, so the sharedKey notice gives way to it
  await expect(sharedNotice(card)).toHaveCount(0);
  await refused.getByRole('button', { name: 'Set up again', exact: true }).click();
  await expect(card.getByRole('list', { name: 'Setting up passwordless login on prod-2', exact: true })).toContainText(REMOVE_SHARED);
  await expect(card.getByTestId('passwordless-done')).toHaveText('Passwordless login works on prod-2 again.', { timeout: 120_000 });
  // its shared line was already gone, so nothing says it was removed
  await expect(card.getByTestId('passwordless-removed-shared')).toHaveCount(0);
  await expect(card.getByRole('heading', { level: 2, name: 'prod-2' })).toBeFocused();
  await closeConnect(overlay);

  // both records have keys of their own, the shared slot went with the line, and the shared pair left this computer
  const secondKey = ownKeyLine(home, second);
  expect(await userAuthorizedKeys(fixture)).toEqual([firstKey, secondKey]);
  expect(storedHost(home, second)).not.toHaveProperty('sharedInstalledKey');
  expect(storedHost(home, second)!.identityFile).toBe(path.join(home.damoclesDir, 'ssh', `id_ed25519-${second}`));
  expect([fs.existsSync(sharedKeyFile(home)), fs.existsSync(`${sharedKeyFile(home)}.pub`)]).toEqual([false, false]);
  await shutdownHostDaemon(app, second, fixture);
});

test('S15 states: offline asks to connect first; a failed check says nothing was removed, with Try again and Show log in the notice; a line that cannot go leaves the notice with the warning line', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  await usePasswords(fixture, { dev: newPassword() });
  const shared = await sharedKey(home, fixture);
  const hostId = 'h0e2esharedstates';
  seedLegacyHosts(home, [{ id: hostId, name: 'prod-1' }], shared, KEYS);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await answerDialogs(app, { 'on prod-1?': 'Trust Folder' });

  // offline: the notice says to connect first and offers nothing; Safety offers no setup of its own
  let { overlay, card } = await openCard(app, 'prod-1');
  await expect(card.getByTestId('host-card-status')).toHaveText('Not connected');
  await expect(sharedNotice(card)).toHaveText(`prod-1 ${NOTICE}. Move it to a key of its own; Damocles then removes the shared key from this host. Connect, then move it to its own key.`);
  await expect(sharedNotice(card).getByRole('button')).toHaveCount(0);
  await expect(card.getByTestId('passwordless')).toHaveCount(0);
  await expect(card.getByTestId('host-card-sign-in')).toHaveText('Signs in with your SSH key');
  await closeConnect(overlay);

  // failed: the check fails under a home other users can write; the box says the shared key still works, step 4 waits
  expect(await connectFirst(app, hostId, 'prod-1', {})).toEqual([]);
  await fixture.sh(`chmod o+w ${TARGET_HOME}`);
  ({ overlay, card } = await openCard(app, 'prod-1'));
  let notice = sharedNotice(card);
  await notice.getByRole('button', { name: 'Move to its own key', exact: true }).click();
  const failure = notice.getByTestId('passwordless-failure');
  await expect(failure).toHaveAttribute('data-code', 'unsafeWritable', { timeout: 120_000 });
  await expect(failure.getByTestId('passwordless-shared-untouched')).toHaveText('Nothing was removed: prod-1 still signs in with the shared key.');
  expect(await notice.locator('[data-testid="passwordless-step"]').evaluateAll((steps) => steps.map((step) => `${step.getAttribute('data-step')}:${step.getAttribute('data-state')}`))).toEqual(['generate:done', 'install:done', 'verify:failed', 'removeShared:pending']);
  expect(await userAuthorizedKeys(fixture)).toContain(shared);

  // Try again inside the notice: the box goes while the steps run, then the same cause comes back with focus on Try again
  await notice.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(failure).toHaveCount(0);
  await expect(failure).toHaveAttribute('data-code', 'unsafeWritable', { timeout: 120_000 });
  await expect(notice.getByRole('button', { name: 'Try again', exact: true })).toBeFocused();
  expect(await userAuthorizedKeys(fixture)).toContain(shared);

  // Show log opens S10's section, with the fourth step waiting
  await failure.getByRole('button', { name: 'Show log', exact: true }).click();
  await connectDialogClosed(overlay);
  const shell = await shellPage(app);
  await editorTab(shell, 'prod-1: ssh output').click();
  const document = shell.getByRole('tabpanel', { name: 'prod-1: ssh output' });
  await expect(document).toContainText(/Remove\sthe\sshared\skey\sfrom\s~\/\.ssh\/authorized_keys\s\.+\swaiting/);

  // partial: the home is fixed, and authorized_keys now leads into a folder only root may write, so its rewrite fails
  await fixture.sh(`chmod go-w ${TARGET_HOME}`, TARGET_USER);
  await fixture.sh(`mkdir -m 755 /srv/keys && mv ${KEYS} /srv/keys/dev && chown ${TARGET_USER} /srv/keys/dev && chmod 600 /srv/keys/dev && ln -s /srv/keys/dev ${KEYS} && chown -h ${TARGET_USER} ${KEYS}`);
  ({ overlay, card } = await openCard(app, 'prod-1'));
  notice = sharedNotice(card);
  await recordNoticeSteps(overlay, 'sharedKey');
  await notice.getByRole('button', { name: 'Move to its own key', exact: true }).click();
  await expect(card.getByText('prod-1 now signs in with its own key.', { exact: true })).toBeVisible({ timeout: 120_000 });
  const kept = card.getByTestId('passwordless-shared-kept');
  await expect(kept).toHaveText(new RegExp(`^The shared key is still in ${KEYS.replace(/[./]/g, '\\$&')} on prod-1: .*permission denied.*\\. Remove Damocles server removes it later\\.$`));
  await expect(card.getByTestId('host-card-safety').locator('[role="alert"]')).toHaveCount(0);
  await expect(notices(card)).toBeHidden();
  await expect(card.getByRole('heading', { level: 2, name: 'prod-1' })).toBeFocused();
  const seen = await recordedNoticeSteps(overlay);
  expect(seen).toContain('done,done,done,running');
  // the record keeps the slot for Remove Damocles server; it no longer signs in with the shared key, so the pair goes here
  expect(storedHost(home, hostId)).toMatchObject({ identityFile: path.join(home.damoclesDir, 'ssh', `id_ed25519-${hostId}`), sharedInstalledKey: { file: KEYS } });
  expect(await userAuthorizedKeys(fixture)).toEqual([shared, ownKeyLine(home, hostId)]);
  expect(fs.existsSync(sharedKeyFile(home))).toBe(false);

  // Show log after the run tells where the shared key stayed
  await card.getByRole('button', { name: 'Show log', exact: true }).last().click();
  await connectDialogClosed(overlay);
  // a second Show log opens the document afresh beside the first
  await editorTab(shell, 'prod-1: ssh output').last().click();
  await expect(document).toContainText(/Remove\sthe\sshared\skey\sfrom\s~\/\.ssh\/authorized_keys\s\.+\snot\sfinished/);
  await expect(document).toContainText(/The\sshared\skey\sis\sstill\sin\s\/home\/dev\/\.ssh\/authorized_keys:/);
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S9 journey with 32 other hosts on the shared key: the note gives the count and a list that scrolls by keyboard, the box toggles it, and Remove server runs', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1', { config: CONFIG });
  await usePasswords(fixture, { dev: newPassword() });
  const shared = await sharedKey(home, fixture);
  const hostId = 'h0e2esharedmany';
  const others = Array.from({ length: 32 }, (_, index) => ({ id: `h0e2eother${String(index).padStart(2, '0')}`, name: `other-${String(index).padStart(2, '0')}` }));
  seedLegacyHosts(home, [{ id: hostId, name: 'prod-1' }, ...others], shared, KEYS);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  await answerDialogs(app, { 'on prod-1?': 'Trust Folder' });
  expect(await connectFirst(app, hostId, 'prod-1', {})).toEqual([]);

  const { overlay, card } = await openCard(app, 'prod-1');
  await card.getByRole('button', { name: 'Remove Damocles server...', exact: true }).click();
  const removal = removeServerDialog(overlay);
  await expect(removal).toHaveAccessibleName('Remove the Damocles server from prod-1?');
  await expect(removal.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  const note = removal.getByTestId('remove-server-shared-key');
  await expect(note).toContainText('32 other hosts also sign in with the key Damocles used to share between hosts. Those that sign in to the same account as prod-1 ask for a password after this until you set up passwordless login for them again:');
  const list = note.getByRole('list', { name: 'Hosts that use the shared key', exact: true });
  await expect(list.getByRole('listitem')).toHaveCount(32);
  const last = list.getByRole('listitem').last();
  await expect(last).toHaveText('other-31');
  // past six rows the list scrolls in its own box, which the keyboard reaches
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(last).not.toBeInViewport();
  await list.focus();
  await overlay.keyboard.press('End');
  await expect(last).toBeInViewport();
  expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

  // the journey: unticked the note goes, ticked it is back; Cancel; open again and Remove server
  await removal.getByRole('checkbox', { name: 'Remove the key Damocles installed', exact: true }).click();
  await expect(note).toBeHidden();
  await removal.getByRole('checkbox', { name: 'Remove the key Damocles installed', exact: true }).click();
  await expect(note).toBeVisible();
  await removal.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(removal).toBeHidden();
  await card.getByRole('button', { name: 'Remove Damocles server...', exact: true }).click();
  await expect(removal).toBeVisible();
  await removal.getByRole('button', { name: 'Remove server', exact: true }).click();
  await expect(card.getByText('Removing the Damocles server from prod-1', { exact: false })).toBeVisible();
  await expect(card.getByTestId('remove-server-result')).toHaveRole('status', { timeout: 120_000 });
  await expect.poll(() => fixture.userProcesses(), { timeout: 30_000 }).toEqual([]);
  // the shared line went with the box ticked, and prod-1's record let go of the shared key, which the others still use
  expect(await userAuthorizedKeys(fixture)).toEqual([]);
  expect(storedHost(home, hostId)).not.toHaveProperty('sharedInstalledKey');
  expect(fs.existsSync(sharedKeyFile(home))).toBe(true);
});

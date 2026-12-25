import type { ElectronApplication, Locator } from '@playwright/test';
import type { DesktopApp } from '../desktop/support/app';
import type { HermeticHome } from '../desktop/support/hermetic';
import { answerDialogs } from '../desktop/support/ui';
import { closeConnect, hostCard, openCard, openConnect, openInBrowser } from './support/connect-ui';
import { newPassword, userAuthorizedKeys, usePasswords } from './support/credentials';
import { serverProcesses, shutdownHostDaemon } from './support/daemon-teardown';
import { connectAnswering, PASSWORD_PROMPT, recordedNoticeSteps, recordNoticeSteps, sshFingerprint, storedHost } from './support/host-settings-ui';
import { addHost, control, expect, hostNamed, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// S8: a saved Damocles key the host no longer takes. The key's line goes from authorized_keys after the setup, so the next
// connect falls back to the password, and the card says so.
const APP = '/srv/app';
const NOTICE_TEXT = "prod-1 asked for a password instead of taking Damocles' key, so passwordless login no longer works there.";

interface RefusedHost {
  readonly app: ElectronApplication;
  readonly hostId: string;
  readonly password: string;
  readonly publicKey: string;
}

// Connects with the password, answering the prompts given; the first connect opens /srv/app, a later one closes the folder
// browser, as /srv/app is already a project.
async function connectWith(app: ElectronApplication, hostId: string, answers: Parameters<typeof connectAnswering>[4], first = false): Promise<string[]> {
  const connect = await openConnect(app);
  const asked = await connectAnswering(app, connect, hostId, () => hostCard(connect, 'prod-1').click(), answers);
  if (first) await openInBrowser(connect, 'prod-1', APP);
  else await closeConnect(connect);
  return asked;
}
const connectWithPassword = (app: ElectronApplication, hostId: string, password: string, first = false): Promise<string[]> =>
  connectWith(app, hostId, { [PASSWORD_PROMPT]: { answer: password } }, first);

// A password-only sshd; passwordless login set up from the card; then the key's line removed on the host and a new connect,
// which asks for the password and raises the notice.
async function refusedKey(fixture: SshdFixture, home: Pick<HermeticHome, 'userData'>, launch: (options: { env: Record<string, string> }) => Promise<DesktopApp>, env: Record<string, string>): Promise<RefusedHost> {
  const password = newPassword();
  await usePasswords(fixture, { dev: password });
  const { app } = await launch({ env });
  await answerDialogs(app, { 'on prod-1?': 'Trust Folder' });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  const host = await hostNamed(app, 'prod-1');
  expect(await connectWithPassword(app, hostId, password, true)).toEqual([PASSWORD_PROMPT]);
  await remoteProjectKey(app, host, APP);

  const { overlay, card } = await openCard(app);
  await card.getByRole('button', { name: 'Set up passwordless login', exact: true }).click();
  await expect(card.getByTestId('passwordless-done')).toHaveText('Passwordless login works on prod-1.', { timeout: 120_000 });
  await closeConnect(overlay);
  expect(storedHost(home, hostId)?.identityFile).toBeDefined();
  const publicKey = (await userAuthorizedKeys(fixture)).find((line) => line.includes(' damocles@'))!;
  expect(publicKey).toBeDefined();

  // the host no longer takes the key: its line goes, the file stays the user's
  await fixture.sh(`sed -i '/ damocles@/d' ${TARGET_HOME}/.ssh/authorized_keys`, TARGET_USER);
  expect((await userAuthorizedKeys(fixture)).filter((line) => line.includes(' damocles@'))).toEqual([]);
  await shutdownHostDaemon(app, hostId, fixture);
  expect(await connectWithPassword(app, hostId, password)).toEqual([PASSWORD_PROMPT]);
  return { app, hostId, password, publicKey };
}

const notices = (card: Locator): Locator => card.getByRole('list', { name: 'Notices', exact: true });
const refusedNotice = (card: Locator): Locator => card.locator('[data-testid="host-notice"][data-code="keyRefused"]');
const signIn = (card: Locator): Locator => card.getByTestId('host-card-sign-in');

test('S8 journey: a key the host no longer takes shows keyRefused; Set up again runs inside the notice, which leaves on success with focus on the card heading, and the next connect asks nothing', { tag: SSH_TAG }, async ({ home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1', { config: ['PreferredAuthentications publickey,password'] });
  const { app, hostId, publicKey } = await refusedKey(fixture, home, launch, remoteEnv(ssh, mirror));
  const { overlay, card } = await openCard(app);

  await expect(notices(card)).toContainText("asked for a password instead of taking Damocles' key");
  await expect(refusedNotice(card)).toContainText(NOTICE_TEXT);
  await expect(signIn(card)).toHaveText('Signs in with a password');
  // the notice holds the only setup action
  await expect(card.getByRole('button', { name: 'Set up passwordless login', exact: true })).toHaveCount(0);

  await recordNoticeSteps(overlay, 'keyRefused');
  await card.getByRole('button', { name: 'Set up again', exact: true }).click();
  await expect(card.getByRole('button', { name: 'Set up again', exact: true })).toBeHidden();
  await expect(card.getByRole('list', { name: 'Setting up passwordless login on prod-1', exact: true })).toContainText('Sign in again with the key');
  await expect(card.getByText('Passwordless login works on prod-1 again.', { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(notices(card)).toBeHidden();
  await expect(card.getByText('Signs in with your SSH key', { exact: true })).toBeVisible();
  await expect(card.getByRole('heading', { level: 2, name: 'prod-1' })).toBeFocused();
  expect((await recordedNoticeSteps(overlay)).some((steps) => steps.includes('running'))).toBe(true);
  // the steps showed inside the notice and never in Safety
  await expect(card.getByTestId('host-card-safety').getByTestId('passwordless-step')).toHaveCount(0);

  // the key is back on the host, and a connect that signs in with it asks nothing and shows no notice
  expect((await userAuthorizedKeys(fixture)).filter((line) => line === publicKey)).toHaveLength(1);
  await closeConnect(overlay);
  await shutdownHostDaemon(app, hostId, fixture);
  const before = (await fixture.authentications()).length;
  expect(await connectWith(app, hostId, {})).toEqual([]);
  expect((await fixture.authentications()).slice(before)).toEqual([`Accepted publickey dev ${sshFingerprint(publicKey)}`]);
  const again = await openCard(app);
  await expect(refusedNotice(again.card)).toHaveCount(0);
  await expect(signIn(again.card)).toHaveText('Signs in with your SSH key');
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S8 over a live master: a reconnect riding the master the password signed in asks nothing and keeps the notice', { tag: SSH_TAG }, async ({ home, launch, mirror, ssh, sshd }) => {
  test.skip(process.platform === 'win32', 'Win32-OpenSSH has no master connections');
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1', { config: ['PreferredAuthentications publickey,password'] });
  const { app, hostId } = await refusedKey(fixture, home, launch, remoteEnv(ssh, mirror));

  // the daemon goes and the master the password signed in stays for ControlPersist
  await control(app, hostId, 'shutdownNow');
  await expect.poll(() => serverProcesses(fixture), { timeout: 30_000 }).toEqual([]);
  const before = (await fixture.authentications()).length;
  expect(await connectWith(app, hostId, {})).toEqual([]);
  expect((await fixture.authentications()).slice(before)).toEqual([]);
  const { overlay, card } = await openCard(app);
  await expect(refusedNotice(card)).toContainText(NOTICE_TEXT);
  await expect(signIn(card)).toHaveText('Signs in with a password');
  await closeConnect(overlay);
  await shutdownHostDaemon(app, hostId, fixture);
});

test('S8 states: offline asks to connect first; a failed Set up again shows its cause, Copy and Try again inside the notice; after the fix Try again ends it', { tag: SSH_TAG }, async ({ clipboard, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1', { config: ['PreferredAuthentications publickey,password'] });
  const { app, hostId, password } = await refusedKey(fixture, home, launch, remoteEnv(ssh, mirror));

  // offline: the notice stays from the connect that raised it, says to connect first, and offers nothing
  await shutdownHostDaemon(app, hostId, fixture);
  let { overlay, card } = await openCard(app);
  await expect(card.getByTestId('host-card-status')).toHaveText('Not connected');
  await expect(refusedNotice(card)).toHaveText(`${NOTICE_TEXT} Connect, then set it up again.`);
  await expect(refusedNotice(card).getByRole('button')).toHaveCount(0);
  await expect(card.getByTestId('passwordless')).toHaveCount(0);
  await expect(signIn(card)).toHaveText('Signs in with a password');
  await closeConnect(overlay);

  // connected again with the password: the notice is back with its button; a home other users can write fails the check
  expect(await connectWithPassword(app, hostId, password)).toEqual([PASSWORD_PROMPT]);
  await fixture.sh(`chmod o+w ${TARGET_HOME}`);
  await clipboard.writeText(app, '');
  ({ overlay, card } = await openCard(app));
  const notice = refusedNotice(card);
  await notice.getByRole('button', { name: 'Set up again', exact: true }).click();
  const failure = notice.getByTestId('passwordless-failure');
  await expect(failure).toHaveAttribute('data-code', 'unsafeWritable', { timeout: 120_000 });
  await expect(failure).toHaveAttribute('role', 'alert');
  await expect(notice.locator('[data-testid="passwordless-step"]')).toHaveCount(3);
  expect(await notice.locator('[data-testid="passwordless-step"]').evaluateAll((steps) => steps.map((step) => step.getAttribute('data-state')))).toEqual(['done', 'done', 'failed']);
  const command = `chmod go-w '${TARGET_HOME}'`;
  await expect(failure.getByTestId('command-box').locator('code')).toHaveText(command);

  // Copy inside the notice
  await failure.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(notice.getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
  expect(await clipboard.readText(app)).toBe(command);
  await expect(notice.getByRole('button', { name: 'Copy', exact: true })).toBeVisible({ timeout: 5_000 });

  // Try again inside the notice: the box goes while the steps run, then the same cause comes back with focus on Try again
  await notice.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(failure).toHaveCount(0);
  await expect(failure).toHaveAttribute('data-code', 'unsafeWritable', { timeout: 120_000 });
  await expect(notice.getByRole('button', { name: 'Try again', exact: true })).toBeFocused();
  await expect(card.getByTestId('host-card-safety').getByTestId('passwordless')).toHaveCount(0);

  // the command run as the user makes Try again pass: the notice leaves and focus goes to the card heading
  await fixture.sh(command, TARGET_USER);
  await notice.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(card.getByTestId('passwordless-done')).toHaveText('Passwordless login works on prod-1 again.', { timeout: 120_000 });
  await expect(refusedNotice(card)).toHaveCount(0);
  await expect(card.getByRole('heading', { level: 2, name: 'prod-1' })).toBeFocused();
  await expect(signIn(card)).toHaveText('Signs in with your SSH key');
  await closeConnect(overlay);
  await shutdownHostDaemon(app, hostId, fixture);
});

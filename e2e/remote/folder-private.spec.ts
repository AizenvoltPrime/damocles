import { expectNoAxeViolations } from '../desktop/support/axe';
import { failureAlert } from './support/connect-ui';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { refusedConnect } from './support/repair-ui';
import { addHost, expect, hostNamed, lastConnectStep, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { installedVersion, LINUX_TARGET } from './support/release-mirror';
import { DEPLOY_USER, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// ~/.damocles on the target: created private on every connect, and refused with its class while another account can reach it.
const DATA = `${TARGET_HOME}/.damocles`;

/** Whether the target holds any installed server version. */
async function installedAny(fixture: SshdFixture): Promise<boolean> {
  return (await fixture.sh(`ls -A ${DATA}/server 2>/dev/null | grep -c -- '-linux-' || true`, TARGET_USER)).trim() !== '0';
}

test('a home whose default ACL lets another account in still gets a ~/.damocles only its user reaches, with the server installed in it', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  const fixture = await sshd('prod-1');
  // as an administrator grants a colleague into dev's home and everything made in it
  await fixture.sh(`setfacl -m u:${DEPLOY_USER}:rwx,d:u:${DEPLOY_USER}:rwx ${TARGET_HOME}`);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, '/srv/app');
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, '/srv/app');
  const version = `${DATA}/server/${installedVersion(LINUX_TARGET)}`;
  for (const folder of [DATA, `${DATA}/server`, version]) {
    expect(await fixture.sh(`stat -c %a '${folder}'`, TARGET_USER), folder).toBe('700\n');
  }
  // nothing inherits the home's named entry, what the running server wrote included
  expect(await fixture.sh(`getfacl -R -P -s -p ${DATA} | grep '^# file' || true`, TARGET_USER)).toBe('');
  expect(await fixture.sh(`ls ${DATA} > /dev/null 2>&1 && echo listed || echo refused`, DEPLOY_USER)).toBe('refused\n');
  await shutdownHostDaemon(app, hostId, fixture);
});

test('a ~/.damocles other accounts can read stops the connect as read, naming every account as the cause, and installs nothing', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  const fixture = await sshd('prod-1');
  await fixture.sh(`mkdir -m 755 ${DATA}`, TARGET_USER);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const overlay = await refusedConnect(app);
  const alert = failureAlert(overlay);
  await expect(alert).toHaveAttribute('data-code', 'folderNotPrivate');
  await expect(alert).toContainText(`Other accounts on prod-1 can read ${DATA}, so Damocles did not start there.`);
  await expect(alert.getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA} can be read by every account.`);
  for (const name of ['Retry', 'Show log', 'Edit host']) await expect(overlay.locator('[data-failure-actions]').getByRole('button', { name, exact: true })).toBeVisible();
  await expectNoAxeViolations(overlay, '[role="dialog"]');
  expect(mirror.downloads).toEqual([]);
  expect(await installedAny(fixture)).toBe(false);
});

test('a ~/.damocles file another account may change through an ACL stops the connect as write, naming the file and the account', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  const fixture = await sshd('prod-1');
  await fixture.sh([
    `mkdir -m 700 ${DATA} ${DATA}/server`,
    `(umask 077 && printf '{}' > ${DATA}/hooks.json)`,
    `setfacl -m u:${DEPLOY_USER}:r-x ${DATA}`,
    `setfacl -m u:${DEPLOY_USER}:rw- ${DATA}/hooks.json`,
  ].join(' && '), TARGET_USER);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const overlay = await refusedConnect(app);
  const alert = failureAlert(overlay);
  await expect(alert).toContainText(`Another account on prod-1 can change files in ${DATA}, so its server, settings and extensions may have been changed. Damocles did not start there.`);
  await expect(alert.getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA}/hooks.json can be changed by user ${DEPLOY_USER} (ACL).`);
  const step = await lastConnectStep(app, (await hostNamed(app, 'prod-1')).hostId);
  expect(step?.failure).toMatchObject({ code: 'folderNotPrivate', params: { exposure: 'write', whoKind: 'user', whoName: DEPLOY_USER, acl: 1 } });
  expect(mirror.downloads).toEqual([]);
  expect(await installedAny(fixture)).toBe(false);
});

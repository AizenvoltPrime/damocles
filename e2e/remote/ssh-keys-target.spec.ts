import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HermeticHome } from '../desktop/support/hermetic';
import { closeConnect, openCard } from './support/connect-ui';
import { makeDamoclesKey, ownKeyFile, ownKeyLine, seedLegacyHosts, sharedKeyFile } from './support/damocles-keys';
import { removeServerDialog, storedHost } from './support/host-settings-ui';
import { addHost, control, DARWIN_TARGET_TAG, exitControlMaster, expect, hostState, openRemoteFolder, WINDOWS_TARGET_TAG } from './support/remote';
import { ADMINISTRATORS_KEYS_ACL, RUNNER_KEYS, runnerKeysAcl, runnerTargetEnv, test } from './support/runner-target';

// Damocles' own key lines in the authorized keys of the nightly workflow's runner account, whose file also holds the key the
// runner signs in with: every line that is not Damocles' stays, byte for byte.

const authorizedKeys = (): string => fs.readFileSync(RUNNER_KEYS, 'utf8');

function targetProject(home: Pick<HermeticHome, 'root'>): string {
  const folder = path.join(home.root, 'target-project');
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}

test('on a darwin target Set up passwordless login adds the host\'s own key, which alone signs in again, and Remove Damocles server with its key box ticked leaves authorized_keys as it was', { tag: DARWIN_TARGET_TAG }, async ({ home, launch }) => {
  test.setTimeout(900_000);
  const before = authorizedKeys();
  const owner = (): number[] => {
    const { mode, uid, gid } = fs.statSync(RUNNER_KEYS);
    return [mode, uid, gid];
  };
  const ownerBefore = owner();
  const folder = targetProject(home);
  const { app } = await launch({ env: await runnerTargetEnv(home) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, folder);

  let { overlay, card } = await openCard(app);
  await card.getByRole('button', { name: 'Set up passwordless login', exact: true }).click();
  await expect(card.getByTestId('passwordless-done')).toHaveText('Passwordless login works on prod-1.', { timeout: 120_000 });
  await closeConnect(overlay);
  expect(authorizedKeys()).toBe(`${before}${ownKeyLine(home, hostId)}\n`);
  expect(owner()).toEqual(ownerBefore);
  expect(storedHost(home, hostId)).toMatchObject({ identityFile: ownKeyFile(home, hostId), installedKey: { file: RUNNER_KEYS } });

  // with the runner's key gone from the test's ~/.ssh and the ssh master it signed in ended, only the host's own key is left
  fs.rmSync(path.join(home.home, '.ssh', 'id_ed25519'));
  await control(app, hostId, 'shutdownNow');
  await expect.poll(() => hostState(app, hostId)).not.toBe('connected');
  await exitControlMaster(app, hostId);
  await openRemoteFolder(app, hostId, folder);

  ({ overlay, card } = await openCard(app));
  await card.getByRole('button', { name: 'Remove Damocles server...', exact: true }).click();
  const removal = removeServerDialog(overlay);
  await expect(removal.getByRole('checkbox', { name: 'Remove the key Damocles installed', exact: true })).toBeChecked();
  await removal.getByRole('button', { name: 'Remove server', exact: true }).click();
  await expect(card.getByTestId('remove-server-result')).toHaveRole('status', { timeout: 120_000 });
  expect(authorizedKeys()).toBe(before);
  expect(owner()).toEqual(ownerBefore);
  // the key left this computer with its line
  expect(storedHost(home, hostId)).not.toHaveProperty('installedKey');
  expect([ownKeyFile(home, hostId), `${ownKeyFile(home, hostId)}.pub`].filter((file) => fs.existsSync(file))).toEqual([]);
});

test('on a Windows admin target the connect takes a given-up key\'s line out of administrators_authorized_keys and Move to its own key the shared key\'s, and the file keeps every other line and the owner and ACL sshd requires', { tag: WINDOWS_TARGET_TAG }, async ({ home, launch }) => {
  test.setTimeout(900_000);
  const before = authorizedKeys();
  const hostId = 'h0e2esharedadmin';
  const shared = await makeDamoclesKey(sharedKeyFile(home));
  const givenUp = await makeDamoclesKey(path.join(home.root, 'given-up'));
  // written into the file in place, so its ACL stays
  fs.appendFileSync(RUNNER_KEYS, `${givenUp}\r\n${shared}\r\n`);
  seedLegacyHosts(home, [{ id: hostId, name: 'prod-1' }], shared, RUNNER_KEYS, { os: 'win32', retired: [givenUp] });
  const folder = targetProject(home);
  const { app } = await launch({ env: await runnerTargetEnv(home) });
  await openRemoteFolder(app, hostId, folder);
  // the connect goes on after 15 s whether or not the line is gone, and a read can meet the file's rename
  await expect(() => expect(authorizedKeys()).toBe(`${before}${shared}\r\n`)).toPass({ timeout: 60_000 });
  expect(await runnerKeysAcl()).toEqual(ADMINISTRATORS_KEYS_ACL);

  const { overlay, card } = await openCard(app);
  await card.getByRole('button', { name: 'Move to its own key', exact: true }).click();
  await expect(card.getByText('prod-1 now signs in with its own key.', { exact: true })).toBeVisible({ timeout: 120_000 });
  await expect(card.getByTestId('passwordless-removed-shared')).toHaveText(`Removed the old key from ${RUNNER_KEYS}.`);
  await closeConnect(overlay);
  expect(authorizedKeys()).toBe(`${before}${ownKeyLine(home, hostId)}\r\n`);
  expect(await runnerKeysAcl()).toEqual(ADMINISTRATORS_KEYS_ACL);
  const record = storedHost(home, hostId);
  expect(record).toMatchObject({ identityFile: ownKeyFile(home, hostId), installedKey: { file: RUNNER_KEYS } });
  for (const line of ['sharedInstalledKey', 'retiredKeys']) expect(record).not.toHaveProperty(line);

  // sshd takes no key from a file whose owner or ACL it refuses, and a Windows client signs in anew on each connect
  await control(app, hostId, 'shutdownNow');
  await expect.poll(() => hostState(app, hostId)).not.toBe('connected');
  await openRemoteFolder(app, hostId, folder);
  await control(app, hostId, 'shutdownNow');
});

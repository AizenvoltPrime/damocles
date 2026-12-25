import { sendPrompt } from '../desktop/support/loopback-agent';
import { listChats } from '../desktop/support/shell-ui';
import { awaitTurnEnd } from '../desktop/support/ui';
import { connectDialogClosed, failureAlert } from './support/connect-ui';
import { daemonPids, shutdownHostDaemon } from './support/daemon-teardown';
import { installedVersion, LINUX_TARGET } from './support/release-mirror';
import { plantOtherMachines, quarantines } from './support/repair-fixtures';
import { freshAndPrivate, loseRefusedHost, refusedConnect, startFresh } from './support/repair-ui';
import { addHost, dropConnection, expect, hostState, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { DEPLOY_USER, TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';
import { newRemoteChat, startTargetStub } from './support/target-agent';
import { targetRepo, targetWorktreeChat } from './support/worktree-target';
import { POSIX_STAGE0_SCRIPT } from '../../src/remote/stage0-script';
import { reconnectWorktreeCommand } from '../../src/shared/repair-commands';

// Make private and start fresh on a real host (D17, D7, D14): the old ~/.damocles goes to a private quarantine and a fresh,
// checked server installs; a machine sharing the home that still runs Damocles keeps the folder marked until it stops.
const DATA = `${TARGET_HOME}/.damocles`;
const APP = '/srv/app';

const WORK = [' M src/a.txt', 'A  staged.txt', '?? untracked.txt'];

/** Staged, unsaved and untracked work in the worktree at folder. */
const writeWork = (fixture: SshdFixture, folder: string): Promise<string> => fixture.sh(`cd '${folder}' && echo two > staged.txt && git add staged.txt && echo edit >> src/a.txt && echo new > untracked.txt`, TARGET_USER);

/** The branch and the uncommitted files git shows in folder. */
const statusOf = async (fixture: SshdFixture, folder: string): Promise<string[]> => (await fixture.sh(`git -C '${folder}' status --porcelain --branch`, TARGET_USER)).split('\n').filter(Boolean);

test('a home another account can change through a named ACL goes to a private quarantine, a fresh server installs, its chats leave the app, and their git worktrees stay connected to the project with their unsaved work', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  await targetRepo(fixture, APP);
  const stub = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: remoteEnv(ssh, mirror) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, APP);
    const key = await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    const tab = await newRemoteChat(app, key);
    await sendPrompt(tab, 'Before the repair');
    await expect(tab.getByText('Echo: Before the repair', { exact: true })).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(tab);
    await expect.poll(async () => (await listChats(app, key)).chats.map((chat) => chat.title), { timeout: 60_000 }).toContain('Before the repair');
    // a chat's own worktree with work git has not committed, and a second one whose link another account pointed at the first's
    const worktree = await targetWorktreeChat(app, fixture, APP, 'In the worktree');
    await writeWork(fixture, worktree.worktreeRoot);
    const changed = `${DATA}/worktrees/app-ffffff/changed1`;
    await fixture.sh(`git -C ${APP} worktree add -q -b changed ${changed}`, TARGET_USER);
    await writeWork(fixture, changed);
    await fixture.sh(`cp '${worktree.worktreeRoot}/.git' ${changed}/.git`, TARGET_USER);
    const [daemon] = await daemonPids(fixture);
    const [version] = (await fixture.sh(`ls ${DATA}/server | grep -- '-linux-'`, TARGET_USER)).split('\n');

    // a colleague's account is given write on the home folder through a named ACL entry
    await fixture.sh(`setfacl -m u:${DEPLOY_USER}:rwx ${DATA}`, TARGET_USER);
    await dropConnection(app, hostId);
    await expect.poll(() => hostState(app, hostId), { timeout: 120_000 }).not.toBe('connected');
    const overlay = await refusedConnect(app);
    await expect(failureAlert(overlay)).toContainText(`Another account on prod-1 can change files in ${DATA}`);
    await expect(failureAlert(overlay).getByTestId('failure-evidence')).toHaveText(`Cause: ${DATA} can be changed by user ${DEPLOY_USER} (ACL).`);
    await startFresh(overlay);
    await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });

    // the old folder is the quarantine, the user's alone: the named account can no longer enter it
    const [quarantine, ...more] = await quarantines(fixture);
    expect(more).toEqual([]);
    expect(quarantine).toMatch(new RegExp(`^${TARGET_HOME}/\\.damocles-quarantine-\\d{8}-\\d{6}$`));
    await expect(overlay.getByTestId('repair-quarantine')).toContainText(quarantine!);
    // the chat's worktree is connected at its new place, where a prune leaves it; the changed one is locked, and the command its
    // entry gives connects it without touching the other's record
    const moved = (folder: string): string => folder.replace(DATA, quarantine!);
    const items = overlay.getByTestId('repair-worktrees').locator(':scope > li');
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toHaveAttribute('data-state', 'reconnected');
    await expect(items.nth(0).locator('[data-item-part]')).toHaveText([`app ${worktree.branch!}`, 'Reconnected to its project, with its branch and unsaved work.']);
    await expect(items.nth(0).locator('code')).toHaveText([moved(worktree.worktreeRoot)]);
    await expect(items.nth(1)).toHaveAttribute('data-state', 'review');
    await expect(items.nth(1).locator('[data-item-part]')).toHaveText(['app changed', /^Locked for review: its \.git file names another record\./]);
    await fixture.sh(`git -C ${APP} worktree prune`, TARGET_USER);
    expect(await statusOf(fixture, moved(worktree.worktreeRoot))).toEqual([`## ${worktree.branch!}`, ...WORK]);
    // git quotes a reason holding a backslash, as the changed one's printf does
    expect(await fixture.sh(`git -C ${APP} worktree list --porcelain | grep -cE '^locked "?Damocles repair: '`, TARGET_USER)).toBe('1\n');
    const command = await items.nth(1).locator('code').nth(1).textContent();
    expect(command).toBe(reconnectWorktreeCommand(APP, moved(changed), `${APP}/.git/worktrees/changed1`));
    await fixture.sh(command!, TARGET_USER);
    expect(await statusOf(fixture, moved(changed))).toEqual(['## changed', ...WORK]);
    expect(await statusOf(fixture, moved(worktree.worktreeRoot))).toEqual([`## ${worktree.branch!}`, ...WORK]);
    expect(await fixture.sh(`stat -c %a ${quarantine!}`, TARGET_USER)).toBe('700\n');
    expect(await fixture.sh(`test -e ${quarantine!}/server/repair-pending && echo marked`, TARGET_USER)).toBe('marked\n');
    await expect(fixture.sh(`ls ${quarantine!}`, DEPLOY_USER)).rejects.toThrow();
    // a fresh private folder with a freshly installed server, its own daemon, and no marker
    expect(await fixture.sh(`stat -c %a ${DATA} && getfacl -cp ${DATA} | grep -c '^user:${DEPLOY_USER}' || true`, TARGET_USER)).toBe('700\n0\n');
    expect(await fixture.sh(`test -e ${DATA}/server/repair-pending && echo marked || echo clear`, TARGET_USER)).toBe('clear\n');
    expect(await fixture.sh(`ls ${DATA}/server | grep -- '-linux-'`, TARGET_USER)).toBe(`${version!}\n`);
    expect(await fixture.sh(`ls ${quarantine!}/server | grep -- '-linux-'`, TARGET_USER)).toBe(`${version!}\n`);
    expect(await hostState(app, hostId)).toBe('connected');
    const after = await daemonPids(fixture);
    expect(after).toHaveLength(1);
    expect(after).not.toContain(daemon);
    // the chats stay in the quarantine; the fresh server lists none of them
    await expect.poll(async () => (await listChats(app, key)).chats.map((chat) => chat.title), { timeout: 120_000 }).not.toContain('Before the repair');
    expect(await fixture.sh(`find ${quarantine!}/pi/agent/sessions -name '*.jsonl' | wc -l`, TARGET_USER)).not.toBe('0\n');
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await stub.close();
  }
});

test('Cancel during the stop step ends the repair on the host with nothing marked, closed or moved; the host stays refused, and the repair run again finishes', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  await openRemoteFolder(app, hostId, APP);
  await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
  const [daemon] = await daemonPids(fixture);
  // a server program that ignores TERM, which the stop step waits for before it kills it (REPAIR_STOP_WAIT_S, 12 s)
  await fixture.sh(`nohup setsid ${DATA}/server/${installedVersion(LINUX_TARGET)}/node/node -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' > /dev/null 2>&1 < /dev/null &`, TARGET_USER);
  await fixture.sh(`setfacl -m u:${DEPLOY_USER}:rwx ${DATA}`, TARGET_USER);
  await loseRefusedHost(app, hostId);
  let overlay = await refusedConnect(app);
  await startFresh(overlay);
  // the daemon goes once the stage sent its TERM, so the stage is in its stop step on the host
  await expect.poll(() => daemonPids(fixture), { timeout: 60_000 }).toEqual([]);
  const stage = async (): Promise<string[]> => (await fixture.userProcesses()).filter((line) => line.includes(POSIX_STAGE0_SCRIPT));
  expect(await stage()).not.toEqual([]);
  await overlay.getByRole('button', { name: 'Cancel Esc', exact: true }).click();
  await connectDialogClosed(overlay);

  // sshd leaves the stage running without its connection, so what it did counts only once it ended
  await expect.poll(stage, { timeout: 60_000 }).toEqual([]);
  expect(await quarantines(fixture)).toEqual([]);
  expect(await fixture.sh(`test -e ${DATA}/server/repair-pending && echo marked || echo clear; getfacl -cp ${DATA} | grep '^user:${DEPLOY_USER}'`, TARGET_USER)).toBe(`clear\nuser:${DEPLOY_USER}:rwx\n`);

  overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toContainText(`Another account on prod-1 can change files in ${DATA}`);
  await startFresh(overlay);
  const quarantine = await freshAndPrivate(overlay);
  expect(await quarantines(fixture)).toEqual([quarantine]);
  const after = await daemonPids(fixture);
  expect(after).toHaveLength(1);
  expect(after).not.toContain(daemon);
  await shutdownHostDaemon(app, hostId, fixture);
});

test('on a shared home a machine that still runs Damocles keeps the folder private and marked, and the repair finishes once it stopped', { tag: SSH_TAG }, async ({ launch, mirror, ssh, sshd }) => {
  test.setTimeout(900_000);
  const fixture = await sshd('prod-1');
  // the named account may enter the folder and change hooks.json, so stage 1 refuses it as write
  await fixture.sh(`umask 077 && mkdir -m 700 ${DATA} ${DATA}/server && printf '{}' > ${DATA}/hooks.json && setfacl -m u:${DEPLOY_USER}:r-x ${DATA} && setfacl -m u:${DEPLOY_USER}:rw- ${DATA}/hooks.json`, TARGET_USER);
  await plantOtherMachines(fixture, ['build-02']);
  const { app } = await launch({ env: remoteEnv(ssh, mirror) });
  const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
  let overlay = await refusedConnect(app);
  await startFresh(overlay);
  await expect(overlay.getByTestId('repair-failure')).toHaveAttribute('data-code', 'otherMachines', { timeout: 300_000 });
  // contained, not moved: private, marked with the other machine, and every connect refuses it
  expect(await quarantines(fixture)).toEqual([]);
  // the top alone is closed: the file inside keeps its ACL entry, which no path past the top reaches
  expect(await fixture.sh(`stat -c %a ${DATA} ${DATA}/hooks.json && cat ${DATA}/server/repair-pending`, TARGET_USER)).toBe('700\n660\nbuild-02\n');
  await overlay.keyboard.press('Escape');
  overlay = await refusedConnect(app);
  await expect(failureAlert(overlay)).toContainText(`A repair of ${DATA} is not finished, so Damocles did not start on prod-1. build-02 still runs Damocles from the folder`);

  // build-02 stopped: its record is gone, and the same repair from the pending refusal finishes
  await fixture.sh(`rm -r ${DATA}/server/run-aaaaaaaaaaaaaaa1`, TARGET_USER);
  await startFresh(overlay);
  await expect(overlay.getByTestId('repair-done')).toHaveText('prod-1 is private again and runs a fresh, checked server.', { timeout: 300_000 });
  const [quarantine] = await quarantines(fixture);
  // the marker went with the folder, naming no machine any more
  expect(await fixture.sh(`wc -c < ${quarantine!}/server/repair-pending; test -e ${DATA}/server/repair-pending && echo marked || echo clear`, TARGET_USER)).toBe('0\nclear\n');
  expect(await hostState(app, hostId)).toBe('connected');
  await shutdownHostDaemon(app, hostId, fixture);
});

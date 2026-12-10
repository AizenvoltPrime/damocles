import { forgeEnv, inAccounts, startStubOnTestCa, tokenSignIn } from '../desktop/support/forge';
import { CI_UI_FIXTURES, type ForgeStub } from '../desktop/support/forge-stub';
import { writeUserSettings } from '../desktop/support/hermetic';
import { reachTool } from '../desktop/support/journeys';
import { menuItem, overlayMenu, overlayViewState, readyOverlay } from '../desktop/support/overlay';
import { scmSection } from '../desktop/support/scm';
import { shellPage } from '../desktop/support/shell';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { CURRENT_PACKAGE, daemonFeatures, daemonVersions, installOlderServer, OLD } from './support/older-server';
import { addHost, expect, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG, test } from './support/remote';
import { TARGET_USER } from './support/sshd';
import { newRemoteChat, startTargetStub } from './support/target-agent';

// CI's Add to Chat for a chat on a host whose daemon predates attachments.ci (docs/git-hosting.md "CI"): the job list and a
// job log tab's menu keep it off and say why. The forge stub's gitlab.com carries the sample pipeline #4312.

const APP = '/srv/app';
const GITLAB = 'gitlab.com';
const TOKEN = 'glpat-stubAlexiosSApi000000008';
const FEATURE = 'attachments.ci';
const RUNNING = 'Pipeline #4312 running, 3 of 5 jobs done, alexios-s/damocles';
const REFUSAL = 'prod-1 runs an older Damocles that cannot take CI in a chat. Update Damocles there to add CI to its chats.';

const stubs: ForgeStub[] = [];
test.afterEach(async () => {
  while (stubs.length > 0) await stubs.pop()!.close();
});

test('a remote chat whose daemon lacks attachments.ci keeps Add to Chat off and says why, in the job list and in a job log tab\'s menu', { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, sshd }) => {
  test.setTimeout(600_000);
  const fixture = await sshd('prod-1');
  // this tree's package as an older build whose daemon does not list the feature
  await installOlderServer(fixture, CURRENT_PACKAGE, { version: OLD, withoutFeature: FEATURE });
  const started = await startStubOnTestCa(home);
  stubs.push(started.stub);
  const { stub } = started;
  // the project on the pipeline's branch, its origin on the stub's gitlab.com; nothing fetches it
  await fixture.sh([
    "git config --global user.name 'E2E Dev'",
    'git config --global user.email dev@prod-1.invalid',
    `git init -q -b '${CI_UI_FIXTURES.branch}' ${APP}`,
    `cd ${APP}`,
    'echo "export const a = 1;" > a.ts && git add -A && git commit -q -m init',
    `git remote add origin '${stub.gitlab.webUrl}/alexios-s/damocles.git'`,
    `git update-ref 'refs/remotes/origin/${CI_UI_FIXTURES.branch}' HEAD`,
    `git branch --set-upstream-to 'origin/${CI_UI_FIXTURES.branch}' '${CI_UI_FIXTURES.branch}'`,
  ].join(' && '), TARGET_USER);
  writeUserSettings(home, { 'damocles.desktop.git.autofetch': false });
  const model = await startTargetStub(home, fixture);
  try {
    const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), ...forgeEnv(started), DAMOCLES_E2E_APP_VERSION: OLD } });
    await inAccounts(app, (overlay) => tokenSignIn(overlay, GITLAB, TOKEN, 'alexios-s'));
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    const key = await openRemoteFolder(app, hostId, APP);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, APP);
    expect(await daemonVersions(fixture)).toEqual([OLD]);
    expect(await daemonFeatures(fixture, OLD)).not.toContain(FEATURE);
    const tab = await newRemoteChat(app, key);
    const chips = tab.getByTestId('composer').getByTestId('ci-attachment-chip');
    stub.gitlab.ci.reset();
    const shell = await shellPage(app);
    await reachTool(app, shell, 'scm');
    const ciChip = scmSection(shell).getByTestId('forge-ci-chip');
    await expect(ciChip).toHaveAccessibleName(RUNNING, { timeout: 60_000 });

    // the job list: Add to Chat is off with the reason as its description, and pressing it says the reason
    const overlay = await readyOverlay(app);
    await ciChip.click();
    const list = overlay.getByRole('dialog', { name: 'Pipeline #4312', exact: true });
    await expect(list).toBeVisible();
    const add = list.getByRole('button', { name: 'Add to Chat', exact: true });
    await expect(add).toHaveAttribute('aria-disabled', 'true');
    await expect(add).toHaveAccessibleDescription(REFUSAL);
    await add.press('Enter');
    await expect(list.getByRole('alert')).toHaveText(REFUSAL);
    await expect(chips).toHaveCount(0);

    // a job log tab's menu: Add to Chat is off, its hint the reason
    await list.getByRole('button', { name: 'Open log: unit', exact: true }).click();
    await expect(list).toBeHidden();
    await expect.poll(async () => (await overlayViewState(app)).visible).toBe(false);
    await expect(shell.getByRole('log', { name: 'unit log', exact: true })).toBeVisible({ timeout: 30_000 });
    await shell.getByTestId('editor-tab').filter({ hasText: 'unit' }).click({ button: 'right' });
    await expect(overlayMenu(overlay)).toBeVisible();
    await expect(menuItem(overlay, 'addLogToChat')).toBeDisabled();
    await expect(menuItem(overlay, 'addLogToChat')).toContainText(REFUSAL);
    await overlay.keyboard.press('Escape');
    await expect(overlayMenu(overlay)).toHaveCount(0);
    await expect(chips).toHaveCount(0);
    await shutdownHostDaemon(app, hostId, fixture);
  } finally {
    await model.close();
  }
});

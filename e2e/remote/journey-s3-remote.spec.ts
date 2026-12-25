import type { ElectronApplication, Locator, Page } from '@playwright/test';
import { activeChat } from '../desktop/support/fixtures';
import { forgeEnv, inAccounts, startStubOnTestCa, tokenSignIn } from '../desktop/support/forge';
import type { ForgeStub } from '../desktop/support/forge-stub';
import { cleanUp } from '../desktop/support/loopback';
import { overlayMenu, readyOverlay } from '../desktop/support/overlay';
import { dragRow } from '../desktop/support/projects';
import { clickAccountChip, scmSection } from '../desktop/support/scm';
import { settled } from '../desktop/support/screenshots';
import { shellPage, shellState } from '../desktop/support/shell';
import { chatList, projectsList } from '../desktop/support/shell-ui';
import { addProject, chatInput } from '../desktop/support/ui';
import { moreTools, shownTabs, toolPane, toolTab } from '../desktop/support/dock';
import { fitViewport, JOURNEY_VIEWPORTS, reachTool, seedViewport, storedChatFile } from '../desktop/support/journeys';
import { piSessionDirName } from '../../src/core/pi-session/session-store/session-dir';
import { shutdownHostDaemon } from './support/daemon-teardown';
import { expect, test } from './support/flaky';
import { portRow } from './support/ports-ui';
import { addHost, openRemoteFolder, remoteEnv, remoteProjectKey, SSH_TAG } from './support/remote';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './support/sshd';

// The sidebar's S3 journey on an SSH host; its items that run in other specs are listed in docs/development.md "Journey specs".

const INFRA = '/srv/infra';
const ROTATE = 'Rotate TLS certificates';
const GITLAB = 'gitlab.com';
// the target's origin, whose path the account button's name ends with
const REPO = 'alexios-s/damocles';
// A process of the target's user outside Damocles listening on LISTENED until killed, so Ports lists a row with its process.
const LISTENED = 47311;
const LISTENER_FILE = '/tmp/journey-listen.py';
const LISTENER = ['import socket, sys, time', 's = socket.socket()', 's.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)', "s.bind(('0.0.0.0', int(sys.argv[1])))", 's.listen()', 'time.sleep(3600)', ''].join('\n');

/** The test ids of the parts of a Ports row drawn past its left or right edge; a long line truncates inside it instead. */
function partsOutside(row: Locator): Promise<string[]> {
  return row.evaluate((element) => {
    const box = element.getBoundingClientRect();
    // what a part draws: its box cut by every ancestor inside the row that clips horizontally, as a truncated line is
    const drawn = (part: HTMLElement): { left: number; right: number } => {
      let { left, right } = part.getBoundingClientRect();
      for (let parent = part.parentElement; parent && parent !== element; parent = parent.parentElement) {
        if (getComputedStyle(parent).overflowX === 'visible') continue;
        const clip = parent.getBoundingClientRect();
        left = Math.max(left, clip.left);
        right = Math.min(right, clip.right);
      }
      return { left, right };
    };
    return [...element.querySelectorAll<HTMLElement>('[role="cell"], [data-testid]')].filter((part) => {
      const { left, right } = drawn(part);
      return right - left > 0 && (left < box.left - 0.5 || right > box.right + 0.5);
    }).map((part) => part.dataset.testid ?? part.getAttribute('role')!);
  });
}

/** The tools the dock offers: its strip's tabs on screen, then More tools' items when the strip folds some away. */
async function offeredTools(app: ElectronApplication, shell: Page): Promise<string[]> {
  // the strip measures which tabs fit once the sidebar laid out
  await settled(shell);
  const shown = await shownTabs(shell);
  if (!(await moreTools(shell).isVisible())) return shown;
  const overlay = await readyOverlay(app);
  await moreTools(shell).click();
  await expect(overlayMenu(overlay)).toBeVisible();
  const folded = await overlay.locator('[data-menu-item][data-item-id]').evaluateAll((items) => items.map((item) => item.getAttribute('data-item-id')!));
  await overlay.keyboard.press('Escape');
  await expect(overlayMenu(overlay)).toHaveCount(0);
  return [...shown, ...folded];
}

/** On the target: infra's repository stopped mid-rebase on a conflict in renew.tf, its origin on gitlab.com, and one stored chat. */
async function seedInfra(fixture: SshdFixture): Promise<void> {
  // the image gives the target's user only /srv/app
  await fixture.sh(`mkdir -p ${INFRA} && chown ${TARGET_USER}:${TARGET_USER} ${INFRA}`);
  await fixture.sh([
    'mkdir -p ~/.ssh && chmod 700 ~/.ssh',
    // gl-work is an alias only the target's ssh config knows, for gitlab.com
    "printf 'Host gl-work\\n  HostName gitlab.com\\n  User git\\n' > ~/.ssh/config && chmod 600 ~/.ssh/config",
    "git config --global user.name 'E2E Dev'",
    'git config --global user.email dev@prod-1.invalid',
    `git init -q -b main ${INFRA}`,
    `cd ${INFRA}`,
    'echo "lifetime = 30" > renew.tf && git add -A && git commit -q -m init',
    `git remote add origin git@gl-work:${REPO}.git`,
    'git checkout -q -b rotate-tls && echo "lifetime = 90" > renew.tf && git commit -q -am "Rotate TLS certificates"',
    'git checkout -q main && echo "lifetime = 60" > renew.tf && git commit -q -am "Shorter certificates"',
    'git checkout -q rotate-tls',
  ].join(' && '), TARGET_USER);
  // the rebase stops on renew.tf, which both branches changed
  await fixture.sh(`cd ${INFRA} && ! git rebase main > /dev/null 2>&1 && test -d .git/rebase-merge`, TARGET_USER);
  const chat = storedChatFile(INFRA, { title: ROTATE, at: new Date(Date.now() - 60_000) });
  const sessions = `${TARGET_HOME}/.damocles/pi/agent/sessions/${piSessionDirName(INFRA, 'linux')}`;
  await fixture.sh(`umask 077 && mkdir -p '${sessions}' && cat > '${sessions}/${chat.name}'`, TARGET_USER, chat.text);
}

const stubs: ForgeStub[] = [];
test.afterEach(async () => {
  while (stubs.length > 0) await stubs.pop()!.close();
});

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`S3 journey at ${viewport.name}: a remote project's chats and Ports tab, whose row truncates inside it, a rebase continued in Changes, its account button, and the notice card stepping through a refused drag and the host's reconnect`, { tag: SSH_TAG }, async ({ foreground: _foreground, home, launch, mirror, ssh, proxied }, testInfo) => {
    test.setTimeout(900_000);
    const target = await proxied('prod-1');
    await seedInfra(target.fixture);
    const started = await startStubOnTestCa(home);
    stubs.push(started.stub);
    seedViewport(home, viewport);
    const { app } = await launch({ env: { ...remoteEnv(ssh, mirror), ...forgeEnv(started) } });
    await fitViewport(app, viewport);
    await expect(chatInput(await activeChat(app))).toBeVisible();
    // two accounts on gitlab.com and no default, so the project's account is not chosen yet
    await inAccounts(app, async (overlay) => {
      await tokenSignIn(overlay, GITLAB, 'glpat-stubAlexiosSApi000000008', 'alexios-s');
      await tokenSignIn(overlay, GITLAB, 'glpat-stubWorkAlexiosApi000001', 'work-alexios');
    });
    await addProject(app, home.project, true);
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, INFRA);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, INFRA);
    const shell = await shellPage(app);
    const rail = projectsList(shell);
    const alpha = rail.getByRole('option', { name: 'alpha, This computer', exact: true });
    const infra = rail.getByRole('option', { name: 'infra, prod-1', exact: true });

    let failure: unknown;
    try {
      await test.step('infra on prod-1 lists its chats, and only it has the Ports tab', async () => {
        await alpha.click();
        await expect(alpha).toHaveAttribute('aria-selected', 'true');
        await expect(toolTab(shell, 'ports')).toHaveCount(0);
        // neither the strip nor More tools, where a narrow strip folds its tabs, offers Ports for this computer's project
        const offered = await offeredTools(app, shell);
        expect(offered).toContain('files');
        expect(offered).not.toContain('ports');
        await infra.click();
        await expect(infra).toHaveAttribute('aria-selected', 'true');
        await expect(chatList(shell).getByRole('option', { name: ROTATE })).toBeVisible({ timeout: 60_000 });
        await expect(await reachTool(app, shell, 'ports')).toBeVisible();
      });

      await test.step('a listener on prod-1 lists as a Ports row whose mapping and process line truncate inside the row', async () => {
        await target.fixture.sh(`cat > ${LISTENER_FILE} && (setsid python3 ${LISTENER_FILE} ${LISTENED} > /dev/null 2>&1 &)`, TARGET_USER, LISTENER);
        const row = portRow(shell, LISTENED);
        await expect(row).toBeVisible({ timeout: 30_000 });
        await expect(row.getByTestId('port-detail')).toBeVisible();
        await expect.poll(() => partsOutside(row)).toEqual([]);
      });

      const changes = toolPane(shell, 'scm');
      await test.step('Changes shows the rebase; Continue Rebase asks for the conflict first, and once renew.tf is resolved and staged it finishes', async () => {
        await reachTool(app, shell, 'scm');
        const rebasing = changes.getByText('Rebase in progress', { exact: true });
        await expect(rebasing).toBeVisible({ timeout: 60_000 });
        const continueRebase = changes.getByRole('button', { name: 'Continue Rebase', exact: true });
        await continueRebase.click();
        await expect(changes.getByText('Resolve the merge conflicts before committing', { exact: true })).toBeVisible();
        const conflict = changes.getByRole('treeitem', { name: /^renew\.tf, / });
        await conflict.click();
        // the user's resolution, written on the host as an editor there would
        await target.fixture.sh(`cd ${INFRA} && echo "lifetime = 90" > renew.tf`, TARGET_USER);
        const stage = conflict.getByRole('button', { name: 'Stage Changes (mark as resolved)', exact: true });
        await expect(stage).toBeVisible();
        await stage.click();
        await expect(changes.getByRole('treeitem', { name: /^Merge Changes/ })).toHaveCount(0, { timeout: 30_000 });
        await continueRebase.click();
        await expect(rebasing).toBeHidden({ timeout: 60_000 });
        expect(await target.fixture.sh(`cd ${INFRA} && git log -1 --format=%s`, TARGET_USER)).toBe(`${ROTATE}\n`);
      });

      await test.step('the account button says no gitlab.com account is chosen for its repository, and its menu offers both', async () => {
        const chip = scmSection(shell).getByRole('button', { name: `Accounts: ${GITLAB}, no account chosen, ${REPO}`, exact: true });
        await expect(chip).toBeVisible({ timeout: 60_000 });
        const overlay = await readyOverlay(app);
        await clickAccountChip(chip);
        const menu = overlay.getByRole('menu', { name: 'Accounts for infra', exact: true });
        await expect(menu.getByRole('menuitemradio', { name: /^alexios-s/ })).toBeVisible();
        await expect(menu.getByRole('menuitemradio', { name: /^work-alexios/ })).toBeVisible();
        await overlay.keyboard.press('Escape');
        await expect(overlayMenu(overlay)).toHaveCount(0);
      });

      await test.step('a right click on the avatar opens the project\'s menu', async () => {
        const overlay = await readyOverlay(app);
        await infra.click({ button: 'right' });
        await expect(overlay.getByRole('menu', { name: 'Actions for infra', exact: true })).toBeVisible();
        await overlay.keyboard.press('Escape');
        await expect(overlayMenu(overlay)).toHaveCount(0);
      });

      const notices = shell.getByTestId('sidebar-notices');
      // the visible notice, not the always-mounted screen-reader alert that keeps the refusal's text
      const refusal = notices.getByTestId('projects-refusal').filter({ hasText: 'infra is on prod-1.' });
      const next = notices.getByRole('button', { name: 'Next notice', exact: true });
      await test.step('infra dropped among this computer\'s projects slides back, and the notice card says why', async () => {
        await dragRow(shell, infra, alpha, 'above');
        await expect(refusal).toHaveText(/^infra is on prod-1\. Open a folder on this computer instead\?/);
        await expect(next).toHaveCount(0);
        expect((await shellState(app)).projects.find((project) => project.name === 'infra')?.authority.key).toBe(`ssh+${hostId}`);
      });

      await test.step('while prod-1 reconnects the card holds two notices, 1 of 2 and 2 of 2, and Next and Previous step between them', async () => {
        target.proxy.refuse();
        await expect(notices.getByText('1 of 2', { exact: true })).toBeVisible({ timeout: 30_000 });
        const reconnecting = notices.getByTestId('connection-banner');
        await expect(reconnecting).toHaveAttribute('data-state', 'reconnecting');
        await expect(reconnecting).toHaveAttribute('data-host-id', hostId);
        await expect(refusal).toHaveCount(0);
        await next.click();
        await expect(notices.getByText('2 of 2', { exact: true })).toBeVisible();
        await expect(refusal).toBeVisible();
        await notices.getByRole('button', { name: 'Previous notice', exact: true }).click();
        await expect(notices.getByText('1 of 2', { exact: true })).toBeVisible();
        await expect(refusal).toHaveCount(0);
        target.proxy.restore();
        await expect(next).toHaveCount(0, { timeout: 120_000 });
        await expect(refusal).toBeVisible();
        await expect.poll(async () => (await shellState(app)).projects.find((project) => project.name === 'infra')?.connection, { timeout: 60_000 }).toBe('connected');
      });
    } catch (error) {
      failure = error;
      throw error;
    } finally {
      target.proxy.restore();
      // as root, so pkill matches the user's listener and never the shell running it
      await target.fixture.sh(`pkill -u ${TARGET_USER} -f ${LISTENER_FILE}; true`, 'root');
      await cleanUp(testInfo, failure, () => shutdownHostDaemon(app, hostId, target.fixture));
    }
  });
}

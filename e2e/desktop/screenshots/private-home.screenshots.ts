import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import type { ShellPrivateHome } from '../../../src/desktop/preload/shell-channels';
import { expect, test } from '../support/fixtures';
import { readyOverlay } from '../support/overlay';
import { closeToOthers, openToOthers, seedMarkedHosts } from '../support/private-home';
import { allowDesignWidths, showTheme, THEMES, windowShot } from '../support/screenshots';
import { setContentSize } from '../support/settings';
import { shellPage } from '../support/shell';
import { promptReady } from '../support/ui';

// Visual parity captures of S14's banner and confirmation in Dark and Light at the design's 768 and 1280 px. The outcomes come from
// DAMOCLES_E2E_HOME_STAGE, so no folder moves; the found states are the hermetic home's own.

const WINDOWS = process.platform === 'win32';
const HOSTS = ['build-01', 'build-02', 'gpu-01', 'mac-mini'] as const;

const stage = (code: number, lines: readonly unknown[]): Record<string, string> => ({ DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_HOME_STAGE: JSON.stringify({ code, lines: lines.map((line) => JSON.stringify(line)) }) });

/** Captures the window once the banner shows `phase`. */
async function shoot(app: ElectronApplication, shell: Page, testInfo: TestInfo, name: string, phase: ShellPrivateHome['phase']): Promise<void> {
  await expect(shell.getByTestId('local-private-banner')).toHaveAttribute('data-phase', phase, { timeout: 60_000 });
  await allowDesignWidths(app);
  for (const width of [768, 1280]) {
    await setContentSize(app, width, 900);
    for (const theme of THEMES) {
      await showTheme(app, shell, theme);
      await windowShot(app, testInfo, `${name}-${width}-${theme}`);
    }
  }
}

const SECRETS = [
  ...HOSTS.map((name) => ({ secret: 'sshKey', entry: `ssh/id_ed25519-host-${name}` })),
  { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' },
  { secret: 'mcp', entry: 'mcp/oauth/sha256-a' },
  { secret: 'browserProfile', entry: 'browser-profile' },
];

test('read: found with the marked hosts\' banner below, then done', async ({ home, launch }, testInfo) => {
  test.setTimeout(240_000);
  seedMarkedHosts(home, HOSTS);
  await openToOthers(home.damoclesDir, 'read');
  const { app } = await launch({ env: stage(0, [...SECRETS.map((secret) => ({ kind: 'exposed', ...secret })), { kind: 'privated' }]) });
  const shell = await shellPage(app);
  await promptReady(shell.getByTestId('local-private-banner'));
  await shoot(app, shell, testInfo, 'both', 'read');
  // the stand-in stage closes nothing, and main looks at the real folder after it
  await closeToOthers(home.damoclesDir);
  await shell.getByTestId('local-private-make').click();
  await shoot(app, shell, testInfo, 'read-done', 'readDone');
});

test('read: failed', async ({ home, launch }, testInfo) => {
  test.setTimeout(240_000);
  await openToOthers(home.damoclesDir, 'read');
  const { app } = await launch({ env: stage(1, [{ kind: 'fail', code: 'notMadePrivate', params: { folder: home.damoclesDir, reason: WINDOWS ? 'Access is denied.' : 'Operation not permitted' } }]) });
  const shell = await shellPage(app);
  await promptReady(shell.getByTestId('local-private-banner'));
  await shell.getByTestId('local-private-make').click();
  await shoot(app, shell, testInfo, 'read-failed', 'readFailed');
});

test('write: found, confirmed and done', async ({ home, launch }, testInfo) => {
  test.setTimeout(300_000);
  seedMarkedHosts(home, HOSTS);
  fs.mkdirSync(path.join(home.damoclesDir, 'ssh'));
  fs.writeFileSync(path.join(home.damoclesDir, 'ssh', 'id_ed25519'), '');
  await openToOthers(home.damoclesDir, 'change');
  const quarantine = `${home.damoclesDir}-quarantine-20260714-143207`;
  const worktree = (name: string, cause: string): unknown => ({ kind: 'worktree', from: path.join(home.damoclesDir, 'worktrees', 'alpha', name), to: path.join(quarantine, 'worktrees', 'alpha', name), project: home.project, record: path.join(home.project, '.git', 'worktrees', name), branch: `feat/${name}`, cause });
  const { app } = await launch({ env: stage(0, [
    { kind: 'step', step: 'stop' }, { kind: 'step', step: 'private' }, { kind: 'step', step: 'quarantine' }, { kind: 'quarantine', path: quarantine },
    { kind: 'evidence', evidence: { entry: path.join(home.damoclesDir, 'settings.json'), access: 'change', whoKind: 'user', whoName: WINDOWS ? 'DESKTOP-1\\bob' : 'bob', acl: 0 } },
    ...SECRETS.map((secret) => ({ kind: 'left', ...secret })), worktree('login', 'failed'), worktree('search', 'changed'), { kind: 'moved' }, { kind: 'reconnected', path: path.join(quarantine, 'worktrees', 'alpha', 'login') }, { kind: 'quarantined', path: quarantine },
  ]) });
  const shell = await shellPage(app);
  await promptReady(shell.getByTestId('local-private-banner'));
  await shoot(app, shell, testInfo, 'write', 'write');
  await shell.getByTestId('local-private-fresh').click();
  const overlay = await readyOverlay(app);
  await expect(overlay.getByTestId('local-fresh-confirm')).toBeVisible();
  await shoot(app, shell, testInfo, 'write-confirm', 'write');
  await overlay.getByTestId('confirm-action').click();
  // the folder is still open here too, so the result shows on Try again, once it is closed
  await expect(shell.getByTestId('local-private-banner')).toHaveAttribute('data-phase', 'writeFailed', { timeout: 60_000 });
  await closeToOthers(home.damoclesDir);
  await promptReady(shell.getByTestId('local-private-banner'));
  await shell.getByTestId('local-private-try-again').click();
  await shoot(app, shell, testInfo, 'write-done', 'writeDone');
});

test('write: failed', async ({ home, launch }, testInfo) => {
  test.setTimeout(240_000);
  await openToOthers(home.damoclesDir, 'change');
  const quarantine = `${home.damoclesDir}-quarantine-20260714-143207`;
  const { app } = await launch({ env: stage(1, [
    { kind: 'step', step: 'stop' }, { kind: 'step', step: 'private' }, { kind: 'step', step: 'quarantine' }, { kind: 'quarantine', path: quarantine },
    { kind: 'fail', code: 'quarantineFailed', params: { folder: home.damoclesDir, quarantine, reason: WINDOWS ? 'Access is denied.' : 'Operation not permitted' } },
  ]) });
  const shell = await shellPage(app);
  await promptReady(shell.getByTestId('local-private-banner'));
  await shell.getByTestId('local-private-fresh').click();
  await (await readyOverlay(app)).getByTestId('confirm-action').click();
  await shoot(app, shell, testInfo, 'write-failed', 'writeFailed');
});

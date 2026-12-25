import { createHash, generateKeyPairSync } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Locator, Page } from '@playwright/test';
import { userSid } from '../../src/core/owner-only-acl';
import { filesRow } from './support/editor';
import { activeChat, expect, test } from './support/fixtures';
import { git, initRepo } from './support/git';
import { readSettingsFile, runTool, writeUserSettings, type HermeticHome } from './support/hermetic';
import { fitViewport, JOURNEY_VIEWPORTS, seedViewport } from './support/journeys';
import { readyOverlay } from './support/overlay';
import { openToOthers, runPowerShell, writeSavedHosts } from './support/private-home';
import { openProjectChat } from './support/screenshots';
import { shellPage, shellState } from './support/shell';
import { projectRow } from './support/shell-ui';
import { openTerminal, runInTerminal, waitForOutputLine } from './support/terminal';
import { answerDialogs, answerOpenDialog, awaitTurnEnd, chatInput, promptReady, TRUST_PROMPT } from './support/ui';
import { liveRecords, optIn, send, withStub } from './support/worktree-chat';
import { worktreeRepo } from './support/worktree-repo';

// S14 (D10, D15 to D17, D21, D25): the banner about this computer's own ~/.damocles, here the hermetic home's. Every launch has that
// home; nothing reads or changes the one of the user running the suite, except that starting fresh ends the Damocles servers this
// user runs on the machine, which refuseRealServers guards.
const WINDOWS = process.platform === 'win32';
const HOSTS = ['build-01', 'build-02', 'gpu-01', 'mac-mini'] as const;
// libuv's UV_FS_O_EXLOCK opens a file on Windows with no sharing; Node's plain open shares deletion too, so it refuses none
const UNSHARED = 0x10000000;
/** Lets other accounts change one file in the folder, and read the rest. */
async function letOthersChange(home: HermeticHome): Promise<string> {
  const file = path.join(home.damoclesDir, 'hooks.json');
  fs.writeFileSync(file, '{}');
  await openToOthers(home.damoclesDir, 'read');
  await openToOthers(file, 'change');
  return file;
}

/** The program of each process this user runs, read as the stages read them. */
async function runningPrograms(): Promise<string[]> {
  if (WINDOWS) return (await runPowerShell('[Console]::Out.Write((Get-Process).Path -join [char]10)')).split('\n');
  const uid = process.getuid!();
  if (process.platform === 'darwin') {
    // macOS ps escapes what is no character in its locale
    const { stdout } = await runTool('/usr/bin/env', ['LC_ALL=en_US.UTF-8', '/bin/ps', '-ax', '-o', 'uid=', '-o', 'comm=']);
    return stdout.split('\n').map((line) => /^ *(\d+) +(.*)$/.exec(line)).flatMap((found) => (Number(found?.[1]) === uid ? [found![2]!] : []));
  }
  return fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
    try {
      return fs.statSync(`/proc/${pid}`).uid === uid ? [fs.readlinkSync(`/proc/${pid}/exe`)] : [];
    } catch {
      // it ended, or its program may not be read
      return [];
    }
  });
}

/** Refuses the test while this user runs a Damocles server outside the hermetic home: starting fresh would end it. */
async function refuseRealServers(home: HermeticHome): Promise<void> {
  const servers = (await runningPrograms())
    .filter((program) => /[\\/]node[\\/]node(\.exe)?$/i.test(program))
    .map((program) => path.dirname(path.dirname(program)))
    .filter((folder) => fs.existsSync(folder))
    // a program may be named through a link, <run>/active
    .map((folder) => fs.realpathSync.native(folder))
    .filter((folder) => /^\d+\.\d+\.\d+.*-(win32|linux|alpine|darwin)-(x64|arm64)$/.test(path.basename(folder)) && !folder.startsWith(`${home.root}${path.sep}`));
  if (servers.length > 0) throw new Error(`starting fresh would end the Damocles server this user runs on the machine: ${servers.join(', ')}`);
}

const hostId = (name: string): string => `host-${name}`;
const keyFile = (home: HermeticHome, name: string): string => path.join(home.damoclesDir, 'ssh', `id_ed25519-${hostId(name)}`);

/** Saved hosts whose own key Damocles installed: a key pair here for each of `present`, and every record naming its own. */
function seedHosts(home: HermeticHome, names: readonly string[], present: readonly string[] = names): void {
  fs.mkdirSync(path.join(home.damoclesDir, 'ssh'), { recursive: true, mode: 0o700 });
  const hosts = Object.fromEntries(names.map((name) => {
    const jwk = generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' });
    const part = (bytes: Buffer): Buffer => Buffer.concat([Buffer.from([0, 0, 0, bytes.length]), bytes]);
    const blob = Buffer.concat([part(Buffer.from('ssh-ed25519')), part(Buffer.from(jwk.x!, 'base64url'))]);
    const entry = `ssh-ed25519 ${blob.toString('base64')}`;
    if (present.includes(name)) {
      fs.writeFileSync(keyFile(home, name), 'a private key of this test\n');
      fs.writeFileSync(`${keyFile(home, name)}.pub`, `${entry} damocles@laptop\n`);
    }
    return [hostId(name), {
      id: hostId(name), kind: 'ssh', destination: { kind: 'alias', alias: name }, name, platform: { os: 'linux' }, recentFolders: [], settings: {}, identityFile: keyFile(home, name),
      installedKey: { fingerprint: `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`, entry, file: '/home/ci/.ssh/authorized_keys' },
    }];
  }));
  writeSavedHosts(home, hosts);
}

const banner = (shell: Page): Locator => shell.getByTestId('local-private-banner');
const region = (shell: Page, name: string): Locator => shell.getByRole('region', { name, exact: true });
const button = (page: Page, name: string): Locator => page.getByRole('button', { name, exact: true });
const focused = (page: Page): Promise<string | null> => page.evaluate(() => document.activeElement?.getAttribute('data-testid') ?? null);
const quarantines = (home: HermeticHome): string[] => fs.readdirSync(home.home).filter((entry) => entry.startsWith('.damocles-quarantine-')).map((entry) => path.join(home.home, entry));
const canRead = (folder: string): string => `Other accounts on this computer can read ${folder}.`;
const canChange = (folder: string): string => `Another account on this computer can change files in ${folder}`;

/** Records each phase the banner shows and each text it says, from now on. */
async function recordBanner(shell: Page): Promise<() => Promise<{ readonly phases: string[]; readonly said: string[] }>> {
  await banner(shell).evaluate((root: HTMLElement) => {
    const seen = { phases: [] as string[], said: [] as string[] };
    (window as unknown as { __banner: typeof seen }).__banner = seen;
    new MutationObserver(() => {
      const phase = root.dataset['phase'] ?? '';
      if (seen.phases.at(-1) !== phase) seen.phases.push(phase);
      const said = root.querySelector('[data-testid="local-private-said"]')?.textContent?.trim() ?? '';
      if (said !== '' && seen.said.at(-1) !== said) seen.said.push(said);
    }).observe(root, { attributes: true, attributeFilter: ['data-phase'], childList: true, characterData: true, subtree: true });
  });
  return () => shell.evaluate(() => (window as unknown as { __banner: { phases: string[]; said: string[] } }).__banner);
}

/** Each entry belongs to this user alone, beside SYSTEM on Windows. */
async function expectPrivate(...entries: readonly string[]): Promise<void> {
  for (const entry of entries) {
    if (!WINDOWS) {
      expect((fs.statSync(entry).mode & 0o077).toString(8), entry).toBe('0');
      continue;
    }
    const type = fs.statSync(entry).isDirectory() ? 'Directory' : 'File';
    const accounts = await runPowerShell(`[Console]::Out.Write(([IO.${type}]::GetAccessControl('${entry.replaceAll("'", "''")}').GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value } | Sort-Object -Unique) -join ' ')`);
    expect(accounts.split(' '), entry).toEqual(['S-1-5-18', await userSid(runTool)]);
  }
}

for (const viewport of JOURNEY_VIEWPORTS) {
  test(`others can read the folder: Not now waits for the next launch, Make private deletes what they could read and lists the hosts to replace keys on, at ${viewport.name}`, async ({ home, launch }) => {
    test.setTimeout(240_000);
    seedViewport(home, viewport);
    seedHosts(home, HOSTS);
    fs.mkdirSync(path.join(home.damoclesDir, 'mcp', 'oauth', 'sha256-a'), { recursive: true });
    fs.writeFileSync(path.join(home.damoclesDir, 'mcp', 'oauth', 'sha256-a', 'tokens.json'), '{}');
    fs.writeFileSync(path.join(home.agentDir, 'auth.json'), JSON.stringify({ 'github-copilot': { type: 'oauth', refresh: 'r', access: 'a', expires: 0 } }));
    fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));
    if (!WINDOWS) await runTool('/bin/chmod', ['-R', 'go+rX', home.damoclesDir]);
    await openToOthers(home.damoclesDir, 'read');

    const first = await launch();
    await fitViewport(first.app, viewport);
    let shell = await shellPage(first.app);
    await expect(region(shell, canRead(home.damoclesDir))).toBeVisible();
    await expect(shell.getByTestId('local-private-evidence')).toHaveText(new RegExp(`^Cause: .* can be read by ${WINDOWS ? 'group .+' : 'every account'}\\.$`));
    await button(shell, 'Not now').click();
    await expect(banner(shell)).toHaveCount(0);
    await first.close();

    const { app } = await launch();
    await fitViewport(app, viewport);
    shell = await shellPage(app);
    await expect(region(shell, canRead(home.damoclesDir))).toBeVisible();
    const recorded = await recordBanner(shell);
    await promptReady(banner(shell));
    await button(shell, 'Make private').click();
    await expect(shell.getByRole('list', { name: 'Deleted because other accounts could read them:', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(region(shell, `${home.damoclesDir} is private now.`)).toBeVisible();
    const deleted = shell.getByTestId('local-private-secrets').getByRole('listitem');
    await expect(deleted.filter({ hasText: 'SSH key' })).toHaveCount(HOSTS.length);
    await expect(deleted.filter({ hasText: 'GitHub Copilot sign-in' })).toHaveCount(1);
    await expect(deleted.filter({ hasText: 'MCP authorizations' })).toHaveCount(1);
    // a file the user may have typed tokens into is named apart, and stays
    await expect(shell.getByRole('list', { name: 'Config files other accounts could read:', exact: true }).getByRole('listitem')).toContainText(['~/.damocles/mcp.json']);
    expect(fs.existsSync(path.join(home.damoclesDir, 'mcp.json'))).toBe(true);
    await expect(shell.getByRole('list', { name: 'These hosts still trust the deleted keys:', exact: true }).getByRole('listitem')).toHaveText([...HOSTS]);
    expect(fs.readdirSync(path.join(home.damoclesDir, 'ssh'))).toEqual([]);
    // pi makes an empty one again as soon as it reads
    expect(readSettingsFile(path.join(home.agentDir, 'auth.json'))).toEqual({});
    await expectPrivate(home.damoclesDir, path.join(home.damoclesDir, 'mcp.json'));
    // the running state, then the result, each said once, with focus on the first thing to do
    const { phases, said } = await recorded();
    expect(phases).toEqual(['readRunning', 'readDone']);
    expect(said).toEqual([`Making ${home.damoclesDir} private`, `${home.damoclesDir} is private now. 6 sign-ins and keys were deleted. Other accounts could read 1 config file. 4 hosts still trust the deleted keys.`]);
    expect(await focused(shell)).toBe('local-private-replace-keys');

    // S17, on every marked host; the banner stays behind it
    await promptReady(banner(shell));
    await button(shell, 'Replace the keys on 4 hosts').click();
    const overlay = await readyOverlay(app);
    const batch = overlay.getByRole('dialog', { name: 'Replace the keys on 4 hosts', exact: true });
    await expect(batch.getByRole('list', { name: 'Hosts', exact: true }).getByRole('listitem')).toHaveCount(HOSTS.length);
    await batch.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect(batch).toHaveCount(0);
    await expect(banner(shell)).toBeVisible();
    // closed, the hosts are the marked-hosts banner's again (S18)
    await expect(shell.getByTestId('marked-hosts-banner')).toHaveCount(0);
    await banner(shell).getByRole('button', { name: 'Close', exact: true }).click();
    await expect(banner(shell)).toHaveCount(0);
    await expect(shell.getByTestId('marked-hosts-banner')).toBeVisible();
  });

  test(`another account can change the folder: starting fresh asks first, moves it aside with its worktrees and restarts the engine on a fresh one, at ${viewport.name}`, async ({ home, launch }) => {
    test.setTimeout(300_000);
    await refuseRealServers(home);
    seedViewport(home, viewport);
    seedHosts(home, HOSTS);
    await initRepo(home, home.project);
    const worktree = path.join(home.damoclesDir, 'worktrees', 'alpha-0123', 'wt1');
    await git(home, home.project, 'worktree', 'add', '-b', 'feat/unsaved', worktree);
    fs.writeFileSync(path.join(worktree, 'unsaved.txt'), 'work not committed yet\n');
    const changed = await letOthersChange(home);

    const { app } = await launch();
    await fitViewport(app, viewport);
    const shell = await shellPage(app);
    await expect(region(shell, canChange(home.damoclesDir))).toBeVisible();
    await expect(shell.getByTestId('local-private-evidence')).toHaveText(new RegExp(`^Cause: .*hooks\\.json can be changed by ${WINDOWS ? 'group .+' : 'every account'}\\.$`));
    const recorded = await recordBanner(shell);
    const opener = button(shell, 'Make private and start fresh...');
    await promptReady(banner(shell));
    await opener.click();
    const overlay = await readyOverlay(app);
    const confirm = overlay.getByRole('alertdialog', { name: `Make ${home.damoclesDir} private and start fresh?`, exact: true });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await expect(confirm.getByTestId('local-fresh-steps')).toContainText("Chats' git worktrees move too, with their unsaved work");
    await expect(confirm.getByTestId('local-fresh-keys-later')).toBeVisible();
    await confirm.getByRole('button', { name: 'Cancel', exact: true }).press('Escape');
    await expect(confirm).toHaveCount(0);
    // focus is back on the banner's button, and nothing ran
    await expect(opener).toBeFocused();
    expect(quarantines(home)).toEqual([]);
    expect((await recorded()).phases).toEqual([]);

    // main hears the first answer only once the dialog has left, and asks one question at a time until then
    await expect(async () => {
      await opener.click();
      await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible({ timeout: 2_000 });
    }).toPass();
    await confirm.getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
    await expect(shell.getByRole('list', { name: 'These hosts still trust the old keys:', exact: true })).toBeVisible({ timeout: 120_000 });
    await expect(region(shell, `${home.damoclesDir} is private and Damocles started fresh.`)).toBeVisible();
    const { phases, said } = await recorded();
    expect(phases).toEqual(['writeRunning', 'writeDone']);
    expect(said).toEqual(['Starting fresh: Damocles Core restarts', `${home.damoclesDir} is private and Damocles started fresh. 4 hosts still trust the old keys.`]);

    const [quarantine] = quarantines(home);
    expect(quarantines(home)).toHaveLength(1);
    await expect(banner(shell).getByText(quarantine!, { exact: true })).toBeVisible();
    await expect(shell.getByTestId('local-private-evidence')).toContainText('hooks.json could be changed by');
    expect(fs.readdirSync(path.join(quarantine!, 'ssh')).filter((name) => !name.endsWith('.pub'))).toHaveLength(HOSTS.length);
    expect(fs.existsSync(path.join(quarantine!, path.basename(changed)))).toBe(true);
    // elsewhere what lies in the quarantine keeps its permissions
    await expectPrivate(home.damoclesDir, quarantine!, ...(WINDOWS ? [path.join(quarantine!, path.basename(changed))] : []));
    expect(fs.existsSync(changed)).toBe(false);

    // D25: the worktree is reconnected at its new place, with its branch and what was not committed
    const moved = path.join(quarantine!, 'worktrees', 'alpha-0123', 'wt1');
    await expect(shell.getByTestId('repair-worktrees').getByRole('listitem').first()).toHaveAttribute('data-state', 'reconnected');
    await expect(shell.getByTestId('repair-worktrees')).toContainText('feat/unsaved');
    expect((await git(home, home.project, 'worktree', 'list', '--porcelain')).replaceAll('\\', '/')).toContain(`worktree ${moved.replaceAll('\\', '/')}`);
    expect(await git(home, moved, 'status', '--porcelain')).toContain('unsaved.txt');

    // the engine runs again, with a chat open on the fresh folder
    expect((await shellState(app)).engineHalted).toBe(false);
    await expect(chatInput(await activeChat(app))).toBeVisible({ timeout: 60_000 });
    await promptReady(banner(shell));
    await banner(shell).getByRole('button', { name: 'Close', exact: true }).click();
    await expect(banner(shell)).toHaveCount(0);
    await expect(shell.getByTestId('marked-hosts-banner')).toBeVisible();
  });
}

test('a terminal working in the folder is named in the confirmation and ends, so the folder can move', async ({ home, launch }) => {
  test.setTimeout(240_000);
  await refuseRealServers(home);
  writeUserSettings(home, { 'damocles.desktop.terminal.defaultProfile': WINDOWS ? 'windows-powershell' : 'bash' });
  await letOthersChange(home);
  fs.mkdirSync(path.join(home.damoclesDir, 'work'));
  const { app } = await launch();
  const shell = await openTerminal(app);
  // the prompt between the two commands tells the app the shell's new folder, which the confirmation's count reads
  await runInTerminal(shell, `cd '${path.join(home.damoclesDir, 'work')}'`);
  await runInTerminal(shell, "echo 'moved in'");
  await waitForOutputLine(shell, 'moved in');
  await promptReady(banner(shell));
  await button(shell, 'Make private and start fresh...').click();
  const overlay = await readyOverlay(app);
  await expect(overlay.getByTestId('local-fresh-steps')).toContainText(`Ends the terminal that works in ${home.damoclesDir}.`);
  await overlay.getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
  await expect(region(shell, `${home.damoclesDir} is private and Damocles started fresh.`)).toBeVisible({ timeout: 120_000 });
  expect((await shell.evaluate(() => window.damoclesShell!.terminal.getState())).terminals).toEqual([]);
  expect(quarantines(home)).toHaveLength(1);
});

test('both banners show, this computer\'s folder above the marked hosts, each with its own Not now', async ({ home, launch }) => {
  seedHosts(home, HOSTS.slice(0, 2), []);
  await openToOthers(home.damoclesDir, 'read');
  const { app } = await launch();
  const shell = await shellPage(app);
  await expect(region(shell, canRead(home.damoclesDir))).toBeVisible();
  await expect(region(shell, '2 hosts still trust keys Damocles no longer has.')).toBeVisible();
  const [own, marked] = await Promise.all([banner(shell).boundingBox(), shell.getByTestId('marked-hosts-banner').boundingBox()]);
  expect(own!.y + own!.height).toBeLessThanOrEqual(marked!.y);
  await banner(shell).getByRole('button', { name: 'Not now', exact: true }).click();
  await expect(banner(shell)).toHaveCount(0);
  await expect(shell.getByTestId('marked-hosts-banner')).toBeVisible();
});

test.describe('a repair that fails', () => {
  const stage = (code: string, params: Record<string, unknown>, before: readonly unknown[] = []): Record<string, string> => ({
    DAMOCLES_E2E_HOOKS: '1',
    DAMOCLES_E2E_HOME_STAGE: JSON.stringify({ code: 1, lines: [...before, { kind: 'fail', code, params }].map((line) => JSON.stringify(line)) }),
  });

  test('of a folder others can read names the commands to run, which Copy copies, and Try again runs it again', async ({ clipboard, home, launch }) => {
    await openToOthers(home.damoclesDir, 'read');
    const { app } = await launch({ env: stage('notMadePrivate', { folder: home.damoclesDir, reason: WINDOWS ? 'Access is denied.' : 'Operation not permitted' }) });
    const shell = await shellPage(app);
    await promptReady(banner(shell));
    await button(shell, 'Make private').click();
    await expect(region(shell, `Damocles could not make ${home.damoclesDir} private: ${WINDOWS ? 'Access is denied' : 'Operation not permitted'}.`)).toBeVisible();
    // Windows gets none: icacls would pass the change on to a file inside whose second name lies outside
    const expected = WINDOWS ? [] : [`chmod 700 '${home.damoclesDir}'`, ...(process.platform === 'darwin' ? [`/bin/chmod -N '${home.damoclesDir}'`] : [])];
    if (WINDOWS) await expect(banner(shell)).toContainText('Try again closes each entry of it that another account can reach.');
    const boxes = shell.getByTestId('command-box');
    await expect(boxes.locator('code')).toHaveText(expected);
    for (const [index, command] of expected.entries()) {
      await promptReady(banner(shell));
      await boxes.nth(index).getByRole('button', { name: 'Copy', exact: true }).click();
      await expect(boxes.nth(index).getByRole('button', { name: 'Copied', exact: true })).toBeVisible();
      expect(await clipboard.readText(app)).toBe(command);
      await expect(boxes.nth(index).getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    }
    const recorded = await recordBanner(shell);
    await button(shell, 'Try again').click();
    await expect.poll(async () => (await recorded()).phases).toEqual(['readRunning', 'readFailed']);
    await promptReady(banner(shell));
    await button(shell, 'Not now').click();
    await expect(banner(shell)).toHaveCount(0);
  });

  test('of a folder another account can change says nothing moved, and Try again asks nothing and restarts the engine again', async ({ home, launch }) => {
    test.setTimeout(180_000);
    await letOthersChange(home);
    const { app } = await launch({ env: stage('daemonRunning', {}, [{ kind: 'step', step: 'stop' }, { kind: 'step', step: 'private' }, { kind: 'step', step: 'quarantine' }, { kind: 'quarantine', path: `${home.damoclesDir}-quarantine-20260714-143207` }]) });
    const shell = await shellPage(app);
    await promptReady(banner(shell));
    await button(shell, 'Make private and start fresh...').click();
    const overlay = await readyOverlay(app);
    await overlay.getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
    const failed = region(shell, 'Damocles could not start fresh: a Damocles server started again meanwhile.');
    await expect(failed).toBeVisible({ timeout: 60_000 });
    await expect(failed).toContainText('Nothing was moved.');
    expect((await shellState(app)).engineHalted).toBe(false);
    const recorded = await recordBanner(shell);
    await promptReady(banner(shell));
    await button(shell, 'Try again').click();
    await expect.poll(async () => (await recorded()).phases, { timeout: 60_000 }).toEqual(['writeRunning', 'writeFailed']);
    await expect(overlay.getByRole('alertdialog')).toHaveCount(0);
    expect((await shellState(app)).engineHalted).toBe(false);
    await promptReady(banner(shell));
    await button(shell, 'Not now').click();
    await expect(banner(shell)).toHaveCount(0);
    expect(quarantines(home)).toEqual([]);
  });

  test('on Windows, because another program has a file of the folder open, says so, and works once it is closed', async ({ home, launch }) => {
    test.skip(!WINDOWS, 'only Windows refuses to move a folder with an open file in it');
    test.setTimeout(300_000);
    await refuseRealServers(home);
    await letOthersChange(home);
    fs.writeFileSync(path.join(home.damoclesDir, 'held.txt'), 'held');
    const { app } = await launch();
    const shell = await shellPage(app);
    await promptReady(banner(shell));
    const held = fs.openSync(path.join(home.damoclesDir, 'held.txt'), 'r');
    try {
      await button(shell, 'Make private and start fresh...').click();
      const overlay = await readyOverlay(app);
      await overlay.getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
      await expect(banner(shell)).toHaveAttribute('data-phase', 'writeFailed', { timeout: 120_000 });
      await expect(banner(shell)).toContainText('Nothing was moved.');
      await expect(shell.getByTestId('local-private-hint')).toHaveText('The folder is private now. An open terminal, editor or program in the folder stops the move: close them and other Damocles and VS Code windows, then try again.');
      expect((await shellState(app)).engineHalted).toBe(false);
      expect(quarantines(home)).toEqual([]);
    } finally {
      fs.closeSync(held);
    }
    await promptReady(banner(shell));
    await button(shell, 'Try again').click();
    await expect(region(shell, `${home.damoclesDir} is private and Damocles started fresh.`)).toBeVisible({ timeout: 120_000 });
    expect(quarantines(home)).toHaveLength(1);
  });

  test('on Windows, because another program holds a sign-in others could read, lists it as not deleted yet, and Try again deletes it once it is let go', async ({ home, launch }) => {
    test.skip(!WINDOWS, 'only Windows refuses to delete a file another program holds');
    test.setTimeout(240_000);
    const profile = path.join(home.damoclesDir, 'browser-profile');
    const cookies = path.join(profile, 'Default', 'Cookies');
    const token = path.join(home.damoclesDir, 'mcp', 'oauth', 'sha256-a', 'tokens.json');
    for (const file of [cookies, token]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
    }
    await openToOthers(home.damoclesDir, 'read');
    const { app } = await launch();
    const shell = await shellPage(app);
    const kept = shell.getByRole('list', { name: 'Not deleted yet:', exact: true }).getByRole('listitem');
    const deleted = shell.getByRole('list', { name: 'Deleted because other accounts could read them:', exact: true }).getByRole('listitem');
    await promptReady(banner(shell));
    const held = fs.openSync(cookies, UNSHARED);
    try {
      await button(shell, 'Make private').click();
      await expect(region(shell, `${home.damoclesDir} is private now, but Damocles could not delete everything other accounts could read.`)).toBeVisible({ timeout: 120_000 });
      await expect(kept).toContainText(["The agent's browser profile"]);
      await expect(deleted.filter({ hasText: 'MCP authorizations' })).toHaveCount(1);
      await expect(deleted.filter({ hasText: "The agent's browser profile" })).toHaveCount(0);
      expect([fs.existsSync(cookies), fs.existsSync(token)]).toEqual([true, false]);
      await expectPrivate(home.damoclesDir);
    } finally {
      fs.closeSync(held);
    }
    await promptReady(banner(shell));
    await button(shell, 'Try again').click();
    await expect(region(shell, `${home.damoclesDir} is private now.`)).toBeVisible({ timeout: 120_000 });
    await expect(banner(shell)).toHaveAttribute('data-phase', 'readDone');
    await expect(kept).toHaveCount(0);
    // the result tells what both runs deleted
    for (const item of ['MCP authorizations', "The agent's browser profile"]) await expect(deleted.filter({ hasText: item })).toHaveCount(1);
    expect(fs.existsSync(profile)).toBe(false);
  });
});

test('a chat worktree opened as a project shows as missing after starting fresh, and its Locate… opens it at its place in the old folder', async ({ foreground: _foreground, home, launch }) => {
  test.setTimeout(420_000);
  await refuseRealServers(home);
  const repo = await worktreeRepo(home, path.join(home.root, 'acme'));
  await withStub(home, {}, async (stub) => {
    stub.replies.push({ chunks: ['Worktree ready'] });
    await letOthersChange(home);
    const { app } = await launch();
    await openProjectChat(app, repo.project);
    const chat = await optIn(app);
    await send(chat, 'Work in a worktree');
    await expect(chat.getByText('Worktree ready')).toBeVisible({ timeout: 60_000 });
    await awaitTurnEnd(chat);
    const worktree = liveRecords(home)[0]!;
    await openProjectChat(app, worktree.workingFolder);
    const projectAt = async (fsPath: string) => (await shellState(app)).projects.find((project) => project.fsPath === fsPath);
    const key = (await projectAt(worktree.workingFolder))!.key;

    const shell = await shellPage(app);
    await promptReady(banner(shell));
    await button(shell, 'Make private and start fresh...').click();
    await (await readyOverlay(app)).getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
    await expect(region(shell, `${home.damoclesDir} is private and Damocles started fresh.`)).toBeVisible({ timeout: 120_000 });
    await expect(shell.getByTestId('repair-worktrees').getByRole('listitem')).toHaveAttribute('data-state', 'reconnected');
    const [quarantine] = quarantines(home);
    const moved = path.join(quarantine!, path.relative(home.damoclesDir, worktree.workingFolder));

    await expect.poll(async () => (await projectAt(worktree.workingFolder))?.presence, { timeout: 30_000 }).toBe('missing');
    await projectRow(shell, key).click();
    const card = shell.getByTestId('sidebar-split').getByTestId('project-locate');
    await expect(card.getByTestId('project-locate-path')).toHaveText(worktree.workingFolder);
    await answerDialogs(app, { [TRUST_PROMPT]: 'Trust Folder', "'s chats to ": 'Move Chats' });
    await answerOpenDialog(app, moved);
    await card.getByRole('button', { name: 'Locate…', exact: true }).click();
    await expect.poll(async () => {
      const project = await projectAt(moved);
      return project !== undefined && project.presence === undefined && project.relocation === undefined && (await shellState(app)).selected.projectKey === project.key;
    }, { timeout: 120_000 }).toBe(true);
    expect(await projectAt(worktree.workingFolder)).toBeUndefined();
    await expect(filesRow(shell, 'a.ts')).toBeVisible();
    await expect(chatInput(await activeChat(app))).toBeVisible();
    expect(await git(home, moved, 'branch', '--show-current')).toBe(worktree.branch);
  });
});

test('a new install makes the folder private, and shows no banner', async ({ home, launch }) => {
  fs.rmSync(home.damoclesDir, { recursive: true });
  if (!WINDOWS) fs.chmodSync(home.home, 0o755);
  const desktop = await launch();
  const shell = await shellPage(desktop.app);
  await expect.poll(async () => (await shellState(desktop.app)).selected.projectKey).toBeDefined();
  await expectPrivate(home.damoclesDir);
  await expect.poll(() => desktop.output()).toContain(`[home] ${home.damoclesDir} needs no repair`);
  await expect(banner(shell)).toHaveCount(0);
});

test('a repair that was interrupted is offered again at the next launch, and starting fresh finishes it', async ({ home, launch }) => {
  test.setTimeout(240_000);
  await refuseRealServers(home);
  const marker = path.join(home.damoclesDir, 'server', 'repair-pending');
  fs.mkdirSync(path.dirname(marker), { mode: 0o700 });
  fs.writeFileSync(marker, '', { mode: 0o600 });
  fs.writeFileSync(path.join(home.damoclesDir, 'mcp.json'), JSON.stringify({ mcpServers: {} }));

  const first = await launch();
  const shell = await shellPage(first.app);
  await expect(region(shell, `A repair of ${home.damoclesDir} is still needed.`)).toBeVisible();
  await promptReady(banner(shell));
  await button(shell, 'Make private and start fresh...').click();
  await (await readyOverlay(first.app)).getByRole('button', { name: 'Restart and start fresh', exact: true }).click();
  await expect(region(shell, `${home.damoclesDir} is private and Damocles started fresh.`)).toBeVisible({ timeout: 120_000 });
  const [quarantine] = quarantines(home);
  expect(quarantines(home)).toHaveLength(1);
  expect(fs.existsSync(path.join(quarantine!, 'mcp.json'))).toBe(true);
  expect(fs.existsSync(marker)).toBe(false);
  await expectPrivate(home.damoclesDir, quarantine!);
  await first.close();

  const next = await launch();
  const again = await shellPage(next.app);
  await expect.poll(() => next.output()).toContain(`[home] ${home.damoclesDir} needs no repair`);
  await expect(banner(again)).toHaveCount(0);
});

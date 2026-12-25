import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { isAlive, run } from '../desktop/support/app';
import { pidIn } from '../desktop/support/loopback';
import { closeConnect, failureAlert } from './support/connect-ui';
import { addHost, control, DARWIN_TARGET_TAG, expect, hostState, openRemoteFolder, remoteProjectKey, WINDOWS_TARGET_TAG } from './support/remote';
import { freshAndPrivate, loseRefusedHost, makePrivate, refusedConnect, startFresh } from './support/repair-ui';
import { RUNNER_DATA, runnerQuarantines, runnerTargetEnv, test } from './support/runner-target';

// Both repairs on the nightly workflow's own runner as the target: a ~/.damocles others can read is made private under its
// running daemon; one others can change is moved to a private quarantine beside it, and a fresh one, checked by the target's own
// rules, serves a fresh server.
const POWERSHELL = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const ICACLS = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');
// SIDs, as the grants name them: the group names are localized
const ACL_SCRIPT = (folder: string): string => `$a = New-Object Security.AccessControl.DirectorySecurity('${folder}', [Security.AccessControl.AccessControlSections]::Access); 'protected=' + $a.AreAccessRulesProtected; $a.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { $_.IdentityReference.Value }`;

// Lets other accounts read one entry. On Windows the grant is not handed down, since a readable server folder gets the write refusal.
async function letOthersRead(entry: string): Promise<void> {
  if (process.platform === 'win32') expect((await run(ICACLS, [entry, '/grant', '*S-1-5-32-545:RX'], 60_000)).code).toBe(0);
  else fs.chmodSync(entry, fs.statSync(entry).isDirectory() ? 0o755 : 0o644);
}

// what lets another account change ~/.damocles: on Windows a write grant to Users, which everything inside inherits; on macOS an
// allow ACE granting every account write
const OPENERS = {
  win32: async (): Promise<void> => {
    expect((await run(ICACLS, [RUNNER_DATA, '/grant', '*S-1-5-32-545:(OI)(CI)M'], 60_000)).code).toBe(0);
  },
  darwin: async (): Promise<void> => {
    expect((await run('/bin/chmod', ['+a', 'everyone allow write,add_file,add_subdirectory,delete_child', RUNNER_DATA], 60_000)).code).toBe(0);
  },
} as const;

/** The folder is this account's alone. */
async function expectPrivate(folder: string): Promise<void> {
  if (process.platform === 'win32') {
    const acl = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', ACL_SCRIPT(folder)], 60_000);
    expect(acl.code).toBe(0);
    expect(acl.stdout).not.toContain('S-1-5-32-545');
    expect(acl.stdout).toContain('protected=True');
    return;
  }
  expect((fs.statSync(folder).mode & 0o777).toString(8)).toBe('700');
  const acl = await run('/bin/ls', ['-led', folder], 60_000);
  expect(acl.stdout).not.toMatch(/^ *\d+: .* allow /m);
}

for (const [tag, platform] of [[WINDOWS_TARGET_TAG, 'win32'], [DARWIN_TARGET_TAG, 'darwin']] as const) {
  test(`on a ${platform} target a readable ~/.damocles is made private under its running server, and a changeable one goes to a private quarantine and a fresh, private one serves a fresh server`, { tag }, async ({ foreground: _foreground, home, launch }) => {
    test.setTimeout(900_000);
    const folder = path.join(home.root, 'target-project');
    fs.mkdirSync(folder, { recursive: true });
    const { app } = await launch({ env: await runnerTargetEnv(home) });
    const hostId = await addHost(app, { alias: 'prod-1', name: 'prod-1' });
    await openRemoteFolder(app, hostId, folder);
    await remoteProjectKey(app, { authorityKey: `ssh+${hostId}` }, folder);
    const served = (await pidIn(os.homedir()))!;
    expect(isAlive(served)).toBe(true);

    // read: the folder opened and an MCP token in it readable, as another tool leaves them
    const token = path.join(RUNNER_DATA, 'mcp', 'oauth', 'sha256-a', 'tokens.json');
    fs.mkdirSync(path.dirname(token), { recursive: true });
    fs.writeFileSync(token, '{}');
    for (const entry of [RUNNER_DATA, token]) await letOthersRead(entry);
    await loseRefusedHost(app, hostId);
    let overlay = await refusedConnect(app);
    await expect(failureAlert(overlay)).toContainText('Other accounts on prod-1 can read');
    await makePrivate(overlay, { folder: RUNNER_DATA });
    await expect(overlay.getByTestId('repair-done')).toHaveText(`${RUNNER_DATA} on prod-1 is private again.`, { timeout: 180_000 });
    await expect(overlay.getByRole('list', { name: 'Deleted because other accounts could read them:', exact: true }).getByRole('listitem')).toContainText('MCP authorizations');
    expect(fs.existsSync(token)).toBe(false);
    await expectPrivate(RUNNER_DATA);
    expect(await hostState(app, hostId)).toBe('connected');
    // the same daemon serves on
    expect(await pidIn(os.homedir())).toBe(served);
    expect(isAlive(served)).toBe(true);
    await closeConnect(overlay);

    // write
    const before = runnerQuarantines();
    await OPENERS[platform]();
    await loseRefusedHost(app, hostId);
    overlay = await refusedConnect(app);
    await expect(failureAlert(overlay)).toContainText('Another account on prod-1 can change files in');
    await startFresh(overlay, { quarantine: `${RUNNER_DATA}-quarantine-<time>` });
    await freshAndPrivate(overlay);

    const added = runnerQuarantines().filter((name) => !before.includes(name));
    expect(added).toHaveLength(1);
    const quarantine = added[0]!;
    expect(fs.existsSync(path.join(quarantine, 'server', 'repair-pending'))).toBe(true);
    expect(fs.existsSync(path.join(RUNNER_DATA, 'server', 'repair-pending'))).toBe(false);
    for (const target of [RUNNER_DATA, quarantine]) await expectPrivate(target);
    expect(await hostState(app, hostId)).toBe('connected');
    // the daemon that ran the changeable folder was stopped, and another one serves the fresh folder
    expect(isAlive(served)).toBe(false);
    const fresh = await pidIn(os.homedir());
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(served);
    await control(app, hostId, 'shutdownNow');
  });
}

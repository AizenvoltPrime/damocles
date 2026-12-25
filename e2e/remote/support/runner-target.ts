import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { run } from '../../desktop/support/app';
import type { HermeticHome } from '../../desktop/support/hermetic';
import { killDaemonIn } from '../../desktop/support/loopback';
import { disposeEach, test as remoteTest, WINDOWS_SSH_ENV } from './remote';

// The target suites run on a CI runner against its own sshd (remote-e2e-nightly.yml), which authorizes a key for the runner's
// account and passes it, the known host line and the account here. The target's home is the runner's, discarded with it.

/** The runner account's real ~/.damocles, which is the target's. */
export const RUNNER_DATA = path.join(os.homedir(), '.damocles');
/** The quarantines beside it, by path. */
export const runnerQuarantines = (): string[] => fs.readdirSync(os.homedir()).filter((name) => name.startsWith('.damocles-quarantine-')).map((name) => path.join(os.homedir(), name));

const SYSTEM32 = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
/** The file the runner's sshd reads the account's keys from; on Windows the account is an administrator. */
export const RUNNER_KEYS = process.platform === 'win32' ? path.join(process.env['ProgramData'] ?? 'C:\\ProgramData', 'ssh', 'administrators_authorized_keys') : path.join(os.homedir(), '.ssh', 'authorized_keys');

// SIDs, as the grants name them: the group names are localized. .NET's FileSecurity, not Get-Acl, whose module Windows
// PowerShell cannot load under the PSModulePath PowerShell 7 hands down.
const KEYS_ACL_SCRIPT = `$sid = [Security.Principal.SecurityIdentifier]; $a = New-Object Security.AccessControl.FileSecurity('${RUNNER_KEYS}', [Security.AccessControl.AccessControlSections]'Access, Owner'); 'owner=' + $a.GetOwner($sid).Value; 'protected=' + $a.AreAccessRulesProtected; $a.GetAccessRules($true, $true, $sid) | ForEach-Object { $_.IdentityReference.Value + ' ' + $_.FileSystemRights + ' ' + $_.AccessControlType }`;
/** What Win32-OpenSSH reads administrators_authorized_keys under, as runnerKeysAcl lists it: Administrators' own file, open to them and SYSTEM alone. */
export const ADMINISTRATORS_KEYS_ACL = ['S-1-5-18 FullControl Allow', 'S-1-5-32-544 FullControl Allow', 'owner=S-1-5-32-544', 'protected=True'];

/** The owner and the access rules of the Windows runner's RUNNER_KEYS, sorted. */
export async function runnerKeysAcl(): Promise<string[]> {
  const acl = await run(path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', KEYS_ACL_SCRIPT], 60_000);
  if (acl.code !== 0) throw new Error(`reading the ACL of ${RUNNER_KEYS} exited ${String(acl.code)}: ${acl.stderr.trim()}`);
  return acl.stdout.split(/\r?\n/).filter(Boolean).sort();
}

// Anywhere else the account, its Damocles processes, its data and its authorized keys are a person's own.
function requireRunner(): void {
  if (process.env['GITHUB_ACTIONS'] !== 'true') throw new Error('the target suites end the Damocles processes of the account they run as, delete its ~/.damocles and change its authorized keys, so they run only on a GitHub Actions runner (remote-e2e-nightly.yml)');
}

// Puts the keys file back with the ACL sshd needs, since every target test signs in with the runner's own key in it.
async function restoreRunnerKeys(keys: Buffer): Promise<void> {
  if (fs.existsSync(RUNNER_KEYS) && fs.readFileSync(RUNNER_KEYS).equals(keys)) return;
  fs.writeFileSync(RUNNER_KEYS, keys, { mode: 0o600 });
  if (process.platform !== 'win32') return;
  for (const args of [['/reset'], ['/setowner', '*S-1-5-32-544'], ['/inheritance:r', '/grant:r', '*S-1-5-18:F', '/grant:r', '*S-1-5-32-544:F']]) await windowsTool('icacls', [RUNNER_KEYS, ...args]);
}

/**
 * A target suite's `test`. Every test shares the runner account's one daemon, ~/.damocles and authorized keys
 * (playwright.remote.config.ts runs them one at a time), so the next test, and the job's next DefaultShell run, never meets the
 * daemon or the key lines a test left, or the folder a failed one did.
 */
export const test = remoteTest.extend<{ runnerAccount: void }>({
  // an auto fixture is set up first and torn down last, after the test's app closed and can no longer start a daemon again
  runnerAccount: [
    // eslint-disable-next-line no-empty-pattern
    async ({}, use, testInfo) => {
      requireRunner();
      const before = runnerQuarantines();
      const keys = fs.readFileSync(RUNNER_KEYS);
      await use();
      try {
        await disposeEach([() => killDaemonIn(os.homedir()), () => restoreRunnerKeys(keys)], (step) => step());
      } finally {
        // a passed test keeps them, or the next one would install the server again
        if (testInfo.status !== testInfo.expectedStatus) {
          for (const folder of [RUNNER_DATA, ...runnerQuarantines().filter((name) => !before.includes(name))]) await fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
        }
      }
    },
    { auto: true },
  ],
});

const IDENTITY = process.env['DAMOCLES_E2E_TARGET_IDENTITY'];
const KNOWN_HOSTS = process.env['DAMOCLES_E2E_TARGET_KNOWN_HOSTS'];
const USER = process.env['DAMOCLES_E2E_TARGET_USER'];

// A release URL nothing serves: the target's download fails at once and the app uploads the package it built.
const NO_RELEASE = 'http://127.0.0.1:1';

async function windowsTool(name: string, args: string[]): Promise<string> {
  const result = await run(path.join(SYSTEM32, `${name}.exe`), args, 60_000);
  if (result.code !== 0) throw new Error(`${name} ${args.join(' ')} exited ${String(result.code)}: ${result.stderr.trim()}`);
  return result.stdout;
}

/**
 * Copies a private key to `file`, readable by this account alone, as ssh requires: Win32-OpenSSH ignores a key whose ACL grants
 * anyone else, which a copy inherits from a folder such as the runner's temp drive. /reset drops the explicit entries first,
 * as src/desktop/daemon/token.ts does.
 */
async function copyPrivateKey(source: string, file: string): Promise<void> {
  fs.copyFileSync(source, file);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o600);
    return;
  }
  const sid = /"(S-1-[\d-]+)"/.exec(await windowsTool('whoami', ['/user', '/fo', 'csv', '/nh']))?.[1];
  if (!sid) throw new Error('whoami /user named no SID');
  await windowsTool('icacls', [file, '/reset']);
  await windowsTool('icacls', [file, '/inheritance:r', '/grant:r', `*${sid}:F`]);
}

/** The launch environment of a test against the runner's sshd: a temp ~/.ssh naming it as prod-1, with the workflow's key and known host. */
export async function runnerTargetEnv(home: HermeticHome): Promise<Record<string, string>> {
  requireRunner();
  if (!IDENTITY || !KNOWN_HOSTS || !USER) throw new Error('DAMOCLES_E2E_TARGET_IDENTITY, _KNOWN_HOSTS and _USER are unset; the target suites run in remote-e2e-nightly.yml');
  const dir = path.join(home.home, '.ssh');
  fs.mkdirSync(dir, { recursive: true });
  const key = path.join(dir, 'id_ed25519');
  await copyPrivateKey(IDENTITY, key);
  const knownHosts = path.join(dir, 'known_hosts');
  fs.copyFileSync(KNOWN_HOSTS, knownHosts);
  const posix = (file: string): string => file.split(path.sep).join('/');
  const config = path.join(dir, 'config');
  fs.writeFileSync(config, [
    'Host prod-1',
    '  HostName 127.0.0.1',
    '  Port 22',
    `  User ${USER}`,
    `  IdentityFile "${posix(key)}"`,
    '  IdentitiesOnly yes',
    '  IdentityAgent none',
    `  UserKnownHostsFile "${posix(knownHosts)}"`,
    '',
  ].join('\n'));
  return { ...WINDOWS_SSH_ENV, DAMOCLES_E2E_HOOKS: '1', DAMOCLES_E2E_SSH_CONFIG: config, DAMOCLES_E2E_RELEASE_URL: NO_RELEASE };
}

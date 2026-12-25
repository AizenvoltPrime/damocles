import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { restrictToUserAndSystem } from '../../../src/core/owner-only-acl';
import { windowsPowerShell, windowsSystemTool } from '../../../src/core/system-tools';
import { runTool, type HermeticHome } from './hermetic';

// The hermetic home's ~/.damocles open to other accounts and closed again, and saved hosts that trust a key gone from this computer.

// BUILTIN\Users
const USERS = '*S-1-5-32-545';

/** Lets every account of this computer read, or change, `target`: a file, or a folder with what it hands down. */
export async function openToOthers(target: string, access: 'read' | 'change'): Promise<void> {
  const folder = fs.statSync(target).isDirectory();
  if (process.platform === 'win32') await runTool(windowsSystemTool('icacls'), [target, '/grant', `${USERS}:${folder ? '(OI)(CI)' : ''}${access === 'read' ? 'RX' : 'M'}`]);
  else fs.chmodSync(target, (folder ? 0o755 : 0o644) | (access === 'read' ? 0 : 0o022));
}

/** Closes the folder again. */
export async function closeToOthers(folder: string): Promise<void> {
  if (process.platform === 'win32') await restrictToUserAndSystem(folder, runTool);
  else fs.chmodSync(folder, 0o700);
}

/** What a script writes in Windows PowerShell 5.1, whose modules a PowerShell 7 parent's module path would break. */
export async function runPowerShell(script: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PSMODULEPATH'));
  return (await promisify(execFile)(windowsPowerShell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { env, windowsHide: true })).stdout;
}

export function writeSavedHosts(home: Pick<HermeticHome, 'userData'>, hosts: Readonly<Record<string, unknown>>): void {
  fs.writeFileSync(path.join(home.userData, 'remote-hosts.json'), JSON.stringify({ version: 1, authorities: {}, order: [], hosts, groupOrder: [] }));
}

/** Saved SSH hosts, one per name, that still trust a key gone from this computer. */
export function seedMarkedHosts(home: HermeticHome, names: readonly string[]): void {
  writeSavedHosts(home, Object.fromEntries(names.map((name, index) => [`host-${name}`, {
    id: `host-${name}`, kind: 'ssh', destination: { kind: 'alias', alias: name }, name, platform: { os: 'linux' }, recentFolders: [], settings: {}, revokePending: true,
    retiredKeys: [{ fingerprint: `SHA256:${String(index).repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${String(index).repeat(43)}`, file: '/home/ci/.ssh/authorized_keys' }],
  }])));
}

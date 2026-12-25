import * as fs from 'node:fs';
import * as path from 'node:path';
import type { HermeticHome } from '../../desktop/support/hermetic';
import { writeSavedHosts } from '../../desktop/support/private-home';
import { sshFingerprint } from './host-settings-ui';
import { runProgram, SSH_KEYGEN } from './sshd';

// Damocles' key pairs in this computer's ~/.damocles/ssh, as its setups made them, and the saved host records that name them.

type KeyHome = Pick<HermeticHome, 'damoclesDir'>;

/** A host record's own private key. */
export const ownKeyFile = (home: KeyHome, hostId: string): string => path.join(home.damoclesDir, 'ssh', `id_ed25519-${hostId}`);
export const ownKeyLine = (home: KeyHome, hostId: string): string => fs.readFileSync(`${ownKeyFile(home, hostId)}.pub`, 'utf8').trim();
/** The private key every host shared in Damocles before per-host keys. */
export const sharedKeyFile = (home: KeyHome): string => path.join(home.damoclesDir, 'ssh', 'id_ed25519');

/** Makes a key pair at `file` as Damocles makes one; resolves with its public line. */
export async function makeDamoclesKey(file: string): Promise<string> {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const made = await runProgram(SSH_KEYGEN, ['-q', '-t', 'ed25519', '-N', '', '-C', 'damocles@laptop', '-f', file]);
  if (made.code !== 0) throw new Error(`ssh-keygen exited with ${made.code}: ${made.stderr}`);
  return fs.readFileSync(`${file}.pub`, 'utf8').trim();
}

/** A key line in the host's `file` as a host record names it. */
export const recordedKey = (line: string, file: string): { fingerprint: string; entry: string; file: string } => ({ fingerprint: sshFingerprint(line), entry: line.split(' ').slice(0, 2).join(' '), file });

/**
 * Host records as Damocles before per-host keys saved them: ssh given the shared key, and its line in `file` in the legacy flat
 * fields. retired: lines in `file` of own keys the record gave up, which a setup could not remove.
 */
export function seedLegacyHosts(home: Pick<HermeticHome, 'userData' | 'damoclesDir'>, records: ReadonlyArray<{ readonly id: string; readonly name: string }>, sharedLine: string, file: string, { os = 'linux', retired = [] }: { readonly os?: 'linux' | 'win32'; readonly retired?: readonly string[] } = {}): void {
  const shared = recordedKey(sharedLine, file);
  writeSavedHosts(home, Object.fromEntries(records.map(({ id, name }) => [id, {
    id, kind: 'ssh', destination: { kind: 'alias', alias: name }, name, platform: { os }, recentFolders: [], settings: {},
    identityFile: sharedKeyFile(home), installedKeyFingerprint: shared.fingerprint, installedKeyEntry: shared.entry, installedKeyFile: shared.file,
    ...(retired.length > 0 ? { retiredKeys: retired.map((line) => recordedKey(line, file)) } : {}),
  }])));
}

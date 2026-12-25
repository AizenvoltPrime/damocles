import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authorityOsOf, destinationLabel, groupsOf, HOST_STORE_FILE, HostStore, MAX_RETIRED_KEYS, hostIdOfAuthority, hostOs, sshAuthorityKey } from '../host-store';
import { PROJECTS_FILE, ProjectList } from '../../projects';
import { TRUST_FILE, TrustStore } from '../../trust-store';
import { folderKey } from '../../../../core/workspace-folders/folder-key';
import { canonicalHostColor } from '../../../../shared/host-colors';

// The parsers of projects.json and trusted-folders.json as commit 6dd3c95d has them (projects.ts:11-15, trust-store.ts:21-25),
// frozen here: what an older app reads after this version wrote its stores.
function parseProjects6dd3c95d(text: string): string[] {
  const parsed = JSON.parse(text) as { version?: unknown; projects?: unknown } | null;
  if (parsed?.version !== 1 || !Array.isArray(parsed.projects)) throw new Error('unknown schema');
  return (parsed.projects as unknown[]).filter((entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry));
}
function parseFolders6dd3c95d(text: string): string[] {
  const parsed = JSON.parse(text) as { version?: unknown; folders?: unknown } | null;
  if (parsed?.version !== 1 || !Array.isArray(parsed.folders)) throw new Error('unknown schema');
  return (parsed.folders as unknown[]).filter((entry): entry is string => typeof entry === 'string' && path.isAbsolute(entry));
}

const LOOPBACK = 'loopback';
let userData: string;

beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-hosts-'));
});

afterEach(() => {
  fs.rmSync(userData, { recursive: true, force: true });
});

const record = (folder: string): { path: string; folderKey: string; os: 'win32' | 'linux' } => ({ path: folder, folderKey: folderKey(folder), os: process.platform === 'win32' ? 'win32' : 'linux' });
const keyOf = (folder: string): string => `loopback|${folderKey(folder)}`;

describe('HostStore', () => {
  it('keeps each authority\'s projects and trust, and reads them back', async () => {
    const app = path.join(userData, 'app');
    const store = await HostStore.open(userData, () => undefined);
    const changed = vi.fn();
    store.onDidChange(changed);
    expect(await store.addProject(LOOPBACK, record(app), keyOf(app), () => [])).toBe(true);
    expect(await store.addProject(LOOPBACK, record(app), keyOf(app), () => [keyOf(app)])).toBe(false);
    await store.grantTrust(LOOPBACK, folderKey(app));
    expect(changed).toHaveBeenCalledTimes(2);
    const reread = await HostStore.open(userData, () => undefined);
    expect(reread.projects()).toEqual([{ authorityKey: LOOPBACK, project: record(app) }]);
    expect(reread.isTrusted(LOOPBACK, folderKey(app))).toBe(true);
    expect(reread.isTrusted('ssh+x', folderKey(app))).toBe(false);
    await reread.removeProject(LOOPBACK, folderKey(app), keyOf(app));
    expect((await HostStore.open(userData, () => undefined)).projects()).toEqual([]);
  });

  it('replaces a relocated remote project in its list and order slot, revokes the old trust, and writes nothing a second time', async () => {
    const prod = 'ssh+prod';
    const project = (folder: string) => ({ path: folder, folderKey: folder, os: 'linux' as const });
    const key = (folder: string): string => `${prod}|${folder}`;
    const store = await HostStore.open(userData, () => undefined);
    await store.addProject(prod, project('/srv/a'), key('/srv/a'), () => []);
    await store.addProject(prod, project('/srv/old'), key('/srv/old'), () => [key('/srv/a')]);
    await store.addProject(prod, project('/srv/c'), key('/srv/c'), () => [key('/srv/a'), key('/srv/old')]);
    await store.grantTrust(prod, '/srv/old');
    await store.grantTrust(prod, '/srv/new');
    const move = { id: 'r1', fromFolderKey: '/srv/old', fromKey: key('/srv/old'), to: project('/srv/new'), toKey: key('/srv/new') };
    expect(store.relocated(prod, 'r1')).toBe(false);
    await store.replaceProject(prod, move);
    const listed = [key('/srv/a'), key('/srv/new'), key('/srv/c')];
    expect(store.projects().map((entry) => entry.project.path)).toEqual(['/srv/a', '/srv/new', '/srv/c']);
    expect(store.order([...listed].reverse())).toEqual(listed);
    expect(store.isTrusted(prod, '/srv/old')).toBe(false);
    expect(store.isTrusted(prod, '/srv/new')).toBe(true);
    expect(store.relocated(prod, 'r1')).toBe(true);
    const written = fs.readFileSync(store.filePath, 'utf8');
    const changed = vi.fn();
    store.onDidChange(changed);
    await store.replaceProject(prod, move);
    expect(changed).not.toHaveBeenCalled();
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(written);
    const reread = await HostStore.open(userData, () => undefined);
    expect(reread.projects().map((entry) => entry.project.path)).toEqual(['/srv/a', '/srv/new', '/srv/c']);
    expect([reread.relocated(prod, 'r1'), reread.relocated('ssh+other', 'r1')]).toEqual([true, false]);
  });

  it('names the new folder in the host\'s recent folders where they named the old one, once, in the same write', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod' }, name: 'prod' });
    if (!added.ok) throw new Error('setup');
    const prod = sshAuthorityKey(added.host.id);
    const project = (folder: string) => ({ path: folder, folderKey: folder, os: 'linux' as const });
    const key = (folder: string): string => `${prod}|${folder}`;
    for (const folder of ['/srv/new', '/srv/a', '/srv/old/']) await store.touchHost(added.host.id, folder);
    await store.addProject(prod, project('/srv/old'), key('/srv/old'), () => []);
    const move = { id: 'r1', fromFolderKey: '/srv/old', fromKey: key('/srv/old'), to: project('/srv/new'), toKey: key('/srv/new') };
    await store.replaceProject(prod, move);
    expect(store.host(added.host.id)?.recentFolders).toEqual(['/srv/new', '/srv/a']);
    const written = fs.readFileSync(store.filePath, 'utf8');
    const changed = vi.fn();
    store.onDidChange(changed);
    await store.replaceProject(prod, move);
    expect(changed).not.toHaveBeenCalled();
    expect(fs.readFileSync(store.filePath, 'utf8')).toBe(written);
    expect((await HostStore.open(userData, () => undefined)).host(added.host.id)?.recentFolders).toEqual(['/srv/new', '/srv/a']);
  });

  it('drops a relocated remote project merged into one its authority lists, keeping the target\'s slot', async () => {
    const prod = 'ssh+prod';
    const project = (folder: string) => ({ path: folder, folderKey: folder, os: 'linux' as const });
    const key = (folder: string): string => `${prod}|${folder}`;
    const store = await HostStore.open(userData, () => undefined);
    await store.addProject(prod, project('/srv/new'), key('/srv/new'), () => []);
    await store.addProject(prod, project('/srv/old'), key('/srv/old'), () => [key('/srv/new')]);
    await store.grantTrust(prod, '/srv/old');
    await store.replaceProject(prod, { id: 'r1', fromFolderKey: '/srv/old', fromKey: key('/srv/old'), to: project('/srv/new'), toKey: key('/srv/new') });
    expect(store.projects().map((entry) => entry.project.path)).toEqual(['/srv/new']);
    expect(store.order([key('/srv/new')])).toEqual([key('/srv/new')]);
    expect(store.isTrusted(prod, '/srv/old')).toBe(false);
  });

  it('reconciles the sidebar order with the listed projects: drops gone keys and appends unlisted ones', async () => {
    const [a, b, c] = ['a', 'b', 'c'].map((name) => folderKey(path.join(userData, name)));
    const remote = path.join(userData, 'remote');
    const store = await HostStore.open(userData, () => undefined);
    expect(store.order([a!, b!])).toEqual([a, b]);
    // the remote project joins after the local projects shown when it was added
    await store.addProject(LOOPBACK, record(remote), keyOf(remote), () => [a!, b!]);
    expect(store.order([a!, b!, keyOf(remote)])).toEqual([a, b, keyOf(remote)]);
    // an older version removed b from projects.json and added c
    expect(store.order([a!, c!, keyOf(remote)])).toEqual([a, keyOf(remote), c]);
  });

  it('changes nothing in memory when the write fails', async () => {
    const app = path.join(userData, 'app');
    const store = await HostStore.open(userData, () => undefined);
    fs.mkdirSync(path.join(userData, HOST_STORE_FILE));
    const changed = vi.fn();
    store.onDidChange(changed);
    await expect(store.addProject(LOOPBACK, record(app), keyOf(app), () => [])).rejects.toThrow();
    await expect(store.grantTrust(LOOPBACK, folderKey(app))).rejects.toThrow();
    expect(store.projects()).toEqual([]);
    expect(store.isTrusted(LOOPBACK, folderKey(app))).toBe(false);
    expect(changed).not.toHaveBeenCalled();
  });

  it('settles flush once the queued writes landed', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const app = path.join(userData, 'app');
    void store.addProject(LOOPBACK, record(app), keyOf(app), () => []);
    void store.grantTrust(LOOPBACK, folderKey(app));
    await store.flush();
    const text = fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8');
    expect(JSON.parse(text)).toEqual({ version: 1, authorities: { loopback: { projects: [record(app)], trusted: [folderKey(app)] } }, order: [keyOf(app)], hosts: {}, groupOrder: [], collapsedGroups: [], wslNoticeDismissed: [] });
  });

  it('ignores an unreadable file and drops invalid entries', async () => {
    const log = vi.fn();
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), '{ nope');
    expect((await HostStore.open(userData, log)).projects()).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('refusing every write'));
    const app = path.join(userData, 'app');
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({
      version: 1,
      authorities: { local: { projects: [record(app)] }, loopback: { projects: [record(app), record(app), { path: 3 }, { ...record(path.join(userData, 'other')), os: 'aix' }], trusted: ['', 7, 'k'] } },
      order: ['x', 'x', 5],
    }));
    const store = await HostStore.open(userData, () => undefined);
    expect(store.projects()).toEqual([{ authorityKey: LOOPBACK, project: record(app) }]);
    expect(store.isTrusted(LOOPBACK, 'k')).toBe(true);
    expect(store.order(['x'])).toEqual(['x']);
  });

  // the file holds every saved host and what Remove Damocles server may undo; a typo or a downgrade must not cost them
  it('refuses every write while the file does not parse or names another schema, leaving it as it was', async () => {
    const app = path.join(userData, 'app');
    for (const text of ['{ "version": 1, "hosts": { oops', JSON.stringify({ version: 2, authorities: {}, hosts: { h1: {} } })]) {
      fs.writeFileSync(path.join(userData, HOST_STORE_FILE), text);
      const store = await HostStore.open(userData, () => undefined);
      expect(store.unreadable()).toBeDefined();
      expect(store.projects()).toEqual([]);
      await expect(store.addProject(LOOPBACK, record(app), keyOf(app), () => [])).rejects.toThrow('could not be read');
      await expect(store.setOrder([], () => [])).rejects.toThrow('could not be read');
      expect(fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8')).toBe(text);
    }
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({ version: 1, authorities: {}, order: [] }));
    expect((await HostStore.open(userData, () => undefined)).unreadable()).toBeUndefined();
  });

  it('reads a __proto__ authority key as a plain key and never an inherited member', async () => {
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), '{"version":1,"authorities":{"__proto__":{"projects":[],"trusted":["k"]}},"order":[]}');
    const store = await HostStore.open(userData, () => undefined);
    expect(store.isTrusted('__proto__', 'k')).toBe(true);
    expect(store.isTrusted('constructor', 'k')).toBe(false);
    expect(store.isTrusted('toString', 'k')).toBe(false);
    await store.grantTrust('constructor', 'k');
    expect(store.isTrusted('constructor', 'k')).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8')).authorities.__proto__).toEqual({ projects: [], trusted: ['k'] });
  });

  it('leaves projects.json and trusted-folders.json as 6dd3c95d reads them, listing the same local entries', async () => {
    const local = [path.join(userData, 'one'), path.join(userData, 'two')];
    const projects = new ProjectList(userData, () => undefined);
    const trust = new TrustStore(userData, () => Promise.resolve(undefined), (message) => message, () => undefined);
    for (const folder of local) {
      await projects.add(folder);
      await trust.grant(folder);
    }
    const projectsBefore = fs.readFileSync(path.join(userData, PROJECTS_FILE), 'utf8');
    const trustBefore = fs.readFileSync(path.join(userData, TRUST_FILE), 'utf8');
    const store = await HostStore.open(userData, () => undefined);
    const remote = path.join(userData, 'one');
    await store.addProject(LOOPBACK, record(remote), keyOf(remote), () => local.map(folderKey));
    await store.grantTrust(LOOPBACK, folderKey(remote));
    await Promise.all([projects.flush(), trust.flush(), store.flush()]);
    const projectsText = fs.readFileSync(path.join(userData, PROJECTS_FILE), 'utf8');
    const trustText = fs.readFileSync(path.join(userData, TRUST_FILE), 'utf8');
    expect(projectsText).toBe(projectsBefore);
    expect(trustText).toBe(trustBefore);
    expect(parseProjects6dd3c95d(projectsText)).toEqual(local);
    expect(parseFolders6dd3c95d(trustText)).toEqual(local);
    // the same folder opened through the daemon is a project of its own, beside the local one
    expect(new ProjectList(userData, () => undefined).folders().map((folder) => folder.fsPath)).toEqual(local);
    expect(store.order([...local.map(folderKey), keyOf(remote)])).toEqual([...local.map(folderKey), keyOf(remote)]);
  });

  it('keeps SSH host records by id, with their platform cache, recent folders and lastUsed, and reads them back', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'address', host: '10.0.0.9', user: 'deploy', port: 2222, options: [{ name: 'IdentityFile', value: '~/.ssh/id_deploy' }] }, name: 'billing-prod' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(sshAuthorityKey(id)).toBe(`ssh+${id}`);
    expect(hostIdOfAuthority(`ssh+${id}`)).toBe(id);
    expect(hostIdOfAuthority('loopback')).toBeUndefined();
    await store.savePlatform(id, { os: 'win32', defaultShell: 'powershell' });
    await store.touchHost(id, '/srv/app');
    await store.touchHost(id, '/srv/billing');
    await store.touchHost(id, '/srv/app');
    const reread = await HostStore.open(userData, () => undefined);
    const host = reread.sshHost(id)!;
    expect(host.destination).toEqual({ kind: 'address', host: '10.0.0.9', user: 'deploy', port: 2222, options: [{ name: 'IdentityFile', value: '~/.ssh/id_deploy' }] });
    expect(destinationLabel(host.destination)).toBe('deploy@10.0.0.9:2222');
    // an IPv6 host is bracketed, so the label reads back as the same address and port
    expect(destinationLabel({ kind: 'address', host: 'fe80::1', user: 'dev', port: 22, options: [] })).toBe('dev@[fe80::1]:22');
    expect(destinationLabel({ kind: 'address', host: 'fe80::1', options: [] })).toBe('[fe80::1]');
    expect(host.platform).toEqual({ os: 'win32', defaultShell: 'powershell' });
    // an earlier version wrote a POSIX default shell as cmd, so its answer is asked again
    const earlier = fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8').replace('"defaultShell": "powershell"', '"windowsShell": "cmd"');
    expect(earlier).toContain('"windowsShell": "cmd"');
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), earlier);
    expect((await HostStore.open(userData, () => undefined)).sshHost(id)!.platform).toEqual({ os: 'win32' });
    expect(hostOs(host)).toBe('win32');
    expect(hostOs({ ...host, osOverride: 'linux' })).toBe('linux');
    // a host with no connection and no listed project still names its OS through its record
    expect(authorityOsOf(undefined, undefined, host)).toBe('win32');
    expect(authorityOsOf(undefined, 'darwin', host)).toBe('darwin');
    expect(authorityOsOf('linux', 'darwin', host)).toBe('linux');
    // the record as added, before its platform was detected
    expect(authorityOsOf(undefined, undefined, added.host)).toBeUndefined();
    expect(authorityOsOf(undefined, undefined, undefined)).toBeUndefined();
    expect(host.recentFolders).toEqual(['/srv/app', '/srv/billing']);
    expect(host.lastUsed).toBeGreaterThan(0);
  });

  it('keeps the previous install folder until an install in the new one settled', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.setInstallFolder(id, '/opt/damocles');
    expect(store.host(id)).toMatchObject({ settings: { installFolder: '/opt/damocles' }, previousInstallFolder: null });
    // a second change before any install keeps the folder that still holds the installed versions
    await store.setInstallFolder(id, '/opt/tools');
    expect(store.host(id)).toMatchObject({ settings: { installFolder: '/opt/tools' }, previousInstallFolder: null });
    await store.installFolderSettled(id);
    expect(store.host(id)?.previousInstallFolder).toBeUndefined();
    await store.setInstallFolder(id, null);
    const reread = await HostStore.open(userData, () => undefined);
    expect(reread.host(id)).toMatchObject({ settings: {}, previousInstallFolder: '/opt/tools' });
  });

  it('keeps each host setting and what Damocles changed on it, and reads them back', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    const id = added.host.id;
    await store.setHostSetting(id, { key: 'color', value: 'danger' });
    await store.setHostSetting(id, { key: 'defaultPermissionMode', value: 'plan' });
    await store.setHostSetting(id, { key: 'allowBypass', value: true });
    await store.setHostSetting(id, { key: 'forwardAgent', value: true });
    await store.setHostSetting(id, { key: 'rememberPassword', value: true });
    await store.setInstallFolder(id, '/opt/damocles');
    await store.recordInstalledKey(id, { fingerprint: `SHA256:${'a'.repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`, file: '/home/dev/.ssh/authorized_keys' });
    await store.recordPasswordless(id, path.join(userData, 'ssh', `id_ed25519-${id}`));
    await store.recordLingerEnabled(id);
    await store.addAlwaysCredentialHost(id, 'github.com');
    await store.addAlwaysCredentialHost(id, 'git.example.com:8443');
    await store.revokeCredentialHost(id, 'github.com');
    await store.addAlwaysForgeAccount(id, { serverId: 'gitlab.com', accountId: 'gitlab.com|2001' });
    await store.addAlwaysForgeAccount(id, { serverId: 'example.com/gl', accountId: 'example.com/gl|7' });
    await store.addAlwaysForgeAccount(id, { serverId: 'gitlab.com', accountId: 'gitlab.com|2001' });
    await store.revokeForgeAccount(id, 'example.com/gl|7');
    await expect(store.addAlwaysForgeAccount(id, { serverId: 'gitlab.com', accountId: 'github.com|1' })).rejects.toThrow('Not a Git hosting account');
    const host = (await HostStore.open(userData, () => undefined)).host(id)!;
    expect(host).toMatchObject({
      color: 'danger',
      settings: { defaultPermissionMode: 'plan', allowBypass: true, forwardAgent: true, rememberPassword: true, installFolder: '/opt/damocles' },
      identityFile: path.join(userData, 'ssh', `id_ed25519-${id}`),
      installedKey: { fingerprint: `SHA256:${'a'.repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`, file: '/home/dev/.ssh/authorized_keys' },
      lingerEnabledByDamocles: true,
      alwaysCredentialHosts: ['git.example.com:8443'],
      // the account consent's Always is its own list, never a credential host
      alwaysForgeAccounts: [{ serverId: 'gitlab.com', accountId: 'gitlab.com|2001' }],
    });
    await store.setHostSetting(id, { key: 'allowBypass', value: false });
    await store.setHostSetting(id, { key: 'color', value: null });
    const entry = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
    await store.forgetKeyLines(id, [{ entry, file: '/home/dev/.ssh/authorized_keys' }], { entry, identityFile: path.join(userData, 'ssh', `id_ed25519-${id}`) });
    await store.clearLingerEnabled(id);
    const cleared = store.sshHost(id)!;
    expect(cleared.color).toBeUndefined();
    expect(cleared.settings).toEqual({ defaultPermissionMode: 'plan', forwardAgent: true, rememberPassword: true, installFolder: '/opt/damocles' });
    expect([cleared.identityFile, cleared.installedKey, cleared.sharedInstalledKey, cleared.lingerEnabledByDamocles]).toEqual([undefined, undefined, undefined, undefined]);
  });

  // the flat fields always name a line of the shared key ~/.damocles/ssh/id_ed25519, whatever key identityFile names
  it('reads a record\'s legacy key fields as its shared key whatever key ssh is given, and writes only the new fields back', async () => {
    const fingerprint = `SHA256:${'a'.repeat(43)}`;
    const entry = `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'A'.repeat(43)}`;
    const file = '/home/dev/.ssh/authorized_keys';
    const legacy = { installedKeyFingerprint: fingerprint, installedKeyEntry: entry, installedKeyFile: file };
    const ssh = (alias: string, fields: Record<string, unknown>): Record<string, unknown> => ({ kind: 'ssh', destination: { kind: 'alias', alias }, name: alias, recentFolders: [], settings: {}, ...fields });
    const shared = path.join(userData, 'ssh', 'id_ed25519');
    const other = path.join(userData, 'keys', 'mine');
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({
      version: 1,
      authorities: {},
      hosts: {
        a: ssh('a', { identityFile: shared, ...legacy }),
        b: ssh('b', { identityFile: other, ...legacy }),
        c: ssh('c', legacy),
        d: ssh('d', { identityFile: shared, ...legacy, installedKeyEntry: 'ssh-rsa AAAA' }),
        e: ssh('e', { installedKeyFingerprint: fingerprint, installedKeyEntry: entry }),
        f: ssh('f', { installedKey: { fingerprint, entry, file: '/home/f/.ssh/authorized_keys' }, sharedInstalledKey: { fingerprint, entry, file } }),
        g: ssh('g', { installedKey: { fingerprint, entry: 'ssh-ed25519 short', file }, sharedInstalledKey: 'yes' }),
      },
    }));
    const store = await HostStore.open(userData, () => undefined);
    const slot = { fingerprint, entry, file };
    const keys = (id: string) => {
      const host = store.sshHost(id)!;
      return { identityFile: host.identityFile, installedKey: host.installedKey, sharedInstalledKey: host.sharedInstalledKey };
    };
    expect(keys('a')).toEqual({ identityFile: shared, installedKey: undefined, sharedInstalledKey: slot });
    expect(keys('b')).toEqual({ identityFile: other, installedKey: undefined, sharedInstalledKey: slot });
    expect(keys('c')).toEqual({ identityFile: undefined, installedKey: undefined, sharedInstalledKey: slot });
    // a malformed legacy triple or slot is dropped, never half kept
    expect(keys('d')).toEqual({ identityFile: shared, installedKey: undefined, sharedInstalledKey: undefined });
    expect(keys('e')).toEqual({ identityFile: undefined, installedKey: undefined, sharedInstalledKey: undefined });
    expect(keys('f')).toEqual({ identityFile: undefined, installedKey: { ...slot, file: '/home/f/.ssh/authorized_keys' }, sharedInstalledKey: slot });
    expect(keys('g')).toEqual({ identityFile: undefined, installedKey: undefined, sharedInstalledKey: undefined });
    // a new setup records the record's own key beside the shared one
    const own = { fingerprint: `SHA256:${'b'.repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${'B'.repeat(43)}`, file };
    await store.recordInstalledKey('a', own);
    expect(keys('a')).toEqual({ identityFile: shared, installedKey: own, sharedInstalledKey: slot });
    const written = JSON.parse(fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8')) as { hosts: Record<string, Record<string, unknown>> };
    for (const host of Object.values(written.hosts)) expect(Object.keys(host).filter((name) => name.startsWith('installedKey') && name !== 'installedKey')).toEqual([]);
    expect(written.hosts.b).toMatchObject({ identityFile: other, sharedInstalledKey: slot });
    expect((await HostStore.open(userData, () => undefined)).sshHost('a')).toMatchObject({ installedKey: own, sharedInstalledKey: slot });
  });

  describe('the key lines of a record', () => {
    const FILE = '/home/dev/.ssh/authorized_keys';
    const ADMINS = 'C:\\ProgramData\\ssh\\administrators_authorized_keys';
    const letters = 'ABCDEFGHJK';
    const slot = (letter: string, file: string | undefined = FILE) => ({ fingerprint: `SHA256:${letter.toLowerCase().repeat(43)}`, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`, ...(file !== undefined ? { file } : {}) });
    // a line whose install never answered
    const asked = (letter: string) => ({ fingerprint: slot(letter).fingerprint, entry: slot(letter).entry });
    const keysOf = (store: HostStore, id = 'a') => {
      const { identityFile, installedKey, retiredKeys, sharedInstalledKey, revokePending } = store.sshHost(id)!;
      return { identityFile, installedKey, retiredKeys, sharedInstalledKey, revokePending };
    };
    const none = { identityFile: undefined, installedKey: undefined, retiredKeys: undefined, sharedInstalledKey: undefined, revokePending: undefined };
    async function storeOf(hosts: Record<string, Record<string, unknown>>, log: (line: string) => void = () => undefined): Promise<HostStore> {
      const ssh = Object.fromEntries(Object.entries(hosts).map(([id, fields]) => [id, { kind: 'ssh', destination: { kind: 'alias', alias: id }, name: id, recentFolders: [], settings: {}, ...fields }]));
      fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({ version: 1, authorities: {}, hosts: ssh }));
      return HostStore.open(userData, log);
    }
    const reopened = (): Promise<HostStore> => HostStore.open(userData, () => undefined);

    it('names a new key\'s line before its install and its file after, and keeps every file that holds the line', async () => {
      const store = await storeOf({ a: {} });
      await store.recordInstalledKey('a', asked('A'));
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: asked('A') });
      await store.recordInstalledKey('a', slot('A'));
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: slot('A') });
      // asked again, an install whose answer is lost may have added the line to another file
      await store.recordInstalledKey('a', asked('A'));
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: { ...asked('A'), otherFiles: [FILE] } });
      // the account became an administrator, then left the group again
      await store.recordInstalledKey('a', slot('A', ADMINS));
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: { ...slot('A', ADMINS), otherFiles: [FILE] } });
      await store.recordInstalledKey('a', slot('A'));
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: { ...slot('A'), otherFiles: [ADMINS] } });
    });

    it('retires every line of the own key, each an ordinary retired one, and keeps the lines of 8 keys however many files hold them', async () => {
      const waiting = [...letters].slice(0, MAX_RETIRED_KEYS - 1).flatMap((letter) => [slot(letter), slot(letter, ADMINS)]);
      const store = await storeOf({ a: { installedKey: { ...slot('Z', ADMINS), otherFiles: [FILE] }, retiredKeys: waiting }, b: { installedKey: { ...asked('Z'), otherFiles: [ADMINS] } } });
      await store.retireInstalledKey('a', slot('Z'));
      expect(keysOf(await reopened())).toEqual({ ...none, retiredKeys: [...waiting, slot('Z', ADMINS), slot('Z')] });
      await store.dropOldKeyLine('a', 'own', slot('Z', ADMINS));
      expect(keysOf(await reopened())).toEqual({ ...none, retiredKeys: [...waiting, slot('Z')] });
      await store.recordKeyCheck('b', { orphaned: true, goneKey: slot('Z') });
      expect(keysOf(await reopened(), 'b')).toEqual({ ...none, retiredKeys: [asked('Z'), slot('Z', ADMINS)], revokePending: true });
    });

    it('retires the own key\'s line, never overwrites one, and never takes a key given up as the key in use again', async () => {
      const store = await storeOf({ a: { identityFile: '/k/own', installedKey: slot('A') } });
      await expect(store.recordInstalledKey('a', slot('B'))).rejects.toThrow('another own key');
      await store.retireInstalledKey('a', slot('B'), '/k/own');
      expect(keysOf(store)).toEqual({ ...none, identityFile: '/k/own', installedKey: slot('A') });
      await store.retireInstalledKey('a', slot('A'), '/k/own');
      expect(keysOf(await reopened())).toEqual({ ...none, retiredKeys: [slot('A')] });
      await expect(store.recordInstalledKey('a', slot('A'))).rejects.toThrow('given up');
      await store.recordInstalledKey('a', asked('B'));
      await store.retireInstalledKey('a', slot('B'), '/k/other');
      expect(keysOf(await reopened())).toEqual({ ...none, retiredKeys: [slot('A'), asked('B')] });
    });

    it('holds the lines of at most 8 retired keys, refusing one more rather than losing any', async () => {
      const full = [...letters].slice(0, MAX_RETIRED_KEYS).map((letter) => slot(letter));
      const store = await storeOf({ a: { installedKey: slot('Z'), retiredKeys: full } });
      await expect(store.retireInstalledKey('a', slot('Z'))).rejects.toThrow('8 retired keys');
      await expect(store.recordKeyCheck('a', { orphaned: true, goneKey: slot('Z') })).rejects.toThrow('8 retired keys');
      expect(keysOf(await reopened())).toEqual({ ...none, installedKey: slot('Z'), retiredKeys: full });
    });

    it('reads each retired line once, malformed ones and the key in use left out, those of 8 keys with a log line', async () => {
      const log = vi.fn();
      const store = await storeOf({
        a: { installedKey: slot('A'), retiredKeys: [slot('A'), slot('A', '/elsewhere'), slot('B'), slot('B', '/elsewhere'), slot('B'), { ...slot('C'), entry: 'ssh-rsa AAAA' }, 'x', asked('D'), { ...slot('E'), file: 'relative' }] },
        b: { retiredKeys: [...letters].map((letter) => slot(letter)) },
        c: { retiredKeys: 'yes' },
        d: { installedKey: { ...slot('A'), otherFiles: [ADMINS, FILE, 'relative', 3, ADMINS] } },
        e: { installedKey: { ...slot('A'), otherFiles: 'yes' } },
      }, log);
      expect(keysOf(store).retiredKeys).toEqual([slot('B'), slot('B', '/elsewhere'), asked('D')]);
      expect(keysOf(store, 'd').installedKey).toEqual({ ...slot('A'), otherFiles: [ADMINS] });
      expect(keysOf(store, 'e').installedKey).toEqual(slot('A'));
      expect(keysOf(store, 'b').retiredKeys).toEqual([...letters].slice(0, 8).map((letter) => slot(letter)));
      expect(keysOf(store, 'c')).toEqual(none);
      expect(log.mock.calls.flat()).toEqual(['[hosts] b names the lines of 10 retired keys; only the first 8 keys\' are read']);
    });

    it('drops an old line once it is gone from the host, only the line of that entry and file, the mark with the last one', async () => {
      const store = await storeOf({ a: { identityFile: '/k/own', installedKey: slot('A'), retiredKeys: [slot('P'), asked('Q')], sharedInstalledKey: slot('S'), revokePending: true } });
      await store.dropOldKeyLine('a', 'shared', slot('S', '/home/dev/.ssh/authorized_keys2'));
      await store.dropOldKeyLine('a', 'shared', slot('X'));
      await store.dropOldKeyLine('a', 'own', slot('Q'));
      // the key in use is no old line
      await store.dropOldKeyLine('a', 'own', slot('A'));
      expect(keysOf(store)).toEqual({ identityFile: '/k/own', installedKey: slot('A'), retiredKeys: [slot('P'), asked('Q')], sharedInstalledKey: slot('S'), revokePending: true });
      await store.dropOldKeyLine('a', 'shared', slot('S'));
      await store.dropOldKeyLine('a', 'own', slot('P'));
      expect(keysOf(await reopened())).toEqual({ ...none, identityFile: '/k/own', installedKey: slot('A'), retiredKeys: [asked('Q')], revokePending: true });
      await store.dropOldKeyLine('a', 'own', asked('Q'));
      expect(keysOf(await reopened())).toEqual({ ...none, identityFile: '/k/own', installedKey: slot('A') });
    });

    it('records in one write what a check of the key files found: the gone key retired, the mark, and the file ssh is no longer given', async () => {
      const store = await storeOf({
        a: { identityFile: '/k/id_ed25519-a', installedKey: slot('A') },
        b: { identityFile: '/k/id_ed25519-b' },
        // a hand-edited mark is kept only as true, and only with a line it stands for
        c: { retiredKeys: [slot('C')], revokePending: 'yes' },
        d: { installedKey: slot('D'), revokePending: true },
      });
      expect([keysOf(store, 'c').revokePending, keysOf(store, 'd').revokePending]).toEqual([undefined, undefined]);
      let writes = 0;
      const listening = store.onDidChange(() => writes++);
      await store.recordKeyCheck('a', { orphaned: true, goneKey: slot('A'), dropIdentityFile: '/k/id_ed25519-a' });
      listening.dispose();
      expect(writes).toBe(1);
      expect(keysOf(await reopened())).toEqual({ ...none, retiredKeys: [slot('A')], revokePending: true });
      // a key recorded since the check looked stays, and so does its file
      await store.recordInstalledKey('a', slot('B'));
      await store.recordPasswordless('a', path.resolve('/k/new'));
      await store.recordKeyCheck('a', { orphaned: false, goneKey: slot('A'), dropIdentityFile: '/k/id_ed25519-a' });
      expect(keysOf(store)).toEqual({ ...none, identityFile: path.resolve('/k/new'), installedKey: slot('B'), retiredKeys: [slot('A')], revokePending: true });
      // a record that names no line to remove takes no mark; its missing key file still goes
      await store.recordKeyCheck('b', { orphaned: true, dropIdentityFile: '/k/id_ed25519-b' });
      expect(keysOf(await reopened(), 'b')).toEqual(none);
      await store.clearRevokePending('a');
      expect(keysOf(await reopened()).revokePending).toBeUndefined();
    });

    it('keeps the shared line given up in the write that sets the mark, which goes with the last line given up, a shared one in use none', async () => {
      const givenUp = { ...slot('S'), givenUp: true };
      const store = await storeOf({
        a: { sharedInstalledKey: slot('S') },
        b: { retiredKeys: [slot('P')], sharedInstalledKey: slot('S'), revokePending: true },
        // a mark with no retired line stands for the shared one
        c: { sharedInstalledKey: slot('S'), revokePending: true },
        d: { sharedInstalledKey: { ...slot('S'), givenUp: 'yes' } },
      });
      expect(['b', 'c', 'd'].map((id) => keysOf(store, id).sharedInstalledKey)).toEqual([slot('S'), givenUp, slot('S')]);
      await store.recordKeyCheck('a', { orphaned: true, sharedGone: true });
      expect(keysOf(await reopened())).toEqual({ ...none, sharedInstalledKey: givenUp, revokePending: true });
      await store.dropOldKeyLine('a', 'shared', slot('S'));
      expect(keysOf(await reopened())).toEqual(none);
      await store.dropOldKeyLine('b', 'own', slot('P'));
      expect(keysOf(await reopened(), 'b')).toEqual({ ...none, sharedInstalledKey: slot('S') });
    });

    it('forgets only the lines a removal took out, with the identity file it names', async () => {
      const store = await storeOf({ a: { identityFile: '/k/own', installedKey: slot('B'), retiredKeys: [slot('P'), slot('Q')], sharedInstalledKey: slot('S'), revokePending: true } });
      const given = { entry: slot('B').entry, identityFile: '/k/own' };
      await store.forgetKeyLines('a', [slot('A'), slot('P'), slot('Q', ADMINS), slot('S')], given);
      expect(keysOf(await reopened())).toEqual({ ...none, identityFile: '/k/own', installedKey: slot('B'), retiredKeys: [slot('Q')], revokePending: true });
      await store.forgetKeyLines('a', [slot('B'), slot('Q')], given);
      expect(keysOf(await reopened())).toEqual(none);
    });

    it('keeps the key in use while a file its removal did not name holds its line, and forgets every line of one named without a file', async () => {
      const store = await storeOf({ a: { identityFile: '/k/own', installedKey: { ...slot('B', ADMINS), otherFiles: [FILE] } } });
      const given = { entry: slot('B').entry, identityFile: '/k/own' };
      await store.forgetKeyLines('a', [slot('B', ADMINS)], given);
      expect(keysOf(await reopened())).toEqual({ ...none, identityFile: '/k/own', installedKey: slot('B') });
      await store.recordInstalledKey('a', asked('B'));
      await store.forgetKeyLines('a', [slot('B')], given);
      expect(keysOf(await reopened())).toEqual({ ...none, identityFile: '/k/own', installedKey: asked('B') });
      await store.recordInstalledKey('a', slot('B'));
      await store.forgetKeyLines('a', [asked('B')], given);
      expect(keysOf(await reopened())).toEqual(none);
    });
  });

  it('records the shared key line a record signs in with only while it holds none', async () => {
    const fingerprint = `SHA256:${'a'.repeat(43)}`;
    const slot = (letter: string, file = '/home/dev/.ssh/authorized_keys') => ({ fingerprint, entry: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`, file });
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await store.recordSharedInstalledKey(added.host.id, slot('S'));
    await store.recordSharedInstalledKey(added.host.id, slot('T', '/elsewhere'));
    expect((await HostStore.open(userData, () => undefined)).sshHost(added.host.id)!.sharedInstalledKey).toEqual(slot('S'));
    await expect(store.recordSharedInstalledKey(added.host.id, { ...slot('S'), entry: 'ssh-rsa AAAA' })).rejects.toThrow('Not an installed key record');
  });

  it('keeps a palette tone or a #rrggbbaa color, canonicalizes a hand-edited hex, and refuses anything else at the file boundary', async () => {
    const log = vi.fn();
    const ssh = (alias: string, color: unknown): Record<string, unknown> => ({ kind: 'ssh', destination: { kind: 'alias', alias }, name: alias, color, recentFolders: [], settings: {} });
    const container = (key: string, name: string, color: unknown): Record<string, unknown> => ({ kind: 'container', key: key.repeat(32), via: 'b', engine: 'docker', origin: 'attach', containerName: name, user: 'root', name, color, recentFolders: [], settings: {} });
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({
      version: 1,
      authorities: {},
      hosts: {
        a: { ...ssh('a', '#ff0000'), settings: { allowBypass: 'yes', defaultPermissionMode: 'bypassPermissions' } },
        b: { ...ssh('b', 'success'), alwaysCredentialHosts: ['github.com', 'evil/host'], alwaysForgeAccounts: [{ serverId: 'gitlab.com', accountId: 'gitlab.com|1' }, { serverId: 'gitlab.com', accountId: 'github.com|1' }, 'gitlab.com', { serverId: 'gitlab.com', accountId: 'gitlab.com|1' }] },
        c: ssh('c', '#00808099'),
        d: ssh('d', '#00ff00ff;background:url(x)'),
        e: ssh('e', '#00A0A099'),
        f: ssh('f', '#00a0a000'),
        g: ssh('g', '#00A0A0'),
        u: { kind: 'wsl', distro: 'Ubuntu', name: 'Ubuntu', color: '#00808099', recentFolders: [], settings: {} },
        v: { kind: 'wsl', distro: 'Debian', name: 'Debian', color: 'url(x)', recentFolders: [], settings: {} },
        k: container('1', 'web', '#00808099'),
        m: container('2', 'db', 'teal'),
      },
    }));
    const store = await HostStore.open(userData, log);
    expect(store.host('a')?.color).toBe('#ff0000ff');
    expect(store.host('a')?.settings).toEqual({});
    expect(store.host('b')?.color).toBe('success');
    expect(store.host('b')?.alwaysCredentialHosts).toEqual(['github.com']);
    expect(store.host('b')?.alwaysForgeAccounts).toEqual([{ serverId: 'gitlab.com', accountId: 'gitlab.com|1' }]);
    expect(['c', 'd', 'e', 'f', 'g', 'u', 'v', 'k', 'm'].map((id) => store.host(id)?.color)).toEqual(['#00808099', undefined, '#00a0a099', undefined, '#00a0a0ff', '#00808099', undefined, '#00808099', undefined]);
    for (const id of ['d', 'v', 'm']) expect(log).toHaveBeenCalledWith(`[hosts] dropping the color of ${id}: not a palette tone or #rrggbbaa color`);
    expect(log).toHaveBeenCalledWith('[hosts] dropping the color of f: #00a0a000 has zero opacity, which reads as no color');
    for (const [id, color] of [['a', '#ff0000ff'], ['e', '#00a0a099'], ['g', '#00a0a0ff']]) expect(log).toHaveBeenCalledWith(`[hosts] reading the color of ${id} as ${color}, its canonical form`);
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(/(dropping|reading) the color of [bcuk]\b/));
  });

  it('writes a custom color and reads it back', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const added = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    if (!added.ok) throw new Error('setup');
    await store.setHostSetting(added.host.id, { key: 'color', value: canonicalHostColor('#00808099')! });
    expect((await HostStore.open(userData, () => undefined)).host(added.host.id)?.color).toBe('#00808099');
  });

  it('forgets a host with its projects, trust and every order entry, leaving the others', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const prod = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    const dev = await store.addHost({ destination: { kind: 'alias', alias: 'dev-1' }, name: 'dev-1' });
    if (!prod.ok || !dev.ok) throw new Error('setup');
    const prodKey = sshAuthorityKey(prod.host.id);
    const devKey = sshAuthorityKey(dev.host.id);
    await store.addProject(prodKey, { path: '/srv/app', folderKey: '/srv/app', os: 'linux' }, `${prodKey}|/srv/app`, () => []);
    await store.addProject(devKey, { path: '/srv/app', folderKey: '/srv/app', os: 'linux' }, `${devKey}|/srv/app`, () => [`${prodKey}|/srv/app`]);
    await store.grantTrust(prodKey, '/srv/app');
    await store.setGroupCollapsed(prodKey, true, () => [prodKey, devKey]);
    await store.forgetHost(prod.host.id);
    const reread = await HostStore.open(userData, () => undefined);
    expect(reread.hosts().map((host) => host.id)).toEqual([dev.host.id]);
    expect(reread.projects()).toEqual([{ authorityKey: devKey, project: { path: '/srv/app', folderKey: '/srv/app', os: 'linux' } }]);
    expect(reread.isTrusted(prodKey, '/srv/app')).toBe(false);
    expect(reread.order([])).toEqual([]);
    expect(reread.order([`${devKey}|/srv/app`])).toEqual([`${devKey}|/srv/app`]);
    expect(reread.collapsedGroups()).toEqual([]);
  });

  it('keeps a host\'s default terminal profile across a relaunch, drops one out of bounds, and forgets it with the host', async () => {
    const store = await HostStore.open(userData, () => undefined);
    const prod = await store.addHost({ destination: { kind: 'alias', alias: 'prod-1' }, name: 'prod-1' });
    const lab = await store.addWslHost('Ubuntu', 'Ubuntu');
    if (!prod.ok || !lab.ok) throw new Error('setup');
    await store.setDefaultTerminalProfile(prod.host.id, 'zsh');
    await store.setDefaultTerminalProfile(lab.host.id, 'bash');
    await expect(store.setDefaultTerminalProfile(prod.host.id, 'a\nb')).rejects.toThrow('Not a terminal profile id');
    await expect(store.setDefaultTerminalProfile(prod.host.id, 'x'.repeat(201))).rejects.toThrow('Not a terminal profile id');
    expect((await HostStore.open(userData, () => undefined)).host(prod.host.id)?.settings).toEqual({ defaultTerminalProfile: 'zsh' });
    expect((await HostStore.open(userData, () => undefined)).host(lab.host.id)?.settings).toEqual({ defaultTerminalProfile: 'bash' });

    const file = path.join(userData, HOST_STORE_FILE);
    const written = JSON.parse(fs.readFileSync(file, 'utf8')) as { hosts: Record<string, { settings: Record<string, unknown> }> };
    written.hosts[lab.host.id]!.settings = { defaultTerminalProfile: 'x'.repeat(201) };
    fs.writeFileSync(file, JSON.stringify(written));
    const log = vi.fn();
    const reread = await HostStore.open(userData, log);
    expect(reread.host(lab.host.id)?.settings).toEqual({});
    expect(log).toHaveBeenCalledWith(`[hosts] dropping the default terminal profile of ${lab.host.id}: not a profile id`);

    await reread.forgetHost(prod.host.id);
    expect((await HostStore.open(userData, () => undefined)).host(prod.host.id)).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).not.toContain('zsh');
  });

  it('stores groupOrder and keeps it across writes', async () => {
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({ version: 1, authorities: {}, order: [], hosts: {}, groupOrder: ['abc', 'local', 'abc', 3] }));
    const store = await HostStore.open(userData, () => undefined);
    expect(store.groupOrder()).toEqual(['abc', 'local']);
    await store.addHost({ destination: { kind: 'alias', alias: 'x' }, name: 'x' });
    expect(JSON.parse(fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8')).groupOrder).toEqual(['abc', 'local']);
  });

  describe('sidebar order', () => {
    const fileText = (): string => fs.readFileSync(path.join(userData, HOST_STORE_FILE), 'utf8');

    it('writes a permutation of the listed keys, and refuses a missing, extra or repeated key without writing', async () => {
      const store = await HostStore.open(userData, () => undefined);
      expect(await store.setOrder(['b', 'a', 'c'], () => ['a', 'b', 'c'])).toBe(true);
      expect(JSON.parse(fileText()).order).toEqual(['b', 'a', 'c']);
      const before = fileText();
      const changed = vi.fn();
      store.onDidChange(changed);
      for (const order of [['a', 'b'], ['a', 'b', 'c', 'd'], ['a', 'a', 'b'], ['a', 'b', 'x']]) {
        expect(await store.setOrder(order, () => ['a', 'b', 'c'])).toBe(false);
      }
      expect(fileText()).toBe(before);
      expect(changed).not.toHaveBeenCalled();
      expect(store.order(['a', 'b', 'c'])).toEqual(['b', 'a', 'c']);
    });

    it('checks against the keys listed when the write runs, not when it was asked', async () => {
      const store = await HostStore.open(userData, () => undefined);
      let listed = ['a', 'b'];
      const first = store.setOrder(['b', 'a'], () => listed);
      const stale = store.setOrder(['a', 'b'], () => listed);
      listed = ['a', 'b', 'c'];
      expect(await first).toBe(false);
      expect(await stale).toBe(false);
      expect(store.order(listed)).toEqual(['a', 'b', 'c']);
    });

    it('keeps the slots of stored keys that are not listed, as a run without the loopback daemon hides its projects', async () => {
      const store = await HostStore.open(userData, () => undefined);
      await store.setOrder(['a', 'ssh+h|/srv', 'b'], () => ['a', 'ssh+h|/srv', 'b']);
      expect(await store.setOrder(['b', 'a'], () => ['a', 'b'])).toBe(true);
      expect(JSON.parse(fileText()).order).toEqual(['b', 'ssh+h|/srv', 'a']);
      expect(store.order(['a', 'ssh+h|/srv', 'b'])).toEqual(['b', 'ssh+h|/srv', 'a']);
    });

    it('lands on disk by the time an immediate flush settles, as a quit right after a reorder awaits it', async () => {
      const store = await HostStore.open(userData, () => undefined);
      void store.setOrder(['c', 'b', 'a'], () => ['a', 'b', 'c']);
      void store.setGroupOrder(['ssh+h', 'local'], () => ['local', 'ssh+h']);
      await store.flush();
      const reread = await HostStore.open(userData, () => undefined);
      expect(reread.order(['a', 'b', 'c'])).toEqual(['c', 'b', 'a']);
      expect(reread.groups(['local', 'ssh+h'])).toEqual(['ssh+h', 'local']);
    });

    it('adds a project right after its source key, or last without one', async () => {
      const store = await HostStore.open(userData, () => undefined);
      const [app, billing, api] = ['app', 'billing', 'api'].map((name) => path.join(userData, name));
      await store.addProject(LOOPBACK, record(app!), keyOf(app!), () => ['l1', 'l2']);
      expect(store.order(['l1', 'l2', keyOf(app!)])).toEqual(['l1', 'l2', keyOf(app!)]);
      await store.addProject(LOOPBACK, record(billing!), keyOf(billing!), () => ['l1', 'l2', keyOf(app!)], 'l1');
      expect(store.order(['l1', 'l2', keyOf(app!), keyOf(billing!)])).toEqual(['l1', keyOf(billing!), 'l2', keyOf(app!)]);
      // a source no longer listed places it last
      await store.addProject(LOOPBACK, record(api!), keyOf(api!), () => ['l2', keyOf(app!), keyOf(billing!)], 'gone');
      expect(store.order(['l2', keyOf(app!), keyOf(billing!), keyOf(api!)])).toEqual([keyOf(billing!), 'l2', keyOf(app!), keyOf(api!)]);
    });

    it('drops a removed local project\'s key, so a folder added again comes last', async () => {
      const store = await HostStore.open(userData, () => undefined);
      await store.setOrder(['b', 'a', 'c'], () => ['a', 'b', 'c']);
      await store.removeFromOrder('a');
      expect(JSON.parse(fileText()).order).toEqual(['b', 'c']);
      expect(store.order(['b', 'c', 'a'])).toEqual(['b', 'c', 'a']);
    });

    it('places a key right after another before the key is listed, so it shows there once listed', async () => {
      const store = await HostStore.open(userData, () => undefined);
      await store.placeAfter('new', 'a', () => ['a', 'b']);
      expect(store.order(['a', 'b'])).toEqual(['a', 'b']);
      expect(store.order(['a', 'b', 'new'])).toEqual(['a', 'new', 'b']);
    });
  });

  describe('project groups', () => {
    it('reads groups by authority key in first-appearance order, this computer always', () => {
      expect(groupsOf(['C:\\a', 'ssh+h|/srv', 'loopback|C:\\b', 'ssh+h|/x'])).toEqual(['local', 'ssh+h', 'loopback']);
      expect(groupsOf(['ssh+h|/srv'])).toEqual(['local', 'ssh+h']);
      expect(groupsOf([])).toEqual(['local']);
    });

    it('writes a permutation of the listed groups and refuses anything else, keeping hidden groups\' slots', async () => {
      const store = await HostStore.open(userData, () => undefined);
      expect(await store.setGroupOrder(['ssh+h', 'local', 'ssh+g'], () => ['local', 'ssh+h', 'ssh+g'])).toBe(true);
      for (const order of [['local'], ['local', 'ssh+h', 'ssh+g', 'x'], ['local', 'local', 'ssh+h']]) {
        expect(await store.setGroupOrder(order, () => ['local', 'ssh+h', 'ssh+g'])).toBe(false);
      }
      expect(store.groups(['local', 'ssh+h', 'ssh+g'])).toEqual(['ssh+h', 'local', 'ssh+g']);
      // ssh+h hidden: local and ssh+g swap around its slot
      expect(await store.setGroupOrder(['ssh+g', 'local'], () => ['local', 'ssh+g'])).toBe(true);
      expect(store.groups(['local', 'ssh+h', 'ssh+g'])).toEqual(['ssh+h', 'ssh+g', 'local']);
      expect(store.groups(['local', 'ssh+n'])).toEqual(['local', 'ssh+n']);
    });

    it('keeps collapsed groups across a relaunch, refuses an unlisted group and reads them defensively', async () => {
      const store = await HostStore.open(userData, () => undefined);
      await store.setGroupCollapsed('ssh+h', true, () => ['local', 'ssh+h']);
      await store.setGroupCollapsed('local', true, () => ['local', 'ssh+h']);
      await store.setGroupCollapsed('local', false, () => ['local', 'ssh+h']);
      await expect(store.setGroupCollapsed('ssh+x', true, () => ['local', 'ssh+h'])).rejects.toThrow('No project group');
      expect((await HostStore.open(userData, () => undefined)).collapsedGroups()).toEqual(['ssh+h']);
      fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({ version: 1, authorities: {}, order: [], collapsedGroups: ['ssh+h', 4, '', 'ssh+h'] }));
      expect((await HostStore.open(userData, () => undefined)).collapsedGroups()).toEqual(['ssh+h']);
      fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({ version: 1, authorities: {}, order: [], collapsedGroups: 'local' }));
      expect((await HostStore.open(userData, () => undefined)).collapsedGroups()).toEqual([]);
    });
  });

  it('drops a host record whose destination could reach ssh as an option or a second line', async () => {
    const log = vi.fn();
    const host = (destination: unknown): unknown => ({ kind: 'ssh', destination, name: 'n', recentFolders: [], settings: {} });
    fs.writeFileSync(path.join(userData, HOST_STORE_FILE), JSON.stringify({
      version: 1, authorities: {}, order: [],
      hosts: {
        a: host({ kind: 'alias', alias: '-oProxyCommand=x' }),
        b: host({ kind: 'address', host: 'h\nx', options: [] }),
        c: host({ kind: 'address', host: 'h', port: 70000, options: [] }),
        d: host({ kind: 'address', host: 'h', options: [{ name: '-F', value: 'x' }] }),
        'bad id!': host({ kind: 'alias', alias: 'ok' }),
        e: host({ kind: 'alias', alias: 'fine' }),
      },
    }));
    const store = await HostStore.open(userData, log);
    expect(store.hosts().map((record) => record.id)).toEqual(['e']);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('malformed host record'));
  });
});

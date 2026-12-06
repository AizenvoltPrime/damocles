import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ControlIndex, credentialExclusions } from '../control-files';
import { DAMOCLES_HOME_DIR } from '../paths';
import { PI_AGENT_DIR } from '../pi-session/agent-dir';
import { controlFileVerdict } from '../pi-session/control-file-gate';
import { MCP_OAUTH_DIR } from '../pi-session/mcp/paths';
import { initPiLoader } from '../pi-session/pi-loader';
import { TOOL_GREP, TOOL_READ } from '../../shared/tool-names';
import { classifyControlPath } from '../../__mocks__/control-file-probes';
import { installFakePlatform } from '../../__mocks__/fake-platform';

/** Mount rows a test adds to this process's mount table, every path a read of the file system was given, and whether names on another computer's mount answer. */
const mounts = vi.hoisted(() => ({ rows: [] as string[], touched: [] as string[], remoteHangs: false }));

vi.mock('../link-index/remote-links', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../link-index/remote-links')>();
  return {
    ...actual,
    remoteNameReader: (...args: Parameters<typeof actual.remoteNameReader>) => {
      const read = actual.remoteNameReader(...args);
      return (p: string) => (mounts.remoteHangs ? Promise.reject(new Error(`readlink(${p}) did not answer within 2000 ms`)) : read(p));
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const touching = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    mounts.touched.push(String(args[0]));
    return read(...args);
  }) as F;
  return {
    ...actual,
    readFile: (async (file: string, options: unknown) => (file === '/proc/self/mountinfo'
      ? `${await actual.readFile(file, 'utf8')}${mounts.rows.join('')}`
      : touching(actual.readFile as (file: string, options: unknown) => Promise<unknown>)(file, options))) as typeof actual.readFile,
    lstat: touching(actual.lstat),
    stat: touching(actual.stat),
    readlink: touching(actual.readlink),
    realpath: touching(actual.realpath),
    readdir: touching(actual.readdir),
    access: touching(actual.access),
    open: touching(actual.open),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const touching = <F extends (...args: never[]) => unknown>(read: F): F => ((...args: Parameters<F>) => {
    mounts.touched.push(String(args[0]));
    return read(...args);
  }) as F;
  return {
    ...actual,
    lstatSync: touching(actual.lstatSync),
    statSync: touching(actual.statSync),
    readlinkSync: touching(actual.readlinkSync),
    realpathSync: Object.assign(touching(actual.realpathSync), { native: touching(actual.realpathSync.native) }),
    existsSync: touching(actual.existsSync),
  };
});

/** A mountinfo row mounting a file system of `type` at `at`, whose files lie on device `dev`. */
const row = (at: string, type: string, dev: bigint): string =>
  `990 1 ${(dev >> 8n) & 0xfffn}:${(dev & 0xffn) | ((dev >> 12n) & ~0xffn)} / ${at} rw - ${type} server:/export rw\n`;

describe.runIf(process.platform === 'linux')('control entries on another computer', () => {
  const project = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-remote-')));
  const auth = path.join(PI_AGENT_DIR, 'auth.json');
  const ssh = path.join(DAMOCLES_HOME_DIR, 'ssh');
  const make = (file: string): string => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'x');
    return file;
  };
  const linked = (file: string, name: string): string => {
    const link = path.join(project, name);
    fs.rmSync(link, { force: true });
    fs.linkSync(file, link);
    return link;
  };
  const reached = (folder: string): string[] => mounts.touched.filter((touched) => touched === folder || touched.startsWith(`${folder}/`));

  beforeAll(async () => {
    await initPiLoader();
    make(auth);
    make(path.join(ssh, 'id_ed25519'));
  });
  afterEach(() => {
    mounts.rows.length = 0;
    mounts.touched.length = 0;
    mounts.remoteHangs = false;
    installFakePlatform();
  });

  it('are placed from the mount table and the link texts there, which a worker of their own reads, so a decision reads nothing on that computer on core\'s threads', async () => {
    installFakePlatform();
    mounts.rows.push(row(PI_AGENT_DIR, 'nfs4', fs.statSync(PI_AGENT_DIR, { bigint: true }).dev));
    mounts.touched.length = 0;
    await ControlIndex.load(project);
    expect(reached(PI_AGENT_DIR)).toEqual([]);
  });

  it('leave a file with another name on their device to the file entries\' own identities, which are compared exactly', async () => {
    installFakePlatform();
    mounts.rows.push(row(PI_AGENT_DIR, 'nfs4', fs.statSync(PI_AGENT_DIR, { bigint: true }).dev));
    const pair = make(path.join(project, 'pnpm', 'index.js'));
    linked(pair, 'index-copy.js');
    expect(await classifyControlPath(pair, project)).toBeUndefined();
    expect(await classifyControlPath(linked(auth, 'auth-copy.json'), project)).toMatchObject({ class: 'credential', entry: auth });
  });

  it('block a file with another name on the device of a credential folder there, whose files cannot be listed', async () => {
    installFakePlatform();
    mounts.rows.push(row(ssh, 'nfs4', fs.statSync(ssh, { bigint: true }).dev));
    const pair = make(path.join(project, 'pnpm', 'other.js'));
    linked(pair, 'other-copy.js');
    mounts.touched.length = 0;
    expect(await classifyControlPath(pair, project)).toMatchObject({ class: 'credential', undecided: { folder: ssh, cause: 'remote' } });
    expect(reached(ssh)).toEqual([]);
  });

  it('are found where a link there leads back to this computer, by a search rooted there and by a hard link to a file there', async () => {
    const mcp = path.dirname(MCP_OAUTH_DIR);
    const local = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cf-scratch-')));
    const token = make(path.join(local, 'oauth', 'sha256-a', 'tokens.json'));
    fs.rmSync(MCP_OAUTH_DIR, { recursive: true, force: true });
    fs.mkdirSync(mcp, { recursive: true });
    fs.symlinkSync(path.join(local, 'oauth'), MCP_OAUTH_DIR);
    try {
      installFakePlatform();
      mounts.rows.push(row(mcp, 'nfs4', fs.statSync(mcp, { bigint: true }).dev + 9n));
      mounts.touched.length = 0;
      const copy = linked(token, 'token-copy.json');
      // matched in the table of the folder the link leads to, once it is read
      await vi.waitFor(async () => {
        const match = await classifyControlPath(copy, project);
        expect(match).toMatchObject({ class: 'credential', entry: MCP_OAUTH_DIR });
        expect(match).not.toHaveProperty('indexing');
      });
      const exclusions = await credentialExclusions(local, project);
      expect(exclusions.covers('oauth/sha256-a/tokens.json')).toBe(true);
      expect(reached(mcp)).toEqual([]);
    } finally {
      fs.rmSync(MCP_OAUTH_DIR, { force: true });
      fs.rmSync(local, { recursive: true, force: true });
    }
  });

  it('block a search and a file with another name, naming why, where a link text there cannot be read in time', async () => {
    installFakePlatform();
    mounts.rows.push(row(DAMOCLES_HOME_DIR, 'nfs4', fs.statSync(DAMOCLES_HOME_DIR, { bigint: true }).dev));
    mounts.remoteHangs = true;
    const pair = make(path.join(project, 'pnpm', 'hung.js'));
    linked(pair, 'hung-copy.js');
    const undecided = { class: 'credential', undecided: { cause: 'unplaced' } };
    expect(await classifyControlPath(pair, project)).toMatchObject(undecided);
    expect(await classifyControlPath(make(path.join(project, 'pnpm', 'lone.js')), project)).toBeUndefined();
    await expect(credentialExclusions(project, project)).rejects.toThrow(/could not read where/);
    // file entries alone there, which no table answers for
    mounts.rows.length = 0;
    mounts.rows.push(row(PI_AGENT_DIR, 'nfs4', fs.statSync(PI_AGENT_DIR, { bigint: true }).dev));
    expect(await classifyControlPath(pair, project)).toMatchObject(undecided);
    const reason = /^Damocles could not find where .+ lies, since a link on its way, on another computer, could not be read\. Until it can, Damocles cannot tell whether this call reaches it\.$/;
    for (const [tool, input] of [[TOOL_GREP, { pattern: 'x', path: project }], [TOOL_READ, { file_path: pair }]] as const) {
      const verdict = await controlFileVerdict(tool, input, project, { mcpReadOnly: false });
      expect(verdict).toMatchObject({ block: { kind: 'credential' } });
      expect(verdict !== undefined && 'reason' in verdict ? verdict.reason : undefined).toMatch(reason);
    }
  });
});

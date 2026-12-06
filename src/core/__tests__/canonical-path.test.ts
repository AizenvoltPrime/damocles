import * as os from 'node:os';
import { describe, expect, it, vi } from 'vitest';

// How often the host check reads the interface list, which costs about 5 ms a read; this computer has one LAN address.
const reads = vi.hoisted(() => ({ interfaces: 0 }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, networkInterfaces: () => (reads.interfaces++, { lo: [{ address: '127.0.0.1' }, { address: '::1' }], lan: [{ address: '192.168.1.20' }, { address: 'fe80::1' }] }) };
});
import type { BigIntStats, Stats } from 'node:fs';
import { canonicalPath, drivePlacement, hostIdentities, placementThroughDrives, rawVolumeRoot, rememberedReads, spelledPath, type ComputerFacts, type PathPlacement, type PathQueries, type PlacePath } from '../canonical-path';
import type { ShareFolder } from '../net-shares';

// this computer's share table as NetShareGetInfo answers it through net-shares.ts, by lower-cased name
const SHARES: Readonly<Record<string, ShareFolder>> = {
  'c$': { folder: 'C:\\' },
  'd$': { folder: 'd:\\' },
  'admin$': { folder: 'C:\\WINDOWS' },
  users: { folder: 'C:\\Users' },
  'hidden$': { folder: 'D:\\work\\' },
  odd: { folder: '\\\\?\\Volume{1}\\x' },
  locked: { failed: 'NetShareGetInfo(locked) failed with error 5' },
  'f$': { failed: 'koffi could not load NetShareGetInfo' },
};

const HOSTS = [
  '\uFEFF# Copyright (c) Microsoft Corp.',
  '127.0.0.1       dev.test   api.dev.test # local sites',
  '  ::1 six.test',
  '::ffff:127.0.0.1 mapped.test',
  '192.168.1.20\tlan-self.test',
  '10.0.0.9 elsewhere.test',
  '# 127.0.0.1 commented.test',
  '0.0.0.0 blackhole.test',
].join('\r\n');

/** A computer named NB-NAME (NetBIOS), pc-dns (DNS host) in corp.example (its DNS domain, which names no computer). */
const FACTS: ComputerFacts = { names: ['NB-NAME', 'pc-dns', 'pc-dns.corp.example', 'PHYS-NB', 'phys-dns', 'phys-dns.corp.example'], hostsFile: HOSTS };

// Z: a volume; Q: another computer's share; Y: and W: this computer's shares; S: a subst drive onto Y:, and L: and M: onto each other
const DOS_DEVICES: Readonly<Record<string, string>> = {
  'Z:': '\\Device\\HarddiskVolume7',
  'Q:': '\\Device\\LanmanRedirector\\;Q:0\\server\\share',
  'Y:': '\\Device\\LanmanRedirector\\;Y:0000000000012345\\localhost\\Users',
  'W:': '\\Device\\LanmanRedirector\\;W:0\\pc-dns.other.example\\C$',
  'S:': '\\??\\Y:\\me',
  'L:': '\\??\\M:\\',
  'M:': '\\??\\L:\\',
};

/** This computer's placement with `facts`, sharing SHARES, and the drives of DOS_DEVICES; `asked` records each share and facts read. */
function placement(facts: ComputerFacts = FACTS, asked: string[] = []): PathPlacement {
  const factsRead = (): ComputerFacts => (asked.push('facts'), facts);
  const shareFolder = (name: string): ShareFolder => (asked.push(name), SHARES[name] ?? { missing: true });
  const dosDevice = (name: string): string | null => DOS_DEVICES[name] ?? null;
  return {
    ...hostIdentities(factsRead, async () => factsRead()),
    dosDevice,
    dosDeviceLater: async (name) => dosDevice(name),
    shareFolder,
    shareFolderLater: async (name) => shareFolder(name),
  };
}

const queriesOf = (place: PathPlacement): PathQueries => rememberedReads({ placement: place }).queries;

const LOCAL_HOSTS = [
  'localhost', 'LOCALHOST', '127.0.0.1', '127.4.5.6', '::1', '[::1]', '0--1.ipv6-literal.net',
  'NB-NAME', 'nb-name', 'PC-DNS', 'pc-dns.corp.example', 'PHYS-NB', 'phys-dns', 'phys-dns.corp.example',
  '192.168.1.20', 'fe80--1.ipv6-literal.net', 'fe80--1s12.ipv6-literal.net',
  '::ffff:127.0.0.1', '[::ffff:127.0.0.1]', '--ffff-7f00-1.ipv6-literal.net', '--ffff-127.0.0.1.ipv6-literal.net', '0-0-0-0-0-ffff-7f00-1.ipv6-literal.net',
  '::ffff:192.168.1.20', '--ffff-c0a8-114.ipv6-literal.net',
  '127.1', '2130706433', '0x7f000001', '0177.0.0.1', '127.0.0.01', '0300.0250.1.20', '192.168.276',
  'dev.test', 'API.dev.test', 'six.test', 'mapped.test', 'lan-self.test',
  // a DNS name's one trailing dot roots it, so it names the same host
  'localhost.', 'pc-dns.', 'NB-NAME.', 'pc-dns.corp.example.', 'dev.test.', '0--1.ipv6-literal.net.',
];

// this computer's names under a domain it does not have, which DNS may give another computer
const AMBIGUOUS_HOSTS = ['pc-dns.other.example', 'NB-NAME.corp.example', 'phys-dns.corp.example.test', 'pc-dns.other.example.'];

const OTHER_HOSTS = [
  'server', 'corp.example', 'localhost..', 'elsewhere.test.', 'localhost@SSL', 'localhost@8080', 'pc-dns@SSL@443',
  '10.0.0.9', '::ffff:10.0.0.9', '--ffff-a00-9.ipv6-literal.net', '0.0.0.0', '::2', '10.9', '0xa000009', '1.2.3.4.5', 'cafe.face',
  'elsewhere.test', 'commented.test', 'blackhole.test', 'copyright', '#',
];

const identityOf = (host: string, facts: ComputerFacts = FACTS): string => hostIdentities(() => facts, async () => facts).hostIdentity(host);

describe('the host check', () => {
  it('proves this computer by every name and address it answers to', () => {
    expect(LOCAL_HOSTS.filter((host) => identityOf(host) !== 'this')).toEqual([]);
  });

  it('holds this computer\'s name under another domain possibly another computer', () => {
    expect(AMBIGUOUS_HOSTS.filter((host) => identityOf(host) !== 'ambiguous')).toEqual([]);
  });

  it('reads a host it cannot prove is this computer, or possibly it, as another computer', () => {
    expect(OTHER_HOSTS.filter((host) => identityOf(host) !== 'other')).toEqual([]);
  });

  it('gives the same answer off the host thread', async () => {
    const { hostIdentity, hostIdentityLater } = hostIdentities(() => FACTS, async () => FACTS);
    const hosts = [...LOCAL_HOSTS, ...AMBIGUOUS_HOSTS, ...OTHER_HOSTS];
    expect(await Promise.all(hosts.map(hostIdentityLater))).toEqual(hosts.map(hostIdentity));
  });

  it('decides an address literal and localhost with no fact of this computer, and asks for them for a name', async () => {
    const asked: string[] = [];
    const { hostIdentity } = placement(FACTS, asked);
    expect(['localhost', '127.1', '::1', '192.168.1.20', '10.0.0.9', '::ffff:10.0.0.9'].map(hostIdentity)).toEqual(['this', 'this', 'this', 'this', 'other', 'other']);
    expect(asked).toEqual([]);
    expect(hostIdentity('nb-name')).toBe('this');
    expect(asked).toEqual(['facts']);
    // without a placement a name throws, so a gate blocks rather than read it as another computer's
    const unplaced = rememberedReads().queries;
    expect(unplaced.hostIdentity('0x7f000001')).toBe('this');
    expect(() => unplaced.hostIdentity('nb-name')).toThrow('no placement');
    await expect(rememberedReads().settle((queries) => queries.hostIdentity('nb-name'))).rejects.toThrow('no placement');
  });

  it('reads no hosts file when there is none, and leaves its names to other hosts', () => {
    expect(identityOf('dev.test', { ...FACTS, hostsFile: undefined })).toBe('other');
  });

  it('reads an address of a hosts line with a zone id as that address, and a malformed address as no address', () => {
    const facts = { ...FACTS, hostsFile: 'fe80::1%12 nas.test\r\n127.999.0.1 bad.test\r\nfe80::2%eth0 other.test' };
    expect(['nas.test', 'bad.test', 'other.test'].map((host) => identityOf(host, facts))).toEqual(['this', 'other', 'other']);
  });

  // Windows may connect a name with several hosts lines to any of them.
  it('holds a name the hosts file gives both this computer and another address possibly another computer', () => {
    const facts = { ...FACTS, hostsFile: '10.0.0.9 mixed.test\r\n127.0.0.1 mixed.test\r\n127.0.0.1 two.test\r\n::1 TWO.test\r\n10.0.0.9 pc-dns.away.test' };
    expect(['mixed.test', 'MIXED.test', 'two.test', 'pc-dns.away.test'].map((host) => identityOf(host, facts))).toEqual(['ambiguous', 'ambiguous', 'this', 'other']);
  });

  it('reads the interface list once per host in a pass, and again in the next pass', () => {
    for (let pass = 1; pass <= 2; pass++) {
      reads.interfaces = 0;
      const queries = queriesOf(placement());
      for (let k = 0; k < 20; k++) queries.hostIdentity('192.168.1.20');
      expect(reads.interfaces).toBe(1);
    }
  });
});

describe.runIf(process.platform === 'win32')('drivePlacement (win32)', () => {
  it('places a share of this computer by every name and address it answers to', () => {
    const queries = queriesOf(placement());
    const misplaced = LOCAL_HOSTS.filter((host) => {
      const placed = drivePlacement(`\\\\${host}\\Users\\me\\a.ts`, queries);
      return placed === undefined || !('drivePath' in placed) || placed.drivePath !== 'C:\\Users\\me\\a.ts';
    });
    expect(misplaced).toEqual([]);
  });

  it('leaves another computer\'s path unplaced, and never asks for its share', () => {
    const asked: string[] = [];
    const queries = queriesOf(placement(FACTS, asked));
    expect(OTHER_HOSTS.filter((host) => drivePlacement(`\\\\${host}\\C$\\a.ts`, queries) !== undefined)).toEqual([]);
    expect(asked.filter((read) => read !== 'facts')).toEqual([]);
  });

  it('maps any disk share through the share table, admin, hidden and user-created alike, its name in any case', () => {
    const queries = queriesOf(placement());
    const placed = (target: string) => drivePlacement(target, queries);
    expect(placed('\\\\localhost\\C$\\Users\\me\\a.ts')).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(placed('\\\\localhost\\c$')).toEqual({ drivePath: 'C:\\' });
    expect(placed('\\\\localhost\\d$\\x')).toEqual({ drivePath: 'D:\\x' });
    expect(placed('\\\\localhost\\ADMIN$\\System32\\drivers')).toEqual({ drivePath: 'C:\\WINDOWS\\System32\\drivers' });
    expect(placed('\\\\localhost\\USERS')).toEqual({ drivePath: 'C:\\Users' });
    expect(placed('//localhost/Hidden$/repo/a.ts')).toEqual({ drivePath: 'D:\\work/repo/a.ts' });
  });

  it('places the \\\\?\\UNC and \\\\.\\UNC spellings, the latter as Win32 rewrites it', () => {
    const queries = queriesOf(placement());
    expect(drivePlacement('\\\\?\\UNC\\pc-dns\\Users\\me\\a.ts.', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts.' });
    expect(drivePlacement('\\\\.\\UNC\\pc-dns\\Users\\me\\a.ts. ', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(drivePlacement('\\\\?\\UNC\\server\\Users\\me\\a.ts', queries)).toBeUndefined();
  });

  it('says why it cannot place a share of this computer: no disk share of that name, or a folder Windows did not give', () => {
    const queries = queriesOf(placement());
    for (const share of ['NoSuch', 'IPC$', 'LASER', 'E$']) expect(drivePlacement(`\\\\localhost\\${share}\\a.ts`, queries)).toEqual({ unplaced: 'missingShare', below: '\\a.ts' });
    expect(drivePlacement('\\\\NB-NAME\\locked\\x\\a.ts', queries)).toEqual({ unplaced: 'unreadableShare', below: '\\x\\a.ts' });
    expect(drivePlacement('\\\\NB-NAME\\odd', queries)).toEqual({ unplaced: 'unreadableShare', below: '\\' });
  });

  it('says a share of a host that may be another computer is unplaced, with where it opens if the host is this computer', () => {
    const queries = queriesOf(placement());
    expect(drivePlacement('\\\\pc-dns.other.example\\Users\\a.ts', queries)).toEqual({ unplaced: 'ambiguousHost', host: 'pc-dns.other.example', ifThisComputer: { drivePath: 'C:\\Users\\a.ts' } });
    expect(drivePlacement('\\\\?\\UNC\\NB-NAME.corp.example\\locked\\a.ts', queries)).toEqual({ unplaced: 'ambiguousHost', host: 'NB-NAME.corp.example', ifThisComputer: { unplaced: 'unreadableShare', below: '\\a.ts' } });
  });

  it('places a drive\'s and a volume\'s device paths as their drive\'s, a \\\\.\\ path as Win32 rewrites it, and asks about no host', () => {
    const asked: string[] = [];
    const queries = queriesOf(placement(FACTS, asked));
    expect(drivePlacement('\\\\?\\c:\\a\\b.', queries)).toEqual({ drivePath: 'C:\\a\\b.' });
    expect(drivePlacement('\\\\.\\C:\\a\\b.', queries)).toEqual({ drivePath: 'C:\\a\\b' });
    expect(drivePlacement('\\\\?\\GLOBALROOT\\Device\\HarddiskVolume7\\a\\b.', queries)).toEqual({ drivePath: 'Z:\\a\\b.' });
    expect(drivePlacement('\\\\.\\globalroot\\device\\harddiskvolume7\\a\\b.', queries)).toEqual({ drivePath: 'Z:\\a\\b' });
    expect(drivePlacement('\\\\?\\GLOBALROOT\\Device\\HarddiskVolume7\\', queries)).toEqual({ drivePath: 'Z:\\' });
    expect(drivePlacement('\\\\?\\GLOBALROOT\\Device\\HarddiskVolume8\\a', queries)).toBeUndefined();
    expect(drivePlacement('\\\\?\\GLOBALROOT\\Device\\Mup\\server\\share\\a', queries)).toBeUndefined();
    expect(drivePlacement('C:\\a', queries)).toBeUndefined();
    expect(drivePlacement('\\\\?\\Volume{1}\\a', queries)).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it('places no device path without a separator after its drive or device, which opens the raw volume, and gives that volume\'s drive', () => {
    const queries = queriesOf(placement());
    const bare = ['\\\\.\\C:', '\\\\?\\c:', '//./C:', '\\\\?/C:', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume7', '\\\\.\\globalroot\\device\\harddiskvolume7'];
    expect(bare.map((target) => drivePlacement(target, queries))).toEqual(bare.map(() => undefined));
    expect(bare.map((target) => placementThroughDrives(target, queries))).toEqual(bare.map(() => undefined));
    expect(bare.map((target) => rawVolumeRoot(target, queries))).toEqual(['C:\\', 'C:\\', 'C:\\', 'C:\\', 'Z:\\', 'Z:\\']);
    // as Win32 rewrites them, which only the exact `\\?\` prefix escapes
    expect(['\\\\.\\C:.', '\\\\.\\C: ', '//./c:. ', '\\\\.\\GLOBALROOT\\Device\\HarddiskVolume7.'].map((target) => rawVolumeRoot(target, queries))).toEqual(['C:\\', 'C:\\', 'C:\\', 'Z:\\']);
    for (const placed of ['\\\\?\\C:.', '\\\\.\\C:\\', '\\\\?\\C:\\x', 'C:\\', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume7\\', '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume8', '\\\\?\\Volume{1}']) {
      expect(rawVolumeRoot(placed, queries), placed).toBeUndefined();
    }
  });

  it('places a share through the path functions only with this computer\'s placement, and throws without it', () => {
    const unplaced = rememberedReads().queries;
    expect(drivePlacement('\\\\10.0.0.9\\share\\a.ts', unplaced)).toBeUndefined();
    expect(drivePlacement('\\\\?\\C:\\a.ts', unplaced)).toEqual({ drivePath: 'C:\\a.ts' });
    for (const target of ['\\\\localhost\\C$\\a.ts', '\\\\PC\\C$\\a.ts']) {
      expect(() => canonicalPath(target, unplaced), target).toThrow('no placement');
      expect(() => spelledPath(target, unplaced), target).toThrow('no placement');
    }
    const drive = os.tmpdir().slice(0, 1).toUpperCase();
    // the admin share of the temporary folder's drive, whatever its letter
    const queries = queriesOf({ ...placement(), shareFolder: (name) => (name === `${drive.toLowerCase()}$` ? { folder: `${drive}:\\` } : SHARES[name] ?? { missing: true }) });
    const missing = `${drive}:\\damocles-missing-${process.pid}\\a.ts`;
    expect(canonicalPath(`\\\\192.168.1.20\\${drive}$\\damocles-missing-${process.pid}\\a.ts`, queries)).toBe(missing);
    expect(spelledPath(`\\\\nb-name\\${drive.toLowerCase()}$\\damocles-missing-${process.pid}\\a.ts`, queries)).toBe(missing);
  });

  it('places an admin share at its drive\'s root when the share table cannot be read, marked unread, and leaves a missing one unplaced', () => {
    const queries = queriesOf(placement());
    // a share a user made of that name, with admin shares off, would open elsewhere
    expect(drivePlacement('\\\\localhost\\F$\\x\\a.ts', queries)).toEqual({ drivePath: 'F:\\x\\a.ts', unread: '\\x\\a.ts' });
    expect(drivePlacement('\\\\?\\UNC\\NB-NAME\\f$', queries)).toEqual({ drivePath: 'F:\\', unread: '\\' });
    expect(drivePlacement('\\\\localhost\\C$\\a.ts', queries)).toEqual({ drivePath: 'C:\\a.ts' });
    expect(drivePlacement('\\\\localhost\\E$\\a.ts', queries)).toEqual({ unplaced: 'missingShare', below: '\\a.ts' });
  });

  it('opens only the exact \\\\?\\ prefix verbatim, and any other device spelling as Win32 rewrites it', () => {
    const queries = queriesOf(placement());
    expect(drivePlacement('\\\\?\\C:\\a\\b.', queries)).toEqual({ drivePath: 'C:\\a\\b.' });
    expect(drivePlacement('//?/C:/a/b.', queries)).toEqual({ drivePath: 'C:/a/b' });
    expect(drivePlacement('\\\\?/C:\\a\\b. ', queries)).toEqual({ drivePath: 'C:\\a\\b' });
    expect(drivePlacement('//?/GLOBALROOT\\Device\\HarddiskVolume7\\a.', queries)).toEqual({ drivePath: 'Z:\\a' });
    expect(drivePlacement('//?/UNC/pc-dns/Users/a.ts.', queries)).toEqual({ drivePath: 'C:\\Users/a.ts' });
    expect(drivePlacement('\\\\?\\UNC\\pc-dns\\Users\\a.ts.', queries)).toEqual({ drivePath: 'C:\\Users\\a.ts.' });
  });

  it('follows a mapped or subst drive letter to where Windows sends it before placing the path', () => {
    const queries = queriesOf(placement());
    expect(placementThroughDrives('Y:\\me\\a.ts', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(placementThroughDrives('y:\\', queries)).toEqual({ drivePath: 'C:\\Users\\' });
    expect(placementThroughDrives('S:\\a.ts', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(placementThroughDrives('W:\\Users\\a.ts', queries)).toEqual({ unplaced: 'ambiguousHost', host: 'pc-dns.other.example', ifThisComputer: { drivePath: 'C:\\Users\\a.ts' } });
    // a subst drive followed to a local folder opens that folder, also through a letter that leads to another subst letter
    const subst = queriesOf({ ...placement(), dosDevice: (name) => (name === 'T:' ? '\\??\\C:\\work' : name === 'U:' ? '\\??\\T:\\sub' : DOS_DEVICES[name] ?? null) });
    expect(placementThroughDrives('T:\\a.ts', subst)).toEqual({ drivePath: 'C:\\work\\a.ts' });
    expect(placementThroughDrives('t:\\', subst)).toEqual({ drivePath: 'C:\\work\\' });
    expect(placementThroughDrives('U:\\a.ts', subst)).toEqual({ drivePath: 'C:\\work\\sub\\a.ts' });
    expect(placementThroughDrives('\\\\localhost\\Users\\a.ts', queries)).toEqual({ drivePath: 'C:\\Users\\a.ts' });
    for (const other of ['Q:\\a.ts', 'Z:\\a.ts', 'C:\\a.ts', 'L:\\a.ts']) expect(placementThroughDrives(other, queries), other).toBeUndefined();
  });

  it('follows the drive letter a drive\'s device path names as it follows the drive path', () => {
    const queries = queriesOf(placement());
    expect(placementThroughDrives('\\\\?\\Y:\\me\\a.ts', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(placementThroughDrives('\\\\.\\S:\\a.ts.', queries)).toEqual({ drivePath: 'C:\\Users\\me\\a.ts' });
    expect(placementThroughDrives('\\\\?\\W:\\Users\\a.ts', queries)).toEqual({ unplaced: 'ambiguousHost', host: 'pc-dns.other.example', ifThisComputer: { drivePath: 'C:\\Users\\a.ts' } });
    // another computer's share keeps its drive path, which the caller reads through the drive mapping
    expect(placementThroughDrives('\\\\?\\Q:\\a.ts', queries)).toEqual({ drivePath: 'Q:\\a.ts' });
    expect(placementThroughDrives('\\\\?\\c:\\a.ts.', queries)).toEqual({ drivePath: 'C:\\a.ts.' });
  });

  describe('a link onto a share', () => {
    const LINK = 'C:\\proj\\k';
    const AGENT = 'C:\\Users\\me\\.damocles\\pi\\agent';
    /** `C:\proj\k` links to `target`, `C:\proj` and AGENT exist, and every path through the link or on a share reads nothing, as the gate's reads (`onChatHosts`). */
    const linkedTo = (target: string): PathQueries => {
      const place = placement();
      const exists = (p: string): boolean => /^[\\/]{2}/.test(p) || p.toLowerCase().startsWith(LINK.toLowerCase()) ? false : p === 'C:\\' || p === 'C:\\proj' || AGENT.toLowerCase().startsWith(p.toLowerCase()) || p.toLowerCase().startsWith(AGENT.toLowerCase());
      return rememberedReads({
        source: {
          realpath: (p) => (exists(p) ? p : null),
          lstat: (p) => (p === LINK ? ({ isSymbolicLink: () => true, isFile: () => false, isDirectory: () => false } as Stats) : null),
          lstatBigint: () => null,
          readlink: (p) => (p === LINK ? target : null),
          readText: () => null,
          exists,
          hardLinkNames: () => ({ names: [] }),
          hostIdentity: place.hostIdentity,
          dosDevice: place.dosDevice,
          shareFolder: place.shareFolder,
        },
      }).queries;
    };
    const strict: PlacePath = (target, queries) => {
      const placed = drivePlacement(target, queries);
      return placed !== undefined && 'ifThisComputer' in placed ? placed.ifThisComputer : placed;
    };

    it('follows it with the placement its caller gives, a host that may be this computer read as this computer\'s', () => {
      const queries = linkedTo('\\\\pc-dns.other.example\\C$\\Users\\me\\.damocles\\pi\\agent');
      expect(canonicalPath(`${LINK}\\auth.json`, queries, strict)).toBe(`${AGENT}\\auth.json`);
      expect(canonicalPath(`${LINK}\\auth.json`, linkedTo('W:\\Users\\me\\.damocles\\pi\\agent'), (target, reads) => {
        const placed = placementThroughDrives(target, reads);
        return placed !== undefined && 'ifThisComputer' in placed ? placed.ifThisComputer : placed;
      })).toBe(`${AGENT}\\auth.json`);
    });

    it('places where realpath leads, a link it resolved onto a share of this computer included, and resolves on from there', () => {
      const share = '\\\\NB-NAME\\Users\\me\\.damocles\\pi\\agent';
      const queries = rememberedReads({
        source: {
          ...linkedTo(share),
          // realpath resolves a link on its walk onto the share, which only placement leads back to a drive
          realpath: (p) => (p.toLowerCase() === `${LINK}\\auth.json`.toLowerCase() ? `${share}\\auth.json` : /^[\\/]{2}/.test(p) ? null : AGENT.toLowerCase().startsWith(p.toLowerCase()) || p.toLowerCase().startsWith(AGENT.toLowerCase()) ? p : null),
        },
      }).queries;
      expect(canonicalPath(`${LINK}\\auth.json`, queries)).toBe(`${AGENT}\\auth.json`);
      expect(canonicalPath(`${LINK}\\auth.json`, queries, strict)).toBe(`${AGENT}\\auth.json`);
    });

    it('ends at the link\'s target when no drive path places it, so its place below the share can be read', () => {
      expect(canonicalPath(`${LINK}\\auth.json`, linkedTo('\\\\pc-dns.other.example\\C$\\Users\\me\\.damocles\\pi\\agent'))).toBe('\\\\pc-dns.other.example\\C$\\Users\\me\\.damocles\\pi\\agent\\auth.json');
      expect(canonicalPath(`${LINK}\\auth.json`, linkedTo('\\\\NB-NAME\\locked\\.damocles\\pi\\agent'), strict)).toBe('\\\\NB-NAME\\locked\\.damocles\\pi\\agent\\auth.json');
      expect(canonicalPath(`${LINK}\\auth.json`, linkedTo('\\\\server\\share\\agent'))).toBe(`${LINK}\\auth.json`);
    });
  });
});

// posix path functions, with darwin's rule under a stubbed platform
describe.runIf(process.platform !== 'win32')('canonicalPath of a firmlinked folder on darwin', () => {
  const AGENT = '/Users/me/.damocles/pi/agent';
  const DATA = `/System/Volumes/Data${AGENT}`;
  /** Every path below `/Users` or `/System/Volumes/Data` exists as itself, as macOS's realpath keeps the Data spelling; `inode` gives its inode by path. */
  const firmlinked = (inode: (p: string) => bigint): PathQueries => rememberedReads({
    source: {
      realpath: (p) => (p.startsWith('/Users/') || p.startsWith('/System/Volumes/Data/') ? p : null),
      lstat: () => null,
      lstatBigint: (p) => (p.startsWith('/Users/') || p.startsWith('/System/Volumes/Data/') ? ({ dev: 16777230n, ino: inode(p) } as BigIntStats) : null),
      readlink: () => null,
      readText: () => null,
      exists: () => true,
      hardLinkNames: () => ({ names: [] }),
      hostIdentity: () => 'other',
      dosDevice: () => null,
      shareFolder: () => ({ missing: true }),
    },
  }).queries;
  const onDarwin = <T>(run: () => T): T => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    try {
      return run();
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  };
  const sameFile = (p: string): bigint => BigInt(p.replace('/System/Volumes/Data', '').length);

  it('is the spelling without the Data volume\'s prefix where both are one file', () => {
    expect(onDarwin(() => canonicalPath(`${DATA}/auth.json`, firmlinked(sameFile)))).toBe(`${AGENT}/auth.json`);
    expect(onDarwin(() => canonicalPath(`/System/Volumes/Data/usr/local/etc/npmrc`, firmlinked(sameFile)))).toBe('/System/Volumes/Data/usr/local/etc/npmrc');
  });

  it('keeps the prefix where the path without it is another file or none, and off darwin', () => {
    expect(onDarwin(() => canonicalPath(`${DATA}/auth.json`, firmlinked((p) => (p.startsWith('/System/') ? 1n : 2n))))).toBe(`${DATA}/auth.json`);
    expect(canonicalPath(`${DATA}/auth.json`, firmlinked(sameFile))).toBe(`${DATA}/auth.json`);
  });
});

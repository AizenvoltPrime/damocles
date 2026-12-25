import { describe, it, expect, onTestFinished, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DAMOCLES_ARTIFACTS_DIR, DAMOCLES_DESIGNS_DIR, DAMOCLES_HOME_DIR, WORKTREES_ROOT_DIR } from '../../../paths';
import { mappedDrivePath } from '../../../mapped-drives';
import { initPiLoader } from '../../pi-loader';
import { installFakePlatform } from '../../../../__mocks__/fake-platform';
import { DESKTOP_APP_NAME, DESKTOP_DEV_APP_NAME, electronUserData } from '../../../../shared/desktop-user-data';
import {
  buildSnapshotMessage,
  categoryPatternFor,
  excludeLineForPath,
  isHomeWideFolder,
  isSecurityExcluded,
  ownFilesIn,
  parseLfsPatterns,
  projectCheckpointsOff,
  skipsFromCommitMessage,
  summarizeSkipped,
  type OwnFile,
} from '../exclusions';

vi.mock('../../../mapped-drives', (importOriginal) => import('../../../../__mocks__/mapped-drives').then(async (mock) => ({
  ...(await mock.withComputer(importOriginal)),
  mappedDrivePath: vi.fn(() => null),
})));

// The desktop app's default userData folders below the home folder when APPDATA and XDG_CONFIG_HOME are unset.
const DESKTOP_IN_HOME = process.platform === 'win32'
  ? ['AppData/Roaming/damocles', 'AppData/Roaming/damocles-dev']
  : process.platform === 'darwin'
    ? ['Library/Application Support/damocles', 'Library/Application Support/damocles-dev']
    : ['.config/damocles', '.config/damocles-dev'];
// VS Code's stable and Insiders workspaceStorage, which lie beside the desktop builds' userData folders
const VS_CODE_STORES = ['Code/User/workspaceStorage', 'Code - Insiders/User/workspaceStorage'];
const APP_DATA_IN_HOME = path.posix.dirname(DESKTOP_IN_HOME[0]!);
const STORES_IN_HOME = [...DESKTOP_IN_HOME, ...VS_CODE_STORES.map((store) => `${APP_DATA_IN_HOME}/${store}`)];
// macOS places them below the home folder whatever APPDATA and XDG_CONFIG_HOME say.
const FIXED_STORES_IN_HOME = process.platform === 'darwin' ? STORES_IN_HOME : [];
// pi's bin folder, a state entry of the control-file registry below the home folder
const PI_BIN = '.pi/agent/bin';

/** The folders and files of Damocles' own in `tree`, leaving out the siblings entries (npm's `.npmrc`). */
const placed = async (tree: string): Promise<string[]> => (await ownFilesIn(tree)).filter((own: OwnFile) => !own.siblings).map((own) => own.path).sort();

beforeAll(async () => {
  await initPiLoader();
});

describe('exclusions', () => {
  beforeEach(() => {
    // the desktop app's folders out of the home folder, so each test names the roots it is about
    const elsewhere = path.join(os.tmpdir(), 'desktop-config-elsewhere');
    vi.stubEnv('APPDATA', elsewhere);
    vi.stubEnv('XDG_CONFIG_HOME', elsewhere);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    installFakePlatform();
  });

  it('drops a negative LFS pattern, which an exclude file would read as a re-include', () => {
    expect(parseLfsPatterns('*.bin filter=lfs\n!*.mp4 filter=lfs\n"!x.psd" filter=lfs\n')).toEqual(['*.bin']);
  });

  it('places the data root in a work tree spelled in another case or reached through a link, and nothing again below it', async () => {
    const home = os.homedir();
    expect(await placed(home)).toEqual(['.damocles', PI_BIN, ...FIXED_STORES_IN_HOME].sort());
    expect(await ownFilesIn(DAMOCLES_HOME_DIR)).toEqual([{ path: '', siblings: false }]);
    if (process.platform === 'win32') expect(await placed(home.toUpperCase())).toContain('.damocles');
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'data-root-link-')), 'home');
    fs.symlinkSync(home, link, 'junction');
    onTestFinished(() => fs.rmSync(link, { force: true }));
    expect(await placed(link)).toEqual(['.damocles', PI_BIN, ...FIXED_STORES_IN_HOME].sort());
  });

  it('covers a whole work tree inside the data root, other than a chat worktree and a design folder', async () => {
    const whole = [{ path: '', siblings: false }];
    expect(await ownFilesIn(path.join(DAMOCLES_HOME_DIR, 'pi'))).toEqual(whole);
    expect(await ownFilesIn(path.join(DAMOCLES_HOME_DIR, 'worktrees', 'p'))).toEqual(whole);
    expect(await ownFilesIn(path.join(DAMOCLES_ARTIFACTS_DIR, '0190a0b1-0000-7000-8000-000000000501', 'dashboard'))).toEqual(whole);
    expect(await ownFilesIn(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', '.state', 'design'))).toEqual(whole);
    expect(await ownFilesIn(path.join(WORKTREES_ROOT_DIR, 'shop-a1b2c3', 'k3j9x0qa'))).toEqual([]);
    expect(await ownFilesIn(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', 'design'))).toEqual([]);
    expect(await ownFilesIn(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', 'design', 'screens'))).toEqual([]);
  });

  it("places the host's own credential and state folders the same way as the data root", async () => {
    const home = os.homedir();
    const userData = path.join(home, 'AppData', 'Roaming', 'Damocles');
    const crashDumps = path.join(os.tmpdir(), 'crashes-parent', 'elsewhere-crashes');
    installFakePlatform({ privateData: { folder: userData, logs: path.join(userData, 'logs'), crashDumps } });
    expect(await placed(home)).toEqual(['.damocles', 'AppData/Roaming/Damocles', PI_BIN, ...FIXED_STORES_IN_HOME].sort());
    expect(await placed(path.join(home, 'AppData'))).toEqual(['Roaming/Damocles']);
    expect(await ownFilesIn(userData)).toEqual([{ path: '', siblings: false }]);
    expect(await placed(path.dirname(crashDumps))).toEqual(['elsewhere-crashes']);
    if (process.platform === 'win32') expect(await placed(home.toUpperCase())).toContain('AppData/Roaming/Damocles');
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'state-root-link-')), 'home');
    fs.symlinkSync(home, link, 'junction');
    onTestFinished(() => fs.rmSync(link, { force: true }));
    expect(await placed(link)).toEqual(['.damocles', 'AppData/Roaming/Damocles', PI_BIN, ...FIXED_STORES_IN_HOME].sort());
  });

  it('calls a folder home-wide when it is the home folder, holds it, or is a filesystem root, spelled in another case or reached through a link', () => {
    const home = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'home-wide-')), 'users', 'ada');
    fs.mkdirSync(path.join(home, 'project'), { recursive: true });
    expect(isHomeWideFolder(home, home)).toBe(true);
    expect(isHomeWideFolder(path.dirname(home), home)).toBe(true);
    expect(isHomeWideFolder(path.parse(home).root, home)).toBe(true);
    expect(isHomeWideFolder(path.join(home, 'project'), home)).toBe(false);
    expect(isHomeWideFolder(`${home}-other`, home)).toBe(false);
    if (process.platform === 'win32') {
      expect(isHomeWideFolder(home.toUpperCase(), home)).toBe(true);
      expect(isHomeWideFolder('D:\\', home)).toBe(true);
    }
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'home-wide-link-')), 'me');
    fs.symlinkSync(home, link, 'junction');
    onTestFinished(() => fs.rmSync(link, { force: true }));
    expect(isHomeWideFolder(link, home)).toBe(true);
    expect(isHomeWideFolder(path.join(link, 'project'), home)).toBe(false);
  });

  it("places the desktop app's and VS Code's default userData stores, packaged and unpackaged, as Electron computes them on this computer", async () => {
    vi.stubEnv('APPDATA', '');
    vi.stubEnv('XDG_CONFIG_HOME', '');
    const home = os.homedir();
    expect(await placed(home)).toEqual(['.damocles', PI_BIN, ...STORES_IN_HOME].sort());
    const parent = path.join(home, ...APP_DATA_IN_HOME.split('/'));
    expect(await placed(parent)).toEqual([...VS_CODE_STORES, 'damocles', 'damocles-dev'].sort());
    const config = path.join(os.tmpdir(), 'desktop-config');
    vi.stubEnv(process.platform === 'win32' ? 'APPDATA' : 'XDG_CONFIG_HOME', config);
    if (process.platform !== 'darwin') expect(await placed(config)).toEqual([...VS_CODE_STORES, 'damocles', 'damocles-dev'].sort());
  });

  it("turns checkpoints off in a project inside either desktop build's userData, this host's own and the other build's", async () => {
    const config = fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-config-'));
    vi.stubEnv('APPDATA', config);
    vi.stubEnv('XDG_CONFIG_HOME', config);
    const place = { platform: process.platform, env: process.env, home: os.homedir() };
    const packaged = electronUserData(DESKTOP_APP_NAME, place);
    const dev = electronUserData(DESKTOP_DEV_APP_NAME, place);
    installFakePlatform({ privateData: { folder: packaged, logs: path.join(packaged, 'logs') } });
    expect(await projectCheckpointsOff(path.join(dev, 'project'), os.homedir())).toBe('state-folder');
    expect(await projectCheckpointsOff(path.join(dev, 'logs', 'project'), os.homedir())).toBe('state-folder');
    expect(await projectCheckpointsOff(path.join(packaged, 'project'), os.homedir())).toBe('state-folder');
    expect(await projectCheckpointsOff(path.join(path.dirname(dev), 'project'), os.homedir())).toBeUndefined();
  });

  it('turns checkpoints off in a project in a state folder, as spelled or reached through a link, except a chat worktree and a design folder, and names home-folder first', async () => {
    const programs = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'state-folder-')), 'Damocles');
    fs.mkdirSync(path.join(programs, 'project'), { recursive: true });
    installFakePlatform({ programFolders: [programs] });
    const home = os.homedir();
    const off = (folder: string): Promise<string | undefined> => projectCheckpointsOff(folder, home);
    expect(await off(programs)).toBe('state-folder');
    expect(await off(path.join(programs, 'project'))).toBe('state-folder');
    expect(await off(path.join(DAMOCLES_HOME_DIR, 'pi', 'agent'))).toBe('state-folder');
    expect(await off(DAMOCLES_HOME_DIR)).toBe('state-folder');
    if (process.platform === 'win32') expect(await off(path.join(programs, 'project').toUpperCase())).toBe('state-folder');
    const link = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'state-folder-link-')), 'p');
    fs.symlinkSync(path.join(programs, 'project'), link, 'junction');
    onTestFinished(() => fs.rmSync(link, { force: true }));
    expect(await off(link)).toBe('state-folder');

    expect(await off(path.dirname(programs))).toBeUndefined();
    expect(await off(`${programs}-other`)).toBeUndefined();
    expect(await off(home)).toBe('home-folder');
    expect(await off(path.join(WORKTREES_ROOT_DIR, 'shop-a1b2c3', 'k3j9x0qa'))).toBeUndefined();
    expect(await off(path.join(WORKTREES_ROOT_DIR, 'shop-a1b2c3', 'k3j9x0qa', 'packages', 'web'))).toBeUndefined();
    expect(await off(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', 'design'))).toBeUndefined();
    expect(await off(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', 'design', 'screens'))).toBeUndefined();
    // the worktrees root, a project's worktrees folder, the designs folder and a chat's own design state are no chat's folder
    expect(await off(WORKTREES_ROOT_DIR)).toBe('state-folder');
    expect(await off(path.join(WORKTREES_ROOT_DIR, 'shop-a1b2c3'))).toBe('state-folder');
    expect(await off(DAMOCLES_DESIGNS_DIR)).toBe('state-folder');
    expect(await off(path.join(DAMOCLES_DESIGNS_DIR, 'chat-1', '.state', 'design'))).toBe('state-folder');
  });

  it('calls a whole-filesystem mount point home-wide and a folder below it not (Linux mount table)', () => {
    if (process.platform !== 'linux') return;
    const home = os.homedir();
    // procfs is mounted whole at /proc on every Linux; /proc/self is a link into it, not a mount point
    expect(isHomeWideFolder('/proc', home)).toBe(true);
    expect(isHomeWideFolder('/proc/self', home)).toBe(false);
  });

  it.runIf(process.platform === 'darwin')('calls a folder directly under /Volumes home-wide on macOS, where every other volume is mounted', () => {
    const home = os.homedir();
    expect(isHomeWideFolder('/Volumes/Backup', home)).toBe(true);
    expect(isHomeWideFolder('/Volumes/Backup/project', home)).toBe(false);
  });

  describe.runIf(process.platform === 'win32')('a subst or mapped drive letter root', () => {
    const home = os.homedir();
    const mapped = vi.mocked(mappedDrivePath);
    // Windows' answer for each drive root, any case, as mappedDrivePath reads it
    const drives = (targets: Record<string, string>): void => {
      mapped.mockImplementation((root) => targets[root.toUpperCase()] ?? null);
    };
    afterEach(() => {
      mapped.mockReset();
      mapped.mockReturnValue(null);
    });

    it('is judged as the folder the letter points at', () => {
      drives({ 'S:\\': 'C:\\work\\proj' });
      expect(isHomeWideFolder('S:\\', home)).toBe(false);
      expect(isHomeWideFolder('s:\\', home)).toBe(false);
      expect(isHomeWideFolder('S:\\sub', home)).toBe(false);
      drives({ 'S:\\': 'C:\\' });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      drives({ 'S:\\': path.dirname(home) });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      drives({ 'S:\\': '\\\\server\\share' });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      // a letter substituted onto another substituted letter's root is followed to the folder at the end
      drives({ 'T:\\': 'S:\\', 'S:\\': 'C:\\work\\proj' });
      expect(isHomeWideFolder('T:\\', home)).toBe(false);
    });

    it('stays a drive root when it is a local volume, a device path, a loop, or Windows cannot be asked', () => {
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      drives({ 'S:\\': '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume7' });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      drives({ 'S:\\': 'T:\\', 'T:\\': 'S:\\' });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
      mapped.mockImplementation(() => {
        throw new Error('QueryDosDeviceW(S:) failed with Win32 error 5');
      });
      expect(isHomeWideFolder('S:\\', home)).toBe(true);
    });
  });

  it('turns a line break in a path into a ? wildcard instead of throwing', () => {
    expect(excludeLineForPath('a\nb.bin')).toBe('/a?b.bin');
    expect(excludeLineForPath('x[1]*.bin')).toBe('/x\\[1\\]\\*.bin');
  });

  it('round-trips a skipped path holding a line break through the commit trailers', () => {
    const message = buildSnapshotMessage('subject', ['dir/odd\nname.bin', 'plain.bin'], ['*.psd']);
    expect(skipsFromCommitMessage(message)).toEqual({ paths: ['dir/odd\nname.bin', 'plain.bin'], patterns: ['*.psd'] });
  });

  it('throws on a path trailer that is not a JSON string', () => {
    expect(() => skipsFromCommitMessage('s\n\ndamocles-skip-path: raw/path.bin\n')).toThrow();
  });

  it('matches category patterns by extension and by directory component, with the folder repo case rule', () => {
    expect(categoryPatternFor('dist/clip.mp4', false)).toBe('*.mp4');
    expect(categoryPatternFor('dist/CLIP.MP4', false)).toBeNull();
    expect(categoryPatternFor('dist/CLIP.MP4', true)).toBe('*.mp4');
    expect(categoryPatternFor('a/.venv/lib/x.py', false)).toBe('.venv/');
    expect(categoryPatternFor('a/target', false)).toBeNull();
    expect(categoryPatternFor('src/app.ts', false)).toBeNull();
  });

  it('matches the security excludes: .git anywhere and the anchored .damocles settings files', () => {
    expect(isSecurityExcluded('.damocles/settings.json', false)).toBe(true);
    expect(isSecurityExcluded('.damocles/settings.local.json', false)).toBe(true);
    expect(isSecurityExcluded('sub/.damocles/settings.json', false)).toBe(false);
    expect(isSecurityExcluded('.DAMOCLES/Settings.json', true)).toBe(true);
    expect(isSecurityExcluded('vendor/.git/config', false)).toBe(true);
    expect(isSecurityExcluded('.damocles/skills/x/SKILL.md', false)).toBe(false);
  });

  it('summarises every skip once: totals, per reason, per pattern, and the full list with directories', () => {
    const { summary, files } = summarizeSkipped([
      { path: 'big.bin', bytes: 30, reason: 'size', pattern: null },
      { path: 'big.bin', bytes: 30, reason: 'category', pattern: '*.bin' },
      { path: 'a.mp4', bytes: 10, reason: 'category', pattern: '*.mp4' },
      { path: '.venv/', bytes: null, reason: 'category', pattern: '.venv/' },
      { path: 'dist/m.bin', bytes: 5, reason: 'lfs', pattern: null },
    ]);
    expect(summary).toEqual({
      totalCount: 4,
      totalBytes: 45,
      byReason: { size: { count: 1, bytes: 30 }, category: { count: 2, bytes: 10 }, lfs: { count: 1, bytes: 5 } },
      patterns: [
        { pattern: '*.mp4', reason: 'category', count: 1, bytes: 10 },
        { pattern: '.venv/', reason: 'category', count: 1, bytes: 0 },
      ],
    });
    expect(files).toEqual([
      { path: 'big.bin', bytes: 30, reason: 'size' },
      { path: 'a.mp4', bytes: 10, reason: 'category' },
      { path: '.venv/', bytes: null, reason: 'category' },
      { path: 'dist/m.bin', bytes: 5, reason: 'lfs' },
    ]);
  });
});

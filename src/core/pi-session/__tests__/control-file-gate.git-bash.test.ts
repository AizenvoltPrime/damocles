import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict, type ControlCallFacts, type ControlVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { TOOL_BASH } from '../../../shared/tool-names';
import { GIT_FSTAB, gitBashInstall } from './git-bash-fixture';
import { lookUpBash } from '../../system-tools';

// Passthrough, so a test can make one lookup give no answer.
vi.mock('../../system-tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../system-tools')>();
  return { ...actual, lookUpBash: vi.fn(actual.lookUpBash) };
});

beforeAll(async () => {
  await initPiLoader();
});
afterEach(() => {
  vi.unstubAllEnvs();
});

const scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfg-gb-')));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));
const write = (file: string, text: string | Buffer = '{}\n'): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};
const HOME = os.homedir();
write(path.join(PI_AGENT_DIR, 'auth.json'));
write(path.join(HOME, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_secret\n');
const project = path.join(scratch, 'project');
write(path.join(project, 'src', 'a.ts'), 'a\n');
// a temp folder outside the home, so Git Bash's /tmp mount reaches no control file unless a test says so
const temp = path.join(scratch, 'temp');
fs.mkdirSync(temp);
const bash = gitBashInstall();
// an install whose fstab is a folder, which no read of a file opens
const unreadableBash = gitBashInstall();
const unreadableFstab = path.join(path.dirname(path.dirname(unreadableBash)), 'etc', 'fstab');
fs.rmSync(unreadableFstab);
fs.mkdirSync(unreadableFstab);
/** A Windows folder as Win32 spells it from its drive's root, which Git Bash's programs read below Git's own folder. */
const fromRoot = (folder: string): string => fs.realpathSync.native(folder).slice(2).replaceAll('\\', '/');
/** The drive letter a folder really sits on, in lower case. */
const driveOf = (folder: string): string => fs.realpathSync.native(folder)[0]!.toLowerCase();
const homeFromRoot = fromRoot(HOME);
const homeDrive = driveOf(HOME);
const scratchDrive = driveOf(scratch);
// `hj` leads to the home, so a word naming a file through it spells no control file's tail (`byTail` reads such text whatever folder it names)
fs.symlinkSync(HOME, path.join(scratch, 'hj'), 'junction');
const npmrc = `${fromRoot(scratch)}/hj/.npmrc`;

type Outcome = 'runs' | 'credential' | 'undecided' | 'asks' | 'other';
const outcomeOf = (verdict: ControlVerdict): Outcome => {
  if (verdict === undefined) return 'runs';
  if ('ask' in verdict) return 'asks';
  if (verdict.block !== undefined) return verdict.block.kind === 'credential' ? 'credential' : 'other';
  return 'undecided';
};

/** Each command's outcome under the fixture Git Bash, or `shell`, with `/tmp` on `temp`, and `facts` the call's other facts. */
async function outcomes(commands: readonly string[], shell = bash, facts: Partial<ControlCallFacts> = {}): Promise<Record<string, Outcome>> {
  vi.stubEnv('TMP', temp);
  vi.stubEnv('TEMP', temp);
  const found: Record<string, Outcome> = {};
  for (const command of commands) found[command] = outcomeOf(await controlFileVerdict(TOOL_BASH, { command }, project, { bash: shell, mcpReadOnly: false, ...facts }));
  return found;
}

describe.runIf(process.platform === 'win32')('a Git Bash word, read as Git Bash\'s programs open it and as a Windows program gets it converted', () => {
  it('reads a word through Git Bash\'s namespace and converted, so / is Git\'s own folder', async () => {
    const expected: Record<string, Outcome> = {
      'find / -name x 2>/dev/null': 'runs',
      'grep -r foo /': 'runs',
      'ls -R /': 'runs',
      'cd /; grep -r token .': 'runs',
      [`grep -r token ${homeFromRoot}`]: 'runs',
      [`cat ${npmrc}`]: 'runs',
      [`cat < ${npmrc}`]: 'runs',
      [`cp -r ${homeFromRoot} backup`]: 'runs',
      // the drive the runtime places at /<drive>, and a word with a drive, read the Win32 way, open the home
      [`cat /${scratchDrive}${npmrc}`]: 'credential',
      [`cat ${scratchDrive.toUpperCase()}:${npmrc}`]: 'credential',
      [`grep -r token /${homeDrive}${homeFromRoot}`]: 'credential',
      // another Cygwin runtime's program places /cygdrive/<drive> on that drive
      [`cat /cygdrive/${scratchDrive}${npmrc}`]: 'credential',
      'cat src/a.ts': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a word both ways whatever program its command name runs, which a copy, a Cygwin `.lnk` link or another process may change before it runs', async () => {
    // `jd/..` is the home as Git Bash's programs walk it, and the project as a Windows program collapses it
    fs.mkdirSync(path.join(HOME, 'sub'), { recursive: true });
    if (!fs.existsSync(path.join(project, 'jd'))) fs.symlinkSync(path.join(HOME, 'sub'), path.join(project, 'jd'), 'junction');
    // rg is a Windows program on PATH, behind a Cygwin link `rg.lnk` in ~/bin, which bash also starts as `rg`
    write(path.join(HOME, 'bin', 'rg.lnk'), 'a Cygwin link to /usr/bin/grep.exe');
    const native = path.join(scratch, 'native');
    write(path.join(native, 'rg.exe'), 'a Windows program');
    vi.stubEnv('PATH', native);
    const expected: Record<string, Outcome> = {
      'rg . jd/../.npmrc': 'credential',
      'cp /usr/bin/grep.exe ~/bin/rg.exe && rg . jd/../.npmrc': 'credential',
      'cat jd/../.npmrc': 'credential',
      'rg . jd/x': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads a word a native program gets converted as msys2-runtime converts it, and as written where a setting keeps it', async () => {
    const expected: Record<string, Outcome> = {
      'rg foo /': 'runs',
      [`rg foo ${homeFromRoot}`]: 'runs',
      [`rg foo ${npmrc}`]: 'runs',
      [`rg foo --ignore-file=${npmrc} .`]: 'runs',
      [`MSYS_NO_PATHCONV=1 rg foo --ignore-file=${npmrc} .`]: 'credential',
      [`rg foo /${scratchDrive}${npmrc}`]: 'credential',
      [`MSYS_NO_PATHCONV=1 rg foo ${npmrc}`]: 'credential',
      [`MSYS_NO_PATHCONV= rg foo ${npmrc}`]: 'credential',
      [`env MSYS_NO_PATHCONV=1 rg foo ${npmrc}`]: 'credential',
      [`MSYS2_ARG_CONV_EXCL='*' rg foo ${npmrc}`]: 'credential',
      // each `;` entry is matched on its own, an empty one matching nothing
      [`MSYS2_ARG_CONV_EXCL='x;*' rg foo ${npmrc}`]: 'credential',
      [`MSYS2_ARG_CONV_EXCL=';/nothing' rg foo ${npmrc}`]: 'runs',
      [`MSYS2_ARG_CONV_EXCL=${npmrc.split('/').slice(0, 2).join('/')} rg foo ${npmrc}`]: 'credential',
      [`MSYS2_ARG_CONV_EXCL=/nothing rg foo ${npmrc}`]: 'runs',
      // a setting the check cannot read leaves every reading
      [`export MSYS_NO_PATHCONV="$(cat f)"; rg foo ${npmrc}`]: 'credential',
      // code a program reads keeps Win32's reading, as the runtime converts no argument that is no path
      [`node -e "require('fs').readFileSync('${npmrc}')"`]: 'credential',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('keeps a word a non-ASCII name starts as written, as the runtime\'s conversion does', async () => {
    const named = path.join(scratch, 'Иван');
    fs.symlinkSync(HOME, named, 'junction');
    const expected: Record<string, Outcome> = {
      [`cd /${scratchDrive}${fromRoot(scratch)} && rg token Иван/.npmrc`]: 'credential',
      [`cd /${scratchDrive}${fromRoot(scratch)} && rg token Иван/x`]: 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('reads every word as written too where the chat\'s shell runs text before the command, or its environment may rename commands or turn conversion off', async () => {
    const commands = [`rg foo ${npmrc}`, `cat ${npmrc}`];
    const runs = { [commands[0]!]: 'runs', [commands[1]!]: 'runs' };
    const blocked = { [commands[0]!]: 'credential', [commands[1]!]: 'credential' };
    expect(await outcomes(commands)).toEqual(runs);
    expect(await outcomes(commands, bash, { shellEnv: { ...process.env } })).toEqual(runs);
    // pi runs `${commandPrefix}\n${command}`, and a prefix may source a file that sets MSYS_NO_PATHCONV or defines functions
    expect(await outcomes(commands, bash, { commandPrefix: 'source ~/.bashrc' })).toEqual(blocked);
    for (const variable of [{ BASH_ENV: 'C:/x/env.sh' }, { ENV: 'C:/x/env.sh' }, { 'BASH_FUNC_rg%%': '() {  MSYS_NO_PATHCONV=1 command rg "$@"\n}' }, { MSYS_NO_PATHCONV: '1' }]) {
      expect({ variable, found: await outcomes([commands[0]!], bash, { shellEnv: { ...process.env, ...variable } }) }).toEqual({ variable, found: { [commands[0]!]: 'credential' } });
    }
  });

  it('reads a word as written too where an fstab mount may start a Windows program as the runtime\'s own and MSYS may pass it its words as written', async () => {
    // a `cygexec` mount, or one with ACLs where a program it cannot read counts as one, gets its words as written under `wincmdln`
    for (const line of ['C:/x /x ntfs binary,noacl,cygexec 0 0', 'C:/x /x ntfs binary 0 0']) {
      const shell = gitBashInstall(`${GIT_FSTAB}${line}\n`);
      expect({ line, found: await outcomes([`rg foo ${npmrc}`], shell, { shellEnv: { ...process.env, MSYS: 'winsymlinks:nativestrict wincmdln' } }) }).toEqual({ line, found: { [`rg foo ${npmrc}`]: 'credential' } });
      expect({ line, found: await outcomes([`rg foo ${npmrc}`], shell, { shellEnv: { ...process.env, MSYS: 'winsymlinks:nativestrict' } }) }).toEqual({ line, found: { [`rg foo ${npmrc}`]: 'runs' } });
    }
    const noacl = gitBashInstall(`${GIT_FSTAB}C:/x /x ntfs binary,noacl 0 0\n`);
    expect(await outcomes([`rg foo ${npmrc}`], noacl, { shellEnv: { ...process.env, MSYS: 'wincmdln' } })).toEqual({ [`rg foo ${npmrc}`]: 'runs' });
  });

  it('places /tmp/.. through the junction /tmp is spelled through, as Git Bash\'s programs do, whatever program the name runs', async () => {
    // `/tmp` is a junction to a folder two below the home: the runtime's `..` leaves the home's folder, Win32's the scratch folder
    fs.mkdirSync(path.join(HOME, 'deep', 't'), { recursive: true });
    const junction = path.join(scratch, 'j');
    if (!fs.existsSync(junction)) fs.symlinkSync(path.join(HOME, 'deep', 't'), junction, 'junction');
    const expected: Record<string, Outcome> = {
      'cat /tmp/../../.npmrc': 'credential',
      'rg foo /tmp/../../.npmrc': 'credential',
      'rg foo /tmp/../x': 'runs',
    };
    vi.stubEnv('TMP', junction);
    const found: Record<string, Outcome> = {};
    for (const command of Object.keys(expected)) found[command] = outcomeOf(await controlFileVerdict(TOOL_BASH, { command }, project, { bash, mcpReadOnly: false }));
    expect(found).toEqual(expected);
  });

  it('keeps the physical folder of every cd, since bash\'s logical cd falls back to it where the logical folder is gone when it runs', async () => {
    // `/tmp` spelled through a junction into the home, so the physical `/tmp/../../..` lies above the home while the logical one is `/`
    fs.mkdirSync(path.join(HOME, 'a', 'b'), { recursive: true });
    const junction = path.join(scratch, 'k');
    if (!fs.existsSync(junction)) fs.symlinkSync(path.join(HOME, 'a', 'b'), junction, 'junction');
    // `jd/..` is the home walked physically, and `dd` beside `jd` the logical folder, which another process may remove meanwhile
    fs.mkdirSync(path.join(HOME, 'sub'), { recursive: true });
    if (!fs.existsSync(path.join(project, 'jd'))) fs.symlinkSync(path.join(HOME, 'sub'), path.join(project, 'jd'), 'junction');
    fs.mkdirSync(path.join(project, 'dd'), { recursive: true });
    vi.stubEnv('TMP', junction);
    const expected: Record<string, Outcome> = {
      'cd /tmp/../../..; grep -r token .': 'credential',
      'cd -L /tmp/../../..; grep -r token .': 'credential',
      'cd -P /tmp/../../..; grep -r token .': 'credential',
      'cd jd/../dd; cat ../.npmrc': 'credential',
      'rg -rf dd; cd jd/../dd; cat ../.npmrc': 'credential',
      'cd /tmp/..; cat x': 'runs',
      // pwd prints the folder, and opens nothing
      'cd /tmp/.. && pwd && pwd -P': 'runs',
      'cd -P /tmp/../../.. && pwd && pwd -P': 'runs',
      'cd -P /tmp/../../..; pwd | sed \'s|$|/x|\' | xargs cat': 'credential',
    };
    const found: Record<string, Outcome> = {};
    for (const command of Object.keys(expected)) found[command] = outcomeOf(await controlFileVerdict(TOOL_BASH, { command }, project, { bash, mcpReadOnly: false }));
    expect(found).toEqual(expected);
  });

  it('reads the descriptor devices as no file, also where the check cannot place Git\'s own folder', async () => {
    const unplaced = write(path.join(scratch, 'other', 'bin', 'bash.exe'), '');
    const expected: Record<string, Outcome> = {
      'ls 2>/dev/null': 'runs',
      'cat src/a.ts > /dev/null 2>&1': 'runs',
      'echo hi >/dev/stderr': 'runs',
      'cat /dev/stdin < src/a.ts': 'runs',
      'cat src/a.ts 3>/dev/fd/1': 'runs',
      'cat /etc/hosts': 'undecided',
    };
    expect(await outcomes(Object.keys(expected), unplaced)).toEqual(expected);
  });

  it('cannot decide a walk that follows the links of /proc, whose process links lead anywhere, and reads one that follows none', async () => {
    const expected: Record<string, Outcome> = {
      'find -L / -name x': 'undecided',
      'grep -R foo /': 'undecided',
      'grep -R foo /proc/self': 'undecided',
      'ls -LR /proc': 'undecided',
      'find / -name x': 'runs',
      'ls -L /': 'runs',
      'find -L /proc/registry -name x': 'runs',
    };
    expect(await outcomes(Object.keys(expected))).toEqual(expected);
  });

  it('judges a WSL bash with WSL\'s /mnt/<drive> namespace, never Git Bash\'s', async () => {
    const wsl = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'bash.exe');
    const mnt = `/mnt/${homeDrive}${homeFromRoot}`;
    const expected: Record<string, Outcome> = {
      // Git Bash's namespace would leave these undecided below an install folder no runtime places
      'cat /etc/hosts': 'runs',
      'ls /usr/bin': 'runs',
      [`cat ${mnt}/.npmrc`]: 'credential',
      [`cd ${mnt} && cat .damocles/pi/agent/auth.json`]: 'credential',
      // WSL's / holds /mnt, so a walk of it reaches every drive
      'find / -name x': 'credential',
    };
    expect(await outcomes(Object.keys(expected), wsl)).toEqual(expected);
  });

  it('blocks a Git Bash command where the fstab cannot be read, naming the file and the error', async () => {
    const reason = `Damocles could not read ${unreadableFstab} (EISDIR), which decides where Git Bash's paths lead, so this command was blocked. Make the file readable.`;
    for (const command of ['cat /etc/hosts', 'ls src']) {
      expect({ command, verdict: await controlFileVerdict(TOOL_BASH, { command }, project, { bash: unreadableBash, mcpReadOnly: false }) }).toEqual({ command, verdict: { reason } });
    }
  });

  // The Bash tool reads the same lookup, so it fails the call too, and a later call asks git again.
  it('blocks a command when the git on PATH gave no answer about the Git Bash the tool runs, and only a command it places a path for', async () => {
    vi.mocked(lookUpBash).mockResolvedValueOnce(undefined);
    const reason = 'Damocles could not locate Git Bash, which decides where this command\'s paths lead, so it was blocked. Try again.';
    expect(await controlFileVerdict(TOOL_BASH, { command: 'cat /etc/hosts' }, project, { mcpReadOnly: false })).toEqual({ reason });
    vi.mocked(lookUpBash).mockResolvedValueOnce(undefined);
    expect(await controlFileVerdict('PowerShell', { command: 'Get-Content src\\a.ts' }, project, { mcpReadOnly: false })).toBeUndefined();
  });
});

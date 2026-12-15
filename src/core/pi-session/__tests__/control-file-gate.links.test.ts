import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { controlFileVerdict, type ControlVerdict } from '../control-file-gate';
import { initPiLoader } from '../pi-loader';
import { PI_AGENT_DIR } from '../agent-dir';
import { installFakePlatform } from '../../../__mocks__/fake-platform';
import { platform } from '../../platform-host';
import { subscribeTree } from '../../fsevents-hub';
import { LinkReads, linkIndexFor, nodeTreeWatchers } from '../../link-index';
import { TOOL_BASH, TOOL_POWERSHELL } from '../../../shared/tool-names';
import { DAMOCLES_HOME_DIR, sshKeyFolderIn } from '../../paths';
import { gitBashInstall } from './git-bash-fixture';

beforeAll(async () => {
  await initPiLoader();
});

const made: string[] = [];
afterAll(() => {
  for (const folder of made) fs.rmSync(folder, { recursive: true, force: true });
});

const tmp = (prefix: string): string => {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(folder);
  return folder;
};

const write = (file: string, text = '{"a": 1}\n'): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

const link = (target: string, at: string): void => {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
};

const fsutil = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'fsutil.exe');
const caseFolders: string[] = [];
// the flag is cleared before the folder goes, and only once no two names in it differ only in case
afterAll(() => {
  for (const folder of caseFolders) {
    for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
    execFileSync(fsutil, ['file', 'setCaseSensitiveInfo', folder, 'disable'], { stdio: 'ignore' });
    fs.rmdirSync(folder);
  }
});

/** A scratch folder whose names Windows compares with case, as WSL makes one (`fsutil file setCaseSensitiveInfo`). */
function caseSensitiveFolder(): string {
  const folder = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'dam-cfl-case-')));
  try {
    execFileSync(fsutil, ['file', 'setCaseSensitiveInfo', folder, 'enable'], { stdio: 'ignore' });
  } catch (err) {
    fs.rmdirSync(folder);
    throw err;
  }
  caseFolders.push(folder);
  return folder;
}

const caseSensitiveAvailable = ((): boolean => {
  if (process.platform !== 'win32') return false;
  try {
    caseSensitiveFolder();
    return true;
  } catch {
    return false;
  }
})();

// the test home's agent folder, with a made-up sign-in in it
write(path.join(PI_AGENT_DIR, 'auth.json'), '{"fake": {"type": "oauth", "refresh": "not-a-token"}}\n');

/** A project whose `linkdir` is a junction to the agent folder, and whose `sub/cfg` leads to another folder's `.claude`. */
function project(): string {
  const root = tmp('dam-cfl-proj-');
  write(path.join(root, 'a.txt'), 'plain\n');
  link(PI_AGENT_DIR, path.join(root, 'linkdir'));
  const other = tmp('dam-cfl-other-');
  write(path.join(other, '.claude', 'settings.json'));
  link(path.join(other, '.claude'), path.join(root, 'sub', 'cfg'));
  return root;
}

const bash = gitBashInstall();
const shell = (command: string, cwd: string, tool = TOOL_BASH): Promise<ControlVerdict> => controlFileVerdict(tool, { command }, cwd, { bash, mcpReadOnly: false });
const blockKind = (verdict: ControlVerdict): string | undefined => (verdict !== undefined && 'reason' in verdict ? verdict.block?.kind ?? 'undecided' : undefined);

describe('a walker that follows links below the folder it walks', () => {
  it('gets the verdict of the credential a link below its root leads to', async () => {
    const root = project();
    for (const command of ['grep -R -l oauth .', 'rg -L -l oauth', 'rg --follow oauth .', 'find -L . -name auth.json', 'fd -L auth', 'ls -LR | xargs cat', 'tar -chf /dev/null .', 'du -L . | sort']) {
      expect({ command, kind: blockKind(await shell(command, root)) }).toEqual({ command, kind: 'credential' });
    }
  });

  it('reads a long option as getopt_long does, by any unambiguous prefix, and an option the walker does not know as following', async () => {
    const root = project();
    for (const command of ['grep --dereference-rec oauth .', 'grep --derefer oauth .', 'tar --deref -cf - .', 'du --derefer . | sort', 'cp --deref -r . ../out', 'ls --dereference --recur | xargs cat', 'grep -r --no-such-option oauth .']) {
      expect({ command, kind: blockKind(await shell(command, root)) }).toEqual({ command, kind: 'credential' });
    }
    for (const command of ["grep --recursive --include='*.ts' --color=auto oauth .", 'tar --create --file=/dev/null .', 'du --summarize .']) {
      expect({ command, verdict: await shell(command, root) }).toEqual({ command, verdict: undefined });
    }
  });

  it('keeps the verdict of a walker that does not follow them', async () => {
    const root = project();
    for (const command of ['grep -r -l oauth .', 'rg -l oauth', 'find . -name auth.json', 'ls -R', 'tar -cf /dev/null .', 'cat sub']) {
      expect({ command, verdict: await shell(command, root) }).toEqual({ command, verdict: undefined });
    }
  });

  it.runIf(process.platform === 'win32')('blocks git add -A over a junction, which Git for Windows enters (win32)', async () => {
    const root = project();
    write(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.mkdirSync(path.join(root, '.git', 'objects'));
    fs.mkdirSync(path.join(root, '.git', 'refs'));
    expect(blockKind(await shell('git add -A', root))).toBe('credential');
    expect(blockKind(await shell('Get-ChildItem -Recurse | Get-Content', root, TOOL_POWERSHELL))).toBe('credential');
    expect(await shell('Get-ChildItem -Recurse', root, TOOL_POWERSHELL)).toBeUndefined();
  });

  it.runIf(process.platform === 'win32')('follows the links below a folder a command cmd runs walks, as the same command run directly (win32)', async () => {
    const root = project();
    for (const command of ['cmd //c "rg -L -l oauth ."', 'cmd //c "robocopy . C:/out /E"', 'cmd //c "xcopy /s . C:\\\\out\\\\"', 'cmd //c "for /r . %f in (a*h.json) do @type %f"']) {
      expect({ command, kind: blockKind(await shell(command, root)) }).toEqual({ command, kind: 'credential' });
    }
    for (const command of ['cmd /c "rg -L -l oauth ."', 'cmd /c "xcopy /s . C:\\out\\"']) {
      expect({ command, kind: blockKind(await shell(command, root, TOOL_POWERSHELL)) }).toEqual({ command, kind: 'credential' });
    }
    // dir /s lists the names below a junction, as ls -LR does
    expect(await shell('cmd //c "dir /s"', root)).toEqual(await shell('ls -LR', root));
    for (const command of ['cmd //c "rg -l oauth ."', 'cmd //c "robocopy . C:/out /E /XJ"', 'cmd //c "dir /b"']) {
      expect({ command, verdict: await shell(command, root) }).toEqual({ command, verdict: undefined });
    }
  });

  it('follows a chain of links through folders outside the project, ending at a cycle, and judges a dangling link by what it names', async () => {
    const root = tmp('dam-cfl-chain-');
    const middle = tmp('dam-cfl-mid-');
    const end = tmp('dam-cfl-end-');
    link(middle, path.join(root, 'to-middle'));
    link(end, path.join(middle, 'to-end'));
    link(middle, path.join(end, 'back'));
    link(root, path.join(end, 'home'));
    expect(await shell('rg -L oauth', root)).toBeUndefined();
    link(PI_AGENT_DIR, path.join(end, 'agent'));
    expect(blockKind(await shell('rg -L oauth', root))).toBe('credential');
    const dangling = tmp('dam-cfl-dangling-');
    link(path.join(sshKeyFolderIn(DAMOCLES_HOME_DIR), 'not-there'), path.join(dangling, 'keys'));
    expect(blockKind(await shell('grep -R oauth .', dangling))).toBe('credential');
  });

  it.runIf(process.platform !== 'win32')('follows a link whose text climbs from where another link leads, as the system does (linux, darwin)', async () => {
    const root = tmp('dam-cfl-climb-');
    const beside = path.join(path.dirname(PI_AGENT_DIR), 'beside');
    fs.mkdirSync(beside, { recursive: true });
    made.push(beside);
    fs.symlinkSync(beside, path.join(root, 'l'));
    // as text `<root>/agent`, inside the folder walked; the system climbs from `beside` into the agent folder
    fs.symlinkSync('l/../agent', path.join(root, 'evil'));
    expect(blockKind(await shell('grep -R oauth .', root))).toBe('credential');
  });

  it('judges a listing that does not recurse by the links directly in the folder it lists', async () => {
    const keys = sshKeyFolderIn(DAMOCLES_HOME_DIR);
    fs.mkdirSync(keys, { recursive: true });
    const top = tmp('dam-cfl-top-');
    link(keys, path.join(top, 'l'));
    expect(blockKind(await shell('ls -L', top))).toBe('credential');
    const deep = tmp('dam-cfl-deep-');
    link(keys, path.join(deep, 'a', 'b', 'l'));
    expect(await shell('ls -L', deep)).toBeUndefined();
    expect(await shell('ls -L a', deep)).toBeUndefined();
    expect(blockKind(await shell('ls -LR', deep))).toBe('credential');
  });

  it('follows the links of what a copy reads, and of the folder it writes into only where it writes', async () => {
    const root = project();
    for (const [command, tool] of [['cp a.txt sub/', TOOL_BASH], ['mv a.txt sub', TOOL_BASH], ['Copy-Item a.txt sub', TOOL_POWERSHELL], ['Copy-Item a.txt -Destination sub', TOOL_POWERSHELL]] as const) {
      expect({ command, verdict: await shell(command, root, tool) }).toEqual({ command, verdict: undefined });
    }
    const verdict = await shell('Copy-Item sub x -Recurse', root, TOOL_POWERSHELL);
    expect(verdict !== undefined && 'ask' in verdict ? verdict.ask.kind : verdict).toBe('permissionRules');
  });

  it('follows the links in the folder a recursive copy writes into, which robocopy, xcopy and Copy-Item write through (measured)', async () => {
    const root = tmp('dam-cfl-dest-');
    write(path.join(root, 'src', 'sub', 'f.txt'), 'plain\n');
    write(path.join(root, 'dst', 'keep.txt'), 'plain\n');
    link(PI_AGENT_DIR, path.join(root, 'dst', 'sub'));
    for (const [command, tool] of [['cp -r src/. dst/', TOOL_BASH], ['cp -a src dst', TOOL_BASH], ['robocopy src dst /E', TOOL_BASH], ['robocopy src dst /MIR', TOOL_BASH], ['xcopy src dst /E /Y', TOOL_BASH], ['Copy-Item -Recurse src\\* dst', TOOL_POWERSHELL], ['robocopy src dst /PURGE', TOOL_POWERSHELL]] as const) {
      expect({ command, kind: blockKind(await shell(command, root, tool)) }).toEqual({ command, kind: 'credential' });
    }
    // a move replaces a link by its name, and a plain copy writes only the names it copies
    for (const [command, tool] of [['mv src/sub/f.txt dst/', TOOL_BASH], ['cp src/sub/f.txt dst/', TOOL_BASH], ['Move-Item src\\sub dst', TOOL_POWERSHELL], ['Copy-Item src\\sub\\f.txt dst', TOOL_POWERSHELL]] as const) {
      expect({ command, verdict: await shell(command, root, tool) }).toEqual({ command, verdict: undefined });
    }
  });

  it('judges what a plain copy writes by its name in the destination, so a link of that name counts', async () => {
    const root = tmp('dam-cfl-named-');
    write(path.join(root, 'auth.json'), '{}\n');
    write(path.join(root, 'src', 'auth.json'), '{}\n');
    // a link of the copied name to a folder takes the file into that folder
    link(PI_AGENT_DIR, path.join(root, 'dst', 'auth.json'));
    for (const [command, tool] of [['cp auth.json dst/', TOOL_BASH], ['cp src/auth.json dst', TOOL_BASH], ['Copy-Item auth.json dst', TOOL_POWERSHELL], ['Copy-Item -Path src\\auth.json -Destination dst', TOOL_POWERSHELL], ['cmd //c "copy auth.json dst"', TOOL_BASH]] as const) {
      expect({ command, kind: blockKind(await shell(command, root, tool)) }).toEqual({ command, kind: 'credential' });
    }
    // names the check cannot spell out reach any link directly in the folder
    expect(blockKind(await shell('Copy-Item src\\* dst', root, TOOL_POWERSHELL))).toBe('credential');
    expect(await shell('cp a.txt dst/', root)).toBeUndefined();
    expect(await shell('mv auth.json dst/', root)).toBeUndefined();
    const keys = sshKeyFolderIn(DAMOCLES_HOME_DIR);
    write(path.join(keys, 'id_fake'), 'not a key\n');
    try {
      fs.symlinkSync(path.join(keys, 'id_fake'), path.join(root, 'dst', 'a.txt'), 'file');
    } catch {
      // a file link needs a privilege this Windows user may lack
      return;
    }
    write(path.join(root, 'a.txt'), 'plain\n');
    expect(blockKind(await shell('cp a.txt dst/', root))).toBe('credential');
    expect(await shell('mv a.txt dst/', root)).toBeUndefined();
  });

  it('judges a copy into a folder it cannot spell out by the links in every folder the word may name', async () => {
    const root = tmp('dam-cfl-computed-');
    write(path.join(root, 'a.json'), '{}\n');
    write(path.join(root, 'src', 'f.txt'), 'plain\n');
    write(path.join(root, 'out', 'keep.txt'), 'plain\n');
    // GNU cp in WSL wrote the file a link `dst/sub/a.json` names
    link(PI_AGENT_DIR, path.join(root, 'dst', 'sub', 'a.json'));
    const windows = process.platform === 'win32';
    // a destination only a part the check cannot read spells blocks with no card
    const blocked: Array<readonly [string, string, string?]> = [
      ['cp a.json dst/sub', TOOL_BASH],
      ['N=sub; cp a.json "dst/$N"', TOOL_BASH],
      ['N=dst/sub; cp a.json "$N"', TOOL_BASH],
      ['cp a.json dst/s*', TOOL_BASH],
      ['cp a.json "dst/$(printf sub)"', TOOL_BASH, 'undecided'],
      ['cp -t "dst/$(printf sub)" a.json', TOOL_BASH, 'undecided'],
      ['cp -r src "dst/$(printf sub)"', TOOL_BASH, 'undecided'],
      ['cp -r src dst/s*', TOOL_BASH],
      ['robocopy src "dst/$(printf sub)" /E', TOOL_BASH, 'undecided'],
      ['xcopy src "dst/$(printf sub)" /E /Y', TOOL_BASH, 'undecided'],
      ['$n = "sub"; Copy-Item a.json "dst\\$n"', TOOL_POWERSHELL, 'undecided'],
      ['Copy-Item a.json -Destination "dst\\$(\'sub\')"', TOOL_POWERSHELL, 'undecided'],
      ['Copy-Item a.json -Destination dst\\s*', TOOL_POWERSHELL],
      ...(windows ? [['cmd //c "set D=sub&& call copy a.json dst\\\\%D%"', TOOL_BASH, 'undecided'], ['cmd //c "set D=sub&& call robocopy src dst\\\\%D% /E"', TOOL_BASH]] as const : []),
    ];
    for (const [command, tool, kind = 'credential'] of blocked) {
      expect({ command, kind: blockKind(await shell(command, root, tool)) }).toEqual({ command, kind });
    }
    for (const [command, tool] of [['N=other; cp a.json "dst/$N"', TOOL_BASH], ['N=sub; cp a.json "out/$N"', TOOL_BASH], ['cp a.json out/k*', TOOL_BASH], ['cp -r src "out/$(printf x)"', TOOL_BASH], ['Copy-Item a.json -Destination "out\\$(\'x\')"', TOOL_POWERSHELL]] as const) {
      expect({ command, verdict: await shell(command, root, tool) }).toEqual({ command, verdict: undefined });
    }
  });

  // pwsh's FileSystem provider takes `\` as a separator on Linux too (docs/permissions.md "Control files")
  it('reads a PowerShell path\'s backslash as a separator through the links it passes, on every platform', async () => {
    const root = project();
    for (const command of ['Get-Content linkdir\\auth.json', 'Set-Location linkdir\\; Get-Content auth.json', 'Copy-Item a.txt linkdir\\auth.json']) {
      expect({ command, kind: blockKind(await shell(command, root, TOOL_POWERSHELL)) }).toEqual({ command, kind: 'credential' });
    }
    // a PowerShell variable is a part the check cannot read, so the credential it may name blocks without a card
    const computed = '$d = "linkdir"; Get-Content "$d\\auth.json"';
    expect({ command: computed, kind: blockKind(await shell(computed, root, TOOL_POWERSHELL)) }).toEqual({ command: computed, kind: 'undecided' });
    expect(await shell('Get-Content sub\\a.txt', root, TOOL_POWERSHELL)).toBeUndefined();
  });

  it('judges the links a pattern or a computed folder may name, and those below them a walker that follows links reaches', async () => {
    const root = tmp('dam-cfl-pattern-');
    write(path.join(root, 'src', 'a.txt'), 'plain\n');
    write(path.join(root, 'out', 'b.txt'), 'plain\n');
    link(PI_AGENT_DIR, path.join(root, 'lnk'));
    link(PI_AGENT_DIR, path.join(root, 'dst', 'sub'));
    // a link only a computed part names, leading to a folder whose own link leads to the credential
    const between = tmp('dam-cfl-between-');
    link(PI_AGENT_DIR, path.join(between, 'inner'));
    link(between, path.join(root, 'chain', 'sub'));
    const expected: Record<string, string | undefined> = {
      'grep -R oauth "chain/$X"': 'undecided',
      'grep -R oauth chain/sub': 'credential',
      'grep -R oauth l*': 'credential',
      'grep -R oauth d*': 'credential',
      'grep -R oauth "dst/$X"': 'undecided',
      'X=$(cat f); grep -R oauth "dst/$X"': 'undecided',
      'rg -L oauth "dst/$(cat f)"': 'undecided',
      'grep -r oauth l*': 'credential',
      'cat l*/auth.json': 'credential',
      'X=$(cat f); cat "dst/$X"': 'undecided',
      'grep -R oauth "out/$(cat f)"': undefined,
      'cat s*/a.txt': undefined,
      'X=$(cat f); grep -r oauth "out/$X"': undefined,
    };
    const actual: Record<string, string | undefined> = {};
    for (const command of Object.keys(expected)) actual[command] = blockKind(await shell(command, root));
    expect(actual).toEqual(expected);
  });

  it('reads a chain of links in one fetch, so a long chain is decided', async () => {
    const folders = Array.from({ length: 12 }, () => tmp('dam-cfl-link-'));
    for (const [k, folder] of folders.entries()) if (k > 0) link(folder, path.join(folders[k - 1]!, 'l'));
    const fetching = vi.spyOn(LinkReads.prototype, 'fetch');
    try {
      expect(await shell('grep -R token .', folders[0]!)).toBeUndefined();
      expect(fetching.mock.calls.length).toBeLessThanOrEqual(2);
      link(PI_AGENT_DIR, path.join(folders.at(-1)!, 'agent'));
      expect(blockKind(await shell('grep -R token .', folders[0]!))).toBe('credential');
    } finally {
      fetching.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('reads where a link in an indexed folder leads at the check, as Windows retargets one in place unreported (win32)', async () => {
    // a watch that reports nothing, as none reports a junction retargeted in place
    installFakePlatform({ treeWatchers: { watchTree: () => ({ ready: Promise.resolve(), dispose: () => undefined }) } });
    const root = tmp('dam-cfl-stale-');
    write(path.join(root, 'inner', 'a.txt'), 'plain\n');
    link(path.join(root, 'inner'), path.join(root, 'j'));
    const tracked = linkIndexFor(platform()).track(root);
    try {
      expect(await shell('grep -R token .', root)).toBeUndefined();
      fs.rmSync(path.join(root, 'j'), { force: true });
      link(PI_AGENT_DIR, path.join(root, 'j'));
      expect(blockKind(await shell('grep -R token .', root))).toBe('credential');
    } finally {
      tracked.dispose();
    }
  });

  it('asks for a program it does not know that walks a folder holding a link to another folder\'s authority file', async () => {
    const root = project();
    const verdict = await shell('node tool.js sub', root);
    expect(verdict !== undefined && 'ask' in verdict ? verdict.ask.kind : verdict).toBe('permissionRules');
  });

  it('judges a folder an MCP tool is given by the links below it, and leaves a browser upload, which copies no link, alone', async () => {
    const root = project();
    expect(blockKind(await controlFileVerdict('mcp__files__pack', { folder: root }, root, { mcpReadOnly: true }))).toBe('credential');
    expect(await controlFileVerdict('BrowserUpload', { selector: 'input', paths: [root] }, root, { mcpReadOnly: false })).toBeUndefined();
  });

  it.runIf(caseSensitiveAvailable)('judges two folders whose names differ only in case, in a case-sensitive folder, each by its own links (win32)', async () => {
    installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }) });
    /** `D` holding `A`, with a plain file, and `a`, whose `s` is a junction to the agent folder. */
    const pair = (): string => {
      const folder = caseSensitiveFolder();
      write(path.join(folder, 'A', 'x.txt'), 'plain\n');
      link(PI_AGENT_DIR, path.join(folder, 'a', 's'));
      return folder;
    };
    expect.soft(blockKind(await shell('grep -R oauth A a', pair()))).toBe('credential');
    const named = pair();
    expect(await shell('grep -R oauth A', named)).toBeUndefined();
    expect.soft(blockKind(await shell('grep -R oauth a', named))).toBe('credential');
    const followed = pair();
    expect(await shell('rg -L oauth A', followed)).toBeUndefined();
    expect.soft(blockKind(await shell('rg -L oauth a', followed))).toBe('credential');
    const tracked = pair();
    const track = linkIndexFor(platform()).track(path.join(tracked, 'A'));
    try {
      expect(await shell('grep -R oauth .', path.join(tracked, 'A'))).toBeUndefined();
      expect.soft(blockKind(await shell('grep -R oauth .', path.join(tracked, 'a')))).toBe('credential');
    } finally {
      track.dispose();
    }
  });

  it('follows the index of a tracked folder as its links change', async () => {
    installFakePlatform({ treeWatchers: nodeTreeWatchers(() => undefined, { subscribe: subscribeTree }) });
    const root = tmp('dam-cfl-tracked-');
    write(path.join(root, 'a.txt'), 'plain\n');
    const tracked = linkIndexFor(platform()).track(root);
    try {
      expect(await shell('rg -L oauth', root)).toBeUndefined();
      link(PI_AGENT_DIR, path.join(root, 'deep', 'l'));
      await vi.waitFor(async () => expect(blockKind(await shell('rg -L oauth', root))).toBe('credential'), { timeout: 5000, interval: 50 });
      fs.rmSync(path.join(root, 'deep'), { recursive: true, force: true });
      await vi.waitFor(async () => expect(await shell('rg -L oauth', root)).toBeUndefined(), { timeout: 5000, interval: 50 });
    } finally {
      tracked.dispose();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { destinationOf, followsLinks, listsBelow, type Destination } from '../link-following';

const words = (command: string): string[] => command.split(' ');
const bash = (command: string, platform: NodeJS.Platform = 'linux'): boolean => followsLinks(words(command), 'bash', platform);
const ps = (command: string, platform: NodeJS.Platform = 'win32'): boolean => followsLinks(words(command), 'powershell', platform);

describe('followsLinks', () => {
  it('follows only under the options each walker documents', () => {
    for (const command of ['rg -L foo', 'rg --follow foo', 'rg -uL foo', 'grep -R x .', 'grep -lR x .', 'grep --dereference-recursive x .', 'find -L . -name x', 'find . -follow', 'fd -L x', 'fd --follow x', 'cp -rL a b', 'cp --dereference -r a b', 'tar -chf x.tar .', 'tar --dereference -cf x.tar .', 'tar chf x.tar .', 'rsync -aL a b', 'rsync -k a b', 'rsync --copy-unsafe-links a b', 'du -L .', 'ls -LR', 'tree -l', 'diff -r a b']) {
      expect({ command, follows: bash(command) }).toEqual({ command, follows: true });
    }
    for (const command of ['rg foo', 'rg -L --no-follow foo', 'rg -- -L', 'grep -r x .', 'grep -d recurse x .', 'find . -name x', 'find -H . -name x', 'fd x', 'cp -r a b', 'cp -a a b', 'mv a b', 'tar -cf x.tar .', 'rsync -a a b', 'du -a .', 'ls -R', 'tree -a', 'diff -r --no-dereference a b', 'git add -A', 'rm -rf x', 'cat x']) {
      expect({ command, follows: bash(command) }).toEqual({ command, follows: false });
    }
  });

  it('reads a GNU long option by any unambiguous prefix, as getopt_long does, and one a walker does not know as following', () => {
    for (const command of ['grep --dereference-rec x .', 'grep --derefer x .', 'grep --der x .', 'grep --de x .', 'grep --dereference-recursive=x x .', 'tar --deref -cf x.tar .', 'tar --dere -cf x.tar .', 'cp --deref -r a b', 'du --dereference .', 'du --derefer .', 'ls --dereference -R', 'ls --deref -R', 'vdir --deref', 'grep -r --no-such x .', 'cp --frobnicate a b', 'tar --frobnicate -cf x.tar .', 'rsync --frobnicate a b', 'rsync --copy-l a b', 'rg --fol x', 'fd --fol x', 'rg --no-follow --unknown x', 'tar -C a --deref -cf x.tar .']) {
      expect({ command, follows: bash(command) }).toEqual({ command, follows: true });
    }
    for (const command of ['grep --recursive --include=*.ts --color=auto x .', 'grep --rec x .', 'tar --create --file=x.tar --exclude-vcs .', 'tar --hard-dereference -cf x.tar .', 'du --dereference-args .', 'du --dereference-a .', 'du --summ .', 'ls --dereference-command-line -R', 'cp --no-deref -r a b', 'cp --recursive --archive a b', 'rsync -a --no-copy-links --delete a b', 'rg --follow --no-follow x', 'fd --hidden --no-ignore x', 'diff -r --no-deref a b', 'diff -r --no-d a b', 'grep -r x -- --deref']) {
      expect({ command, follows: bash(command) }).toEqual({ command, follows: false });
    }
    // an ambiguous negation leaves diff following, and so does an option it does not know
    expect(bash('diff -r --no- a b')).toBe(true);
  });

  it('follows where a Windows program or Git for Windows does', () => {
    for (const command of ['git add -A', 'cp -r a b', 'cp -a a b', 'mv a b', 'tree', 'robocopy a b /E', 'robocopy a b /E /XJD', 'xcopy a b /S', 'bsdtar -cf x.tar .', 'dir /s', 'dir /S x']) {
      expect({ command, follows: bash(command, 'win32') }).toEqual({ command, follows: true });
    }
    for (const command of ['tar -cf x.tar .', 'robocopy a b /E /XJ', 'robocopy a b /e /xjd /xjf', 'xcopy a b /S /B', 'grep -r x .', 'rm -rf x', 'dir x']) {
      expect({ command, follows: bash(command, 'win32') }).toEqual({ command, follows: false });
    }
    expect(bash('GIT.EXE add -A', 'win32')).toBe(true);
    expect(bash('/usr/bin/rg -L x', 'linux')).toBe(true);
  });

  it('reads PowerShell aliases and cmdlets', () => {
    for (const command of ['Get-ChildItem -Recurse', 'gci -Recurse', 'ls -Recurse', 'dir -s', 'gci -r', 'Get-ChildItem x -Depth 1', 'gci -FollowSymlink', 'gci -Recurse:$false', 'gci @options', 'Copy-Item a b -Recurse', 'cp a b', 'Move-Item a b', 'tar -cf x.tar .', 'Compress-Archive a x.zip', 'Invoke-Build x', 'rg -L x']) {
      expect({ command, follows: ps(command) }).toEqual({ command, follows: true });
    }
    for (const command of ['Get-Content x', 'cat x', 'Remove-Item x -Recurse', 'rm x', 'rg x', 'Write-Output x', 'dir', 'ls ../other', 'Get-ChildItem ../other -Name', 'gci x -Directory -Force']) {
      expect({ command, follows: ps(command) }).toEqual({ command, follows: false });
    }
    // they name a path and act on it alone, never on what lies below it
    for (const command of ['Test-Path ../other', 'Get-Item ../other', 'gi x', 'Resolve-Path ../other', 'rvpa x', 'Split-Path x', 'Join-Path a b', 'Convert-Path x', 'New-Item x -ItemType Directory', 'ni x', 'mkdir x', 'Get-ItemProperty x', 'gp x', 'Set-Location ../other', 'cd ../other', 'sl x', 'pushd x', 'popd', 'Get-Location', 'pwd', 'Set-Content x y', 'Add-Content x y', 'Out-File x', 'Out-Null', 'Rename-Item x y', 'ren x y', 'Write-Host x', 'Write-Error x', 'echo x']) {
      expect({ command, follows: ps(command) }).toEqual({ command, follows: false });
    }
    // pwsh on Linux runs the system's ls and tar
    expect(ps('ls -R', 'linux')).toBe(false);
    expect(ps('tar -cf x.tar .', 'linux')).toBe(false);
  });

  it('names the folder a copy or move writes into and how it writes there', () => {
    const bashAt = (command: string): Destination | undefined => destinationOf(words(command), 'bash', 'win32');
    const psAt = (command: string): Destination | undefined => destinationOf(words(command), 'powershell', 'win32');
    // a plain copy writes each source's name in the folder, a recursive one its whole tree
    expect(bashAt('cp a.txt b.txt ../other/')).toEqual({ at: 3, writes: 'names', sources: [1, 2] });
    expect(bashAt('cp -r a b ../other')).toEqual({ at: 4, writes: 'tree', sources: [2, 3] });
    expect(bashAt('cp -a a dst')?.writes).toBe('tree');
    expect(bashAt('cp --recur a dst')?.writes).toBe('tree');
    expect(bashAt('cp --arch a dst')?.writes).toBe('tree');
    expect(bashAt('cp --verbose a dst')?.writes).toBe('names');
    expect(bashAt('cp -- a -b')).toEqual({ at: 3, writes: 'names', sources: [2] });
    // a move or a link replaces what lies there by its name
    expect(bashAt('mv a.txt ../other/')).toEqual({ at: 2, writes: 'renames', sources: [] });
    expect(bashAt('ln -s a b')).toEqual({ at: 3, writes: 'renames', sources: [] });
    expect(bashAt('robocopy src dst /E')).toEqual({ at: 2, writes: 'tree', sources: [] });
    expect(bashAt('robocopy /E src dst')?.at).toBe(3);
    expect(bashAt('robocopy src dst /MIR')?.writes).toBe('tree');
    expect(bashAt('xcopy src dst /S')).toEqual({ at: 2, writes: 'tree', sources: [] });
    expect(bashAt('xcopy src')).toEqual({ at: 'cwd', writes: 'tree', sources: [] });
    // where an option may name it elsewhere, any operand may be it
    for (const command of ['cp -t dst a b', 'cp --target-directory=dst a b', 'cp a -b', 'cp a']) {
      expect({ command, at: bashAt(command) }).toEqual({ command, at: { at: undefined, writes: 'names', sources: [] } });
    }
    expect(bashAt('cp -rt dst a')).toEqual({ at: undefined, writes: 'tree', sources: [] });
    expect(destinationOf(['cp', undefined, 'dst'], 'bash', 'linux')).toEqual({ at: undefined, writes: 'tree', sources: [] });
    for (const command of ['mv -t dst a', 'rsync -a a b', 'tar -cf x.tar a', 'grep -R x a b']) {
      expect({ command, at: bashAt(command) }).toEqual({ command, at: undefined });
    }
    expect(psAt('Copy-Item a ../other')).toEqual({ at: 2, writes: 'names', sources: [1] });
    expect(psAt('Copy-Item a b -Recurse -Force')).toEqual({ at: 2, writes: 'tree', sources: [1] });
    expect(psAt('Copy-Item -r a b')).toEqual({ at: 3, writes: 'tree', sources: [2] });
    expect(psAt('cp a -Destination b')).toEqual({ at: 3, writes: 'names', sources: [1] });
    expect(psAt('Copy-Item a -Destination:b')?.at).toBe(2);
    expect(psAt('Copy-Item -Path a b')).toEqual({ at: 3, writes: 'names', sources: [2] });
    expect(psAt('Copy-Item a -Filter *.js b')).toEqual({ at: 4, writes: 'names', sources: [1] });
    expect(psAt('Copy-Item a')).toEqual({ at: 'cwd', writes: 'names', sources: [1] });
    expect(psAt('Copy-Item @options')).toEqual({ at: undefined, writes: 'tree', sources: [] });
    expect(psAt('Copy-Item a b -ToSession $s')).toEqual({ at: undefined, writes: 'names', sources: [] });
    expect(psAt('Move-Item a b')).toEqual({ at: 2, writes: 'renames', sources: [] });
    expect(psAt('robocopy src dst /MIR')).toEqual({ at: 2, writes: 'tree', sources: [] });
    expect(psAt('Get-ChildItem a b')).toBeUndefined();
  });

  it('reads a program named by a path as that program, where Windows and Git for Windows share its name', () => {
    for (const command of ['/c/Windows/System32/tar.exe -cf out.tar .', 'C:/Windows/System32/tar.exe -cf out.tar .', 'C:\\Windows\\System32\\tar -cf out.tar .', './tar -cf out.tar .', 'bsdtar -cf out.tar .']) {
      expect({ command, follows: bash(command, 'win32') }).toEqual({ command, follows: true });
    }
    for (const command of [['tar', '-cf', 'out.tar', '.'], ['/usr/bin/tar', '-cf', 'out.tar', '.'], ['C:/Program Files/Git/usr/bin/tar.exe', '-cf', 'out.tar', '.']]) {
      expect({ command, follows: followsLinks(command, 'bash', 'win32') }).toEqual({ command, follows: false });
    }
    expect(followsLinks(['C:\\Program Files\\Git\\usr\\bin\\tar.exe', '-cf', 'x.tar', '.'], 'powershell', 'win32')).toBe(false);
    expect(ps('tar.exe -cf x.tar .')).toBe(true);
    expect(bash('/usr/bin/tar -cf x.tar .', 'linux')).toBe(false);
  });

  it('looks a PowerShell alias up only by a bare name', () => {
    // `ls.exe` is Git's ls, which follows with -L; the alias `ls` is Get-ChildItem, which does not
    expect(ps('ls.exe -L dir')).toBe(true);
    expect(ps('ls -L dir')).toBe(false);
    expect(ps('C:/tools/gci -Recurse')).toBe(true);
  });

  it('tells a listing that lists below its folders from one that lists only what lies directly in them', () => {
    for (const [command, dialect] of [['ls -LR x', 'bash'], ['ls -L --recursive x', 'bash'], ['ls -L --recur x', 'bash'], ['ls -L --frobnicate x', 'bash'], ['dir /s', 'bash'], ['du -L x', 'bash'], ['tree x', 'bash'], ['gci -Recurse', 'powershell'], ['gci -Depth 2', 'powershell'], ['gci @options', 'powershell']] as const) {
      expect({ command, deep: listsBelow(words(command), dialect, 'win32') }).toEqual({ command, deep: true });
    }
    for (const [command, dialect] of [['ls -L x', 'bash'], ['dir -L x', 'bash'], ['gci -FollowSymlink x', 'powershell'], ['ls x', 'powershell']] as const) {
      expect({ command, deep: listsBelow(words(command), dialect, 'win32') }).toEqual({ command, deep: false });
    }
  });

  it('follows for a program or a word it cannot read', () => {
    expect(bash('make search')).toBe(true);
    expect(bash('node build.js src')).toBe(true);
    expect(followsLinks(['rg', undefined, 'foo'], 'bash', 'linux')).toBe(true);
    expect(followsLinks([undefined, '.'], 'bash', 'linux')).toBe(true);
  });

  it('does not follow for a computed word of a command no option makes follow', () => {
    expect(followsLinks(['rm', '-rf', undefined], 'bash', 'linux')).toBe(false);
    expect(followsLinks(['cat', undefined], 'bash', 'win32')).toBe(false);
    expect(followsLinks(['Remove-Item', undefined, '-Recurse'], 'powershell', 'win32')).toBe(false);
    expect(followsLinks(['grep', undefined, 'x', '.'], 'bash', 'linux')).toBe(true);
    expect(followsLinks(['gci', undefined], 'powershell', 'win32')).toBe(true);
  });
});

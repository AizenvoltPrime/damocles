import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { endProcessesCommand, privateFolderCommands, reasonInSentence, reconnectWorktreeCommand, reviewedWorktreeCommand } from '../../../shared/repair-commands';
import { gitExecutable } from '../../git-executable';
import { runProcess } from '../../process-launcher';
import { windowsPowerShell } from '../../system-tools';

describe('the command that ends the processes a stage names', () => {
  it('sends SIGKILL again only for those that outlived one, and is taskkill\'s forced end on Windows either way', () => {
    expect(endProcessesCommand('posix', ['4121', '4188'])).toBe('kill 4121 4188');
    expect(endProcessesCommand('posix', ['4121', '4188'], true)).toBe('kill -9 4121 4188');
    for (const survived of [false, true]) expect(endProcessesCommand('win32', ['4121', '4188'], survived)).toBe('taskkill /F /PID 4121 /PID 4188');
  });
});

describe('a reason inside a sentence', () => {
  it('ends without the full stop its sentence has, and is the given words when there is none', () => {
    expect(reasonInSentence(' Access is denied.. ', 'no reason')).toBe('Access is denied');
    expect(reasonInSentence('Operation not permitted', 'no reason')).toBe('Operation not permitted');
    for (const none of [undefined, '', ' ', '.']) expect(reasonInSentence(none, 'no reason')).toBe('no reason');
  });
});

describe('the commands that close this computer\'s folder by hand', () => {
  // a PATH with GNU coreutils first has a chmod that knows no macOS ACL
  it('close the top folder alone, which no path into the folder passes, on Linux and macOS, with the system\'s own chmod for its ACL', () => {
    expect(privateFolderCommands("/home/o'hara/.damocles", 'linux')).toEqual(["chmod 700 '/home/o'\\''hara/.damocles'"]);
    expect(privateFolderCommands("/Users/o'hara/.damocles", 'darwin')).toEqual(["chmod 700 '/Users/o'\\''hara/.damocles'", "/bin/chmod -N '/Users/o'\\''hara/.damocles'"]);
  });

  it('are none for a cause they cannot help', () => {
    for (const cause of ['notEntered', 'toolMissing', 'leadsToHome']) expect(privateFolderCommands('/home/o/.damocles', 'linux', cause), cause).toEqual([]);
    for (const cause of [undefined, 'stillOpen', 'script']) expect(privateFolderCommands('/home/o/.damocles', 'linux', cause), String(cause)).toHaveLength(1);
  });

  // icacls passes the top's change on to a file inside with a second name elsewhere, and a grant inside reaches an entry past
  // the top, so only the repair's own handle pass closes a Windows folder
  it('are none on Windows', () => {
    expect(privateFolderCommands('C:\\Users\\Maria Pappa\\.damocles', 'win32')).toEqual([]);
  });
});

describe('the command that reconnects a git worktree', () => {
  it('repairs from the project by the worktree\'s path and takes the lock off, in sh and PowerShell', () => {
    expect(reconnectWorktreeCommand('/src/app', "/q/o'neil")).toBe("git -C '/src/app' worktree repair '/q/o'\\''neil' && git -C '/src/app' worktree unlock '/q/o'\\''neil'");
    expect(reconnectWorktreeCommand('C:\\app', "C:\\q\\o'neil")).toBe("git -C 'C:\\app' worktree repair 'C:\\q\\o''neil'; if ($?) { git -C 'C:\\app' worktree unlock 'C:\\q\\o''neil' }");
  });

  it('first replaces a .git file that names another record by one that names the worktree\'s own', () => {
    expect(reconnectWorktreeCommand('/src/app', '/q/x1', '/src/app/.git/worktrees/x1')).toBe(
      "rm -f '/q/x1/.git' && printf 'gitdir: %s\\n' '/src/app/.git/worktrees/x1' > '/q/x1/.git' && git -C '/src/app' worktree repair '/q/x1' && git -C '/src/app' worktree unlock '/q/x1'",
    );
    expect(reconnectWorktreeCommand('C:\\app', 'C:\\q\\x1', 'C:\\app\\.git\\worktrees\\x1')).toBe(
      "[IO.File]::Delete('C:\\q\\x1\\.git'); if ($?) { [IO.File]::WriteAllText('C:\\q\\x1\\.git', 'gitdir: C:/app/.git/worktrees/x1' + [char]10) }; if ($?) { git -C 'C:\\app' worktree repair 'C:\\q\\x1'; if ($?) { git -C 'C:\\app' worktree unlock 'C:\\q\\x1' } }",
    );
  });

  it('is offered for a worktree the stage could not finish and one whose .git names another record, never for one another account could change', () => {
    const base = { from: '/d/x1', to: '/q/x1', project: '/src/app', record: '/src/app/.git/worktrees/x1' };
    expect(reviewedWorktreeCommand({ ...base, state: 'review', cause: 'failed' })).toBe(reconnectWorktreeCommand('/src/app', '/q/x1'));
    for (const cause of ['changed', 'ambiguous']) expect(reviewedWorktreeCommand({ ...base, state: 'review', cause }), cause).toBe(reconnectWorktreeCommand('/src/app', '/q/x1', base.record));
    for (const cause of ['foreign', 'unlocked', 'gone']) expect(reviewedWorktreeCommand({ ...base, state: 'review', cause }), cause).toBeUndefined();
    expect(reviewedWorktreeCommand({ ...base, state: 'reconnected' })).toBeUndefined();
    expect(reviewedWorktreeCommand({ to: '/q/x1', state: 'review', cause: 'failed' })).toBeUndefined();
  });

  describe('in a real PowerShell and git', { timeout: 120_000 }, () => {
    const made: string[] = [];
    afterAll(() => {
      for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
    });
    const git = async (cwd: string, ...args: readonly string[]): Promise<string> => {
      const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 'dev', GIT_AUTHOR_EMAIL: 'dev@x', GIT_COMMITTER_NAME: 'dev', GIT_COMMITTER_EMAIL: 'dev@x' };
      const output = await runProcess({ file: gitExecutable(), args, cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 60_000 });
      if (output.exit?.code !== 0) throw new Error(`git ${args.join(' ')}: ${output.stderr.toString('utf8')}`);
      return output.stdout.toString('utf8');
    };

    // the stage locked the record and ended right after the move, before it wrote the new place: the record still names the old
    // one, and the worktree's .git names another worktree's record
    it.runIf(process.platform === 'win32')('leaves a worktree whose link was changed working and kept by a prune, though the stage ended before it pointed the record at the new place', async () => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "damocles-o'neil-")));
      made.push(root);
      const project = path.join(root, 'app');
      fs.mkdirSync(project);
      await git(project, 'init', '-q');
      await git(project, 'config', 'core.autocrlf', 'false');
      fs.writeFileSync(path.join(project, 'file'), 'one\n');
      await git(project, 'add', 'file');
      await git(project, 'commit', '-qm', 'one');
      const old = path.join(root, '.damocles', 'worktrees', 'app');
      for (const id of ['x1', 'y1']) await git(project, 'worktree', 'add', '-q', '-b', id, path.join(old, id));
      fs.writeFileSync(path.join(old, 'x1', 'staged'), 'two\n');
      await git(path.join(old, 'x1'), 'add', 'staged');
      fs.writeFileSync(path.join(old, 'x1', 'file'), 'one\nedit\n');
      const records = path.join(project, '.git', 'worktrees');
      fs.rmSync(path.join(old, 'x1', '.git'));
      fs.writeFileSync(path.join(old, 'x1', '.git'), `gitdir: ${path.join(records, 'y1').replaceAll('\\', '/')}\n`);
      for (const id of ['x1', 'y1']) fs.writeFileSync(path.join(records, id, 'locked'), 'Damocles repair: this worktree moves\n');
      const quarantine = path.join(root, '.damocles-quarantine-1');
      fs.renameSync(path.join(root, '.damocles'), quarantine);
      const place = path.join(quarantine, 'worktrees', 'app', 'x1');
      const yRecord = fs.readFileSync(path.join(records, 'y1', 'gitdir'), 'utf8');
      const command = reconnectWorktreeCommand(project, place, path.join(records, 'x1'))!;
      const ran = await runProcess({ file: windowsPowerShell(), args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }, { timeoutMs: 60_000 });
      expect(ran.exit?.code, ran.stderr.toString('utf8')).toBe(0);
      await git(project, 'worktree', 'prune');
      expect(await git(place, 'status', '--porcelain', '--branch')).toBe('## x1\n M file\nA  staged\n');
      expect(fs.existsSync(path.join(records, 'x1', 'locked'))).toBe(false);
      expect(fs.readFileSync(path.join(records, 'y1', 'gitdir'), 'utf8')).toBe(yRecord);
      expect(await git(project, 'worktree', 'list', '--porcelain')).toContain(`worktree ${place.replaceAll('\\', '/')}\n`);
    });
  });
});

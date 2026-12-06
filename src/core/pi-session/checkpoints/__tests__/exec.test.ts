import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SPAWN_TEST_TIMEOUT_MS } from '../../../../__mocks__/spawn-budget';
import { childEnv, exec, execSafe, ExecExitError } from '../exec';

describe('childEnv', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  const saved = { ...process.env };
  afterEach(() => {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  });

  it('drops every variable git itself lists as repository-local', async () => {
    const listed = (await exec('git', ['rev-parse', '--local-env-vars'])).stdout.split(/\r?\n/).filter(Boolean);
    for (const name of listed) process.env[name] = 'inherited';
    process.env.GIT_CONFIG_KEY_0 = 'core.bare';
    process.env.GIT_CONFIG_VALUE_0 = 'true';
    const explicit = { GIT_DIR: '/explicit', GIT_WORK_TREE: '/work', GIT_INDEX_FILE: '/index' };
    const env = childEnv(explicit);
    for (const name of listed.filter((n) => !(n in explicit))) expect(env[name]).toBeUndefined();
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
    expect(env.GIT_CONFIG_VALUE_0).toBeUndefined();
    expect(env.GIT_DIR).toBe('/explicit');
    expect(env.PATH ?? env.Path).toBeDefined();
  });

  it('keeps an inherited GIT_DIR from redirecting a git call to another repository', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-env-'));
    try {
      const repo = path.join(root, 'repo');
      fs.mkdirSync(repo);
      await exec('git', ['init', '-q', repo]);
      process.env.GIT_DIR = path.join(root, 'elsewhere.git');
      const top = await exec('git', ['rev-parse', '--show-toplevel'], undefined, repo);
      expect(fs.realpathSync.native(top.stdout.trim())).toBe(fs.realpathSync.native(repo));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads pathspec magic whatever pathspec variables it inherits', async () => {
    process.env.GIT_LITERAL_PATHSPECS = '1';
    process.env.git_glob_pathspecs = '1';
    process.env.GIT_NOGLOB_PATHSPECS = '1';
    process.env.GIT_ICASE_PATHSPECS = '1';
    const env = childEnv();
    expect(env.GIT_LITERAL_PATHSPECS).toBeUndefined();
    expect(Object.keys(env).filter((key) => /^GIT_(GLOB|NOGLOB|ICASE)_PATHSPECS$/i.test(key))).toEqual([]);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'exec-pathspecs-'));
    try {
      await exec('git', ['init', '-q', root]);
      fs.writeFileSync(path.join(root, 'keep'), 'x');
      fs.writeFileSync(path.join(root, 'left'), 'x');
      await exec('git', ['add', '-A', '--', ':/', ':(top,exclude,literal)left'], undefined, root);
      expect((await exec('git', ['ls-files'], undefined, root)).stdout.split(/\r?\n/).filter(Boolean)).toEqual(['keep']);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('exec', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it('resolves with stdout for a successful command', async () => {
    const out = await exec('git', ['--version']);
    expect(out.stdout).toContain('git version');
  });

  it('rejects when the command exits non-zero', async () => {
    await expect(exec('git', ['rev-parse', '--verify', 'definitely-not-a-ref'])).rejects.toThrow();
  });

  it('rejects when the binary cannot be spawned', async () => {
    await expect(exec('damocles-no-such-binary-xyz', ['--help'])).rejects.toThrow();
  });

  it('carries the exit code, so exit 1 with a stderr warning still reads as exit 1', async () => {
    const err: unknown = await exec(process.execPath, ['-e', 'process.stderr.write("warning: something"); process.exit(1)']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecExitError);
    expect((err as ExecExitError).exitCode).toBe(1);
    expect((err as ExecExitError).message).toMatch(/exited with code 1: warning: something$/);
  });

  it('keeps no stdout it is told to drop, in the result or in the error', async () => {
    const script = 'process.stdout.write(("a.txt: needs" + " update\\n").repeat(1000)); process.exit(Number(process.argv[1]))';
    expect((await exec(process.execPath, ['-e', script, '0'], undefined, undefined, undefined, undefined, undefined, undefined, true)).stdout).toBe('');
    const err: unknown = await exec(process.execPath, ['-e', script, '1'], undefined, undefined, undefined, undefined, undefined, undefined, true).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExecExitError);
    expect((err as ExecExitError).exitCode).toBe(1);
    expect((err as Error).message).not.toContain('needs update');
  });

  it('tracks the child from its start until it has exited', async () => {
    const events: string[] = [];
    const out = exec(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], undefined, undefined, undefined, undefined, (pid) => {
      events.push(`spawned ${typeof pid}`);
      return () => events.push('released');
    });
    await vi.waitFor(() => expect(events).toEqual(['spawned number']));
    await out;
    expect(events).toEqual(['spawned number', 'released']);
  });
});

describe('execSafe', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  it('returns ok:true with output on success', async () => {
    const result = await execSafe('git', ['--version']);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.stdout).toContain('git version');
  });

  it('returns ok:false with an error string on failure', async () => {
    const result = await execSafe('damocles-no-such-binary-xyz', ['--help']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(typeof result.error).toBe('string');
  });

  it('never throws even for a non-zero exit', async () => {
    const result = await execSafe('git', ['rev-parse', '--verify', 'nope-nope-nope']);
    expect(result.ok).toBe(false);
  });
});

/**
 * The optional timeout. Real processes throughout: the property under test is what happens to a child
 * that outlives its budget, and a fake timer proves nothing about a kill.
 *
 * `process.execPath` is the node running this suite, so every helper process is portable.
 */
describe('exec timeout', { timeout: SPAWN_TEST_TIMEOUT_MS }, () => {
  /** A node process that stays alive for `ms` without producing output. */
  const idleFor = (ms: number): string[] => ['-e', `setTimeout(() => {}, ${ms})`];

  it('rejects a process that outlives its budget instead of resolving', async () => {
    await expect(exec(process.execPath, idleFor(30_000), undefined, undefined, 200)).rejects.toThrow();
  });

  it('names the timeout in the rejection, so the caller can log why it failed', async () => {
    // Callers of this path fail open on any rejection. The message is the only trace left of a wedged
    // filesystem, so it has to distinguish a timeout from git being missing.
    await expect(exec(process.execPath, idleFor(30_000), undefined, undefined, 200))
      .rejects.toThrow(/timed out after 200ms/);
  });

  it('does NOT resolve with the partial output a killed process managed to print', async () => {
    // Resolving here would hand the caller a truncated answer it cannot tell from a complete one.
    const partial = ['-e', 'process.stdout.write("half-an-answer"); setTimeout(() => {}, 30000)'];

    await expect(exec(process.execPath, partial, undefined, undefined, 300)).rejects.toThrow(/timed out/);
  });

  it('resolves normally when the process finishes inside the budget', async () => {
    const out = await exec(process.execPath, ['-e', 'process.stdout.write("done")'], undefined, undefined, 30_000);

    expect(out.stdout).toBe('done');
  });

  it('reports a non-zero exit as an exit, not as a timeout', async () => {
    const failing = ['-e', 'process.stderr.write("boom"); process.exit(3)'];

    await expect(exec(process.execPath, failing, undefined, undefined, 30_000))
      .rejects.toThrow(/exited with code 3/);
  });

  it('waits as long as the process runs when no timeout is passed', async () => {
    // The checkpoint engine passes nothing and must keep its old unbounded behavior.
    const slow = ['-e', 'setTimeout(() => process.stdout.write("late"), 300)'];

    const out = await exec(process.execPath, slow);

    expect(out.stdout).toBe('late');
  });

  it('leaves execSafe unbounded, since no checkpoint caller passes a timeout', async () => {
    const slow = ['-e', 'setTimeout(() => process.stdout.write("late"), 300)'];

    const result = await execSafe(process.execPath, slow);

    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.stdout).toBe('late');
  });

  it('rejects from the timer rather than waiting for a close a grandchild holds open', async () => {
    // Killing the child does not close the stdio pipes while a grandchild still holds them, so a
    // rejection driven by `close` would never arrive. The child here spawns exactly that grandchild.
    // If this promise waited for `close` the test would hit its own 3 second limit, since the
    // grandchild outlives it.
    const holdsPipesOpen = [
      '-e',
      'require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: "inherit" }); setTimeout(() => {}, 5000);',
    ];

    await expect(exec(process.execPath, holdsPipesOpen, undefined, undefined, 250))
      .rejects.toThrow(/timed out/);
  }, 3_000);
});

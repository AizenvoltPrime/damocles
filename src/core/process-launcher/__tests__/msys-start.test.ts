import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SPAWN_TEST_TIMEOUT_MS } from '../../../__mocks__/spawn-budget';
import { loadsMsysRuntime } from '../../msys-runtime';
import { findBash } from '../../system-tools';
import { runProcess } from '../index';

/**
 * Git Bash started from Windows builds its argv from the command line (msys2-runtime dcrt0.cc `build_argv`), globbing it
 * unless `MSYS` says `noglob`, so each case reads the argv bash really received.
 */
const bash = process.platform === 'win32' ? await findBash() : undefined;
const onMsys = bash !== undefined && (await loadsMsysRuntime(bash));

// prints each argument after $0 as base64, one per line
const PRINT_ARGS = 'for a in "$@"; do printf %s "$a" | base64 -w0; echo; done';

// the runtime reads MSYS and the locale from the child's environment
function childEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(msys|lang|lc_all|lc_ctype)$/i.test(name)) delete env[name];
  return { ...env, ...extra };
}

const start = (args: string[], env: NodeJS.ProcessEnv) =>
  runProcess({ file: bash!, args, env, msysRuntime: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

async function received(args: string[], env = childEnv()): Promise<string[]> {
  const run = await start(['-c', PRINT_ARGS, '_', ...args], env);
  expect(run.stderr.toString()).toBe('');
  return run.stdout.toString().split('\n').slice(0, -1).map((line) => Buffer.from(line, 'base64').toString('utf8'));
}

const TRICKY = ['a\\b', 'a\\\\b', 'end\\', 'x"y', 'p q', '"', '""', "'", `'"'`, '', ' ', 'a\nb', '\t', '*', '~', '{x,y}', '@file', 'é 中 😀'];

describe.skipIf(!onMsys)('a start on the msys2 runtime', { timeout: SPAWN_TEST_TIMEOUT_MS * 2 }, () => {
  it.each(['', 'noglob', 'glob', 'glob:', 'glob:ignorecase', 'noglob glob', 'glob noglob', '-glob', 'NoGlob:x', '"noglob"', 'winsymlinks:nativestrict noglob'])(
    'hands every argument over as written under MSYS=%j',
    async (msys) => {
      expect(await received(TRICKY, childEnv({ MSYS: msys }))).toEqual(TRICKY);
    },
  );

  it('reads MSYS only by that exact name, as the runtime does', async () => {
    expect(await received(TRICKY, childEnv({ Msys: 'noglob' }))).toEqual(TRICKY);
  });

  it('runs a quoted command whole under MSYS=noglob', async () => {
    const run = await start(['-c', 'echo "a b"'], childEnv({ MSYS: 'noglob' }));
    expect(run.stdout.toString()).toBe('a b\n');
  });

  it('hands over an argument past the length glob cuts under MSYS=noglob, which does not glob', async () => {
    const long = 'a\\"b \n'.repeat(2000);
    expect(await received([long], childEnv({ MSYS: 'noglob' }))).toEqual([long]);
  });

  describe('an argument the runtime globs', () => {
    let dir = '';
    let marker = '';
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'damocles-msys-'));
      marker = path.join(dir, 'ran');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    // a command of `length` characters whose first statement creates the marker, so a cut one still runs it
    const command = (length: number, fill: string): string => {
      const head = `touch '${marker.replace(/\\/g, '/')}'; : `;
      return head + fill.repeat(length - [...head].length);
    };

    it.each([['ASCII', 'y'], ['non-BMP', '😀'], ['CJK', '中']])('runs whole at 8186 characters (%s)', async (_label, fill) => {
      const exact = command(8186, fill);
      expect(await received([exact])).toEqual([exact]);
      const run = await start(['-c', exact], childEnv());
      expect(run.exit?.code).toBe(0);
      expect(fs.existsSync(marker)).toBe(true);
    });

    it.each([['ASCII', 'y', 8187], ['non-BMP', '😀', 8187], ['CJK', '中', 8187], ['far past', 'y', 20000]])(
      'is refused, and nothing starts, at %s length past it',
      async (_label, fill, length) => {
        await expect(start(['-c', command(length, fill)], childEnv())).rejects.toMatchObject({ code: 'E2BIG' });
        expect(fs.existsSync(marker)).toBe(false);
      },
    );
  });

  it('fails to start, loudly, past the Windows command-line limit under MSYS=noglob', async () => {
    await expect(start(['-c', `: ${'y'.repeat(33_000)}`], childEnv({ MSYS: 'noglob' }))).rejects.toMatchObject({ code: 'ENAMETOOLONG' });
  });
});

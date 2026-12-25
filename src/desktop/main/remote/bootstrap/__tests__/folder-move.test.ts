import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import REPAIR_POSIX from '../../../../../core/private-home/repair-posix.sh';
import { stageDefinitions } from '../stage1';
import { runSh, scratchDir, shellPath, withPosixDefinitions } from './shells';

const WSL1 = '4.4.0-26100-Microsoft';

// The move of dir's folder `from` to `to` by a stage's function, on a kernel of that release whose mv refuses the first `refusals`
// renames as WSL 1 does; sleep only counts, so a full wait takes no time. The kernel's name stays this machine's, by which the
// stage picks the options its mv takes: -T, which macOS' lacks, or -h.
async function moved(stage: 'stage1' | 'repair', release: string, refusals: number): Promise<{ readonly dir: string; readonly code: number | undefined; readonly sleeps: number }> {
  const dir = scratchDir('folder-move-');
  mkdirSync(path.join(dir, 'from'));
  writeFileSync(path.join(dir, 'from', 'file'), 'kept');
  const body = `cd '${shellPath(dir)}' || exit 9
uname() { case "$1" in -r) echo '${release}' ;; *) command uname "$@" ;; esac; }
sleep() { echo x >> sleeps; }
mv() {
  echo x >> tries
  if [ "$(wc -l < tries)" -le ${refusals} ]; then echo "mv: can't rename 'from': Permission denied" >&2; return 1; fi
  command mv "$@"
}
daemon_lock=''
${stage === 'stage1' ? 'move_folder' : 'move_entry'} from to`;
  const output = await runSh(stage === 'stage1' ? withPosixDefinitions(body) : `${stageDefinitions(REPAIR_POSIX)}\n${body}\n`);
  const sleeps = existsSync(path.join(dir, 'sleeps')) ? readFileSync(path.join(dir, 'sleeps'), 'utf8').split('\n').length - 1 : 0;
  return { dir, code: output.exit?.code ?? undefined, sleeps };
}

describe.each(['stage1', 'repair'] as const)('the %s script renaming a folder, in a real sh', { timeout: 120_000 }, (stage) => {
  it('waits on WSL 1 while Windows holds a file in the folder', async () => {
    const { dir, code, sleeps } = await moved(stage, WSL1, 2);
    expect([code, sleeps]).toEqual([0, 2]);
    expect(readFileSync(path.join(dir, 'to', 'file'), 'utf8')).toBe('kept');
  });

  it('gives up on WSL 1 after 30 waits of a second, the folder left in place', async () => {
    const { dir, code, sleeps } = await moved(stage, WSL1, 1_000);
    expect([code, sleeps]).toEqual([1, 30]);
    expect(existsSync(path.join(dir, 'from', 'file'))).toBe(true);
  });

  it('fails at once on any other kernel, whose refusal no wait lifts', async () => {
    const { code, sleeps } = await moved(stage, '6.6.87.2-microsoft-standard-WSL2', 1);
    expect([code, sleeps]).toEqual([1, 0]);
  });
});

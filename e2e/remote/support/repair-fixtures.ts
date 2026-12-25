// What Make private and start fresh's stage meets on a target, set up as the dev user: a held daemon lock, a held install lock,
// and the live records of other machines sharing the home. Each runs before the repair, while no daemon runs there.
import { runKeyOf } from '../../../src/desktop/daemon/machine-id';
import { shellQuote } from '../../../src/desktop/main/remote/bootstrap/quote';
import { TARGET_HOME, TARGET_USER, type SshdFixture } from './sshd';

const SERVER = `${TARGET_HOME}/.damocles/server`;

/** The quarantines beside ~/.damocles, by path. */
export const quarantines = async (fixture: SshdFixture): Promise<string[]> =>
  (await fixture.sh(`find ${TARGET_HOME} -mindepth 1 -maxdepth 1 -name '.damocles-quarantine-*'`, TARGET_USER)).split('\n').filter(Boolean);

/** The target's run folder key as the stage computes it: machine-id.ts reads the first machine-id file, else hostname:<name>. */
async function targetRunKey(fixture: SshdFixture): Promise<string> {
  const out = await fixture.sh("for f in /etc/machine-id /var/lib/dbus/machine-id; do tr -d ' \\t\\r\\n' < \"$f\" 2>/dev/null; echo; done; uname -n", TARGET_USER);
  const [first, second, hostname] = out.split('\n');
  const id = [first, second].find((line) => line !== undefined && /^[0-9a-f]{32}$/.test(line)) ?? `hostname:${hostname ?? ''}`;
  return runKeyOf(id);
}

// A process of the dev user that runs no Node, holding what it is named in until released, in a session of its own, so its pid
// is its group's; its pid.
async function holder(fixture: SshdFixture, loop: string): Promise<string> {
  return (await fixture.sh(`nohup setsid sh -c ${shellQuote(loop)} >/dev/null 2>&1 </dev/null & echo $!`, TARGET_USER)).trim();
}

// Ends a holder's whole group, its children too, and waits up to 10 s until it is gone.
const endHolder = (pid: string): string => `kill -- -${pid} 2>/dev/null; i=0; while kill -0 ${pid} 2>/dev/null && [ $i -lt 50 ]; do sleep 0.2; i=$((i + 1)); done`;

/**
 * This machine's daemon lock (run-<key>/daemon.lock, a mkdir lock) held as a live daemon holds it: its owner file names a live
 * process of this host, which touches the lock every 2 s so it never turns stale. The repair sets the run folder aside with it
 * and takes its own lock in a fresh one.
 */
export async function holdDaemonLock(fixture: SshdFixture): Promise<() => Promise<void>> {
  const lock = `${SERVER}/run-${await targetRunKey(fixture)}/daemon.lock`;
  await fixture.sh(`mkdir -p -m 700 ${shellQuote(lock.slice(0, lock.lastIndexOf('/')))} && mkdir ${shellQuote(lock)}`, TARGET_USER);
  const pid = await holder(fixture, `while :; do touch -c ${shellQuote(lock)}; sleep 2; done`);
  await fixture.sh(`printf '%s %s\\n' "$(uname -n)" ${pid} > ${shellQuote(`${lock}.owner`)}`, TARGET_USER);
  return async () => {
    await fixture.sh(`${endHolder(pid)}; rm -f ${shellQuote(`${lock}.owner`)}; rmdir ${shellQuote(lock)} 2>/dev/null; true`, TARGET_USER);
  };
}

/**
 * The install lock of <install> (~/.damocles/server unless named; <folder>/dev for a configured folder) held as a stage
 * installing there holds it: install.lock/owner names a live process of this host. For a configured folder the repair then
 * fails installInProgress; the server folder's goes aside with the run folder.
 */
export async function holdInstallLock(fixture: SshdFixture, install: string = SERVER): Promise<() => Promise<void>> {
  const lock = `${install}/install.lock`;
  await fixture.sh(`mkdir -p ${shellQuote(install)} && mkdir ${shellQuote(lock)}`, TARGET_USER);
  const pid = await holder(fixture, 'sleep 3600');
  await fixture.sh(`printf '%s %s\\n' "$(uname -n)" ${pid} > ${shellQuote(`${lock}/owner`)}`, TARGET_USER);
  return async () => {
    await fixture.sh(`${endHolder(pid)}; rm -rf ${shellQuote(lock)}`, TARGET_USER);
  };
}

/**
 * Each host's live daemon record in a run folder of its own, as another machine sharing this home writes it (touched now). The
 * repair then makes the folder private, keeps it marked and fails otherMachines naming them.
 */
export async function plantOtherMachines(fixture: SshdFixture, hosts: readonly string[]): Promise<void> {
  const script = hosts.map((host, index) => {
    const run = `${SERVER}/run-${(index + 1).toString(16).padStart(16, 'a')}`;
    const record = JSON.stringify({ version: '3.7.0', pid: 4242, hostname: host, endpoint: '/tmp/damocles-other/daemon.sock', socketFolder: '/tmp/damocles-other', updatedAt: Date.now() });
    return `mkdir -p -m 700 ${shellQuote(run)} && printf '%s' ${shellQuote(record)} > ${shellQuote(`${run}/daemon.pid`)}`;
  });
  await fixture.sh(script.join(' && '), TARGET_USER);
}

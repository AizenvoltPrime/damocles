import type { PasswordlessRemoval, PasswordlessRemoveState, PasswordlessStep, PasswordlessStepState } from '../preload/overlay-channels';
import type { ConnectFailure } from '../../shared/connect-failure';
import { connectFailureDetail, connectFailureEvidence, connectFailureText } from './remote/connect-failure-text';
import { hostOs, type HostRecord } from './remote/host-store';
import type { CheckOutput, PasswordlessReport } from './remote/ssh/key-setup';
import type { Translate } from './trust-store';

/** The host's latest passwordless setup and the UI language, whose 24-hour clock times it. */
export interface SetupSection {
  readonly report: PasswordlessReport;
  readonly locale: string;
}

/** The failure of the host's latest connection attempt while it stands, and the UI language that words it. */
export interface FailureSection {
  readonly failure: ConnectFailure;
  readonly language: string;
}

// dots past the longest step label, so every state starts in one column
const MIN_LEADER_DOTS = 6;

/**
 * Show log's first tab, titled by the program that is the host's transport: why the latest connection attempt failed, what the
 * transport wrote to stderr, then the latest passwordless setup, the latest repair's lines and the old key removals' lines;
 * `line` is the setup heading's, for the editor to reveal.
 */
export function transportOutputDocument(record: HostRecord, hostName: string, stderr: string, t: Translate, repair: readonly string[] = [], setup?: SetupSection, oldKey: readonly string[] = [], failed?: FailureSection): { readonly title: string; readonly text: string; readonly fileName: string; readonly line?: number } {
  const written = ((): { readonly title: string; readonly text: string; readonly fileName: string } => {
    switch (record.kind) {
      case 'ssh':
        return { title: t('{0}: {1}', hostName, t('ssh output')), text: stderr === '' ? t('ssh wrote nothing.') : stderr, fileName: 'ssh-output.log' };
      case 'wsl':
        return { title: t('{0}: {1}', hostName, t('wsl.exe output')), text: stderr === '' ? t('wsl.exe wrote nothing.') : stderr, fileName: 'wsl-output.log' };
      case 'container':
        return { title: t('{0}: {1}', hostName, t('{0} exec output', record.engine)), text: stderr === '' ? t('{0} exec wrote nothing.', record.engine) : stderr, fileName: 'container-output.log' };
    }
  })();
  const output = failed === undefined ? written : { ...written, text: `${failureLines(failed, hostName)}\n${written.text}` };
  const withSetup = setup === undefined || record.kind !== 'ssh' ? output : (() => {
    const before = `${ended(output.text)}\n`;
    // the editor breaks lines at \r\n, \r and \n
    return { ...output, text: `${before}${setupText(setup, record, hostName, t)}`, line: before.split(/\r\n|\r|\n/).length };
  })();
  const withRepair = repair.length === 0 ? withSetup : { ...withSetup, text: `${ended(withSetup.text)}\n== ${t('Make private')} ==\n${repair.join('\n')}\n` };
  if (oldKey.length === 0) return withRepair;
  return { ...withRepair, text: `${ended(withRepair.text)}\n== ${t('Remove the old key')} ==\n${oldKey.map(oneLine).join('\n')}\n` };
}

const ended = (text: string): string => (text.endsWith('\n') ? text : `${text}\n`);

// The failure as the Connect dialog shows it, its text and the cause of a refused ~/.damocles, then the reason both leave out.
function failureLines({ failure, language }: FailureSection, hostName: string): string {
  const lines = [connectFailureText(failure, hostName, language), connectFailureEvidence(failure, language), connectFailureDetail(failure, hostName, language)];
  return lines.filter((line) => line !== undefined).map((line) => `${line}\n`).join('');
}

// A daemon's path on one line: one holding a line break or other C0 control character is quoted with it escaped, so it never
// starts a line of its own.
// eslint-disable-next-line no-control-regex
const oneLine = (text: string): string => (/[\u0000-\u001f]/.test(text) ? JSON.stringify(text) : text);

function stateText(state: PasswordlessStepState | PasswordlessRemoveState, t: Translate): string {
  switch (state) {
    case 'unfinished':
      return t('not finished');
    case 'pending':
      return t('waiting');
    case 'running':
      return t('in progress');
    case 'done':
      return t('done');
    case 'failed':
      return t('failed');
  }
}

/** Why an old key line stayed, as the card and Show log say it: the removal's own reason when it carries one. */
function keptReason(removal: Extract<PasswordlessRemoval, { readonly outcome: 'kept' }>, t: Translate): string {
  if (removal.reason !== undefined) return removal.reason;
  switch (removal.code) {
    case 'ownership':
      return t('the file belongs to another account');
    case 'writeFailed':
      return t('the file could not be rewritten');
    case 'aclFailed':
      return t('its permissions could not be reset');
    case 'accountFailed':
      return t('Damocles could not name your Windows account there');
    case 'unsupported':
      return t('the Damocles server there is too old to remove keys');
    case 'notConnected':
      return t('the connection closed first');
    case 'removeFailed':
      return t('the Damocles server could not remove it');
    case 'otherFile':
      return t('the Damocles server now keeps keys in another file');
  }
}

function removalText(removal: PasswordlessRemoval, t: Translate): string {
  const file = oneLine(removal.file);
  const shared = removal.key === 'shared';
  if (removal.outcome !== 'kept') {
    if (removal.outcome === 'removed') return shared ? t('The shared key was removed from {0}.', file) : t('The old key was removed from {0}.', file);
    return shared ? t('The shared key was no longer in {0}.', file) : t('The old key was no longer in {0}.', file);
  }
  const reason = oneLine(keptReason(removal, t));
  return shared ? t('The shared key is still in {0}: {1}.', file, reason) : t('The old key is still in {0}: {1}.', file, reason);
}

function checkHeading(exit: CheckOutput['exit'], t: Translate): string {
  if (exit === null) return t('ssh -v output of the check (stopped after the timeout):');
  return typeof exit === 'number' ? t('ssh -v output of the check (exit {0}):', String(exit)) : t('ssh -v output of the check (ended by {0}):', exit);
}

// S10: the heading rule with the run's time, each step's label and state lined up by dot leaders, what the install found under
// its step, then ssh -v's output of the check.
function setupText({ report, locale }: SetupSection, record: HostRecord, hostName: string, t: Translate): string {
  const time = new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(report.at);
  const windows = hostOs(record) === 'win32';
  const labels: Record<PasswordlessStep, string> = {
    generate: t('Create a key just for Damocles (ed25519)'),
    install: windows ? t('Add it to the authorized keys on {0}', hostName) : t('Add it to ~/.ssh/authorized_keys on {0}', hostName),
    verify: t('Sign in again with the key'),
  };
  const remove = report.remove;
  const removeLabel = remove === undefined ? undefined : remove.key === 'shared'
    ? (windows ? t('Remove the shared key from the authorized keys on {0}', hostName) : t('Remove the shared key from ~/.ssh/authorized_keys'))
    : (windows ? t('Remove the old key from the authorized keys on {0}', hostName) : t('Remove the old key from ~/.ssh/authorized_keys'));
  const width = Math.max(...[...Object.values(labels), removeLabel ?? ''].map((label) => label.length));
  const lines = [`── ${t('Set up passwordless login, {0}', time)} ──`];
  for (const step of ['generate', 'install', 'verify'] as const) {
    lines.push(`${labels[step]} ${'.'.repeat(width - labels[step].length + MIN_LEADER_DOTS)} ${stateText(report.steps[step], t)}`);
    const installed = report.installed;
    if (step !== 'install' || installed === undefined) continue;
    lines.push(`  ${installed.result === 'installed' ? t('The key was added to {0}.', oneLine(installed.path)) : t('The key was already in {0}.', oneLine(installed.path))}`);
    const unsafe = installed.unsafePath;
    // the line says sshd takes no key there, which a check that passed disproves
    if (unsafe === undefined || report.steps.verify === 'done') continue;
    const mode = unsafe.mode.toString(8).padStart(4, '0');
    lines.push(`  ${unsafe.problem === 'writable'
      ? t('sshd StrictModes: other users can write to {0} (mode {1}), so sshd ignores keys under it.', oneLine(unsafe.path), mode)
      : t('sshd StrictModes: {0} belongs to neither you nor root (mode {1}), so sshd ignores keys under it.', oneLine(unsafe.path), mode)}`);
  }
  if (remove !== undefined && removeLabel !== undefined) {
    lines.push(`${removeLabel} ${'.'.repeat(width - removeLabel.length + MIN_LEADER_DOTS)} ${stateText(remove.state, t)}`);
    if (report.result.ok) for (const removal of report.result.removals ?? []) lines.push(`  ${removalText(removal, t)}`);
  }
  if (report.check !== undefined) lines.push('', checkHeading(report.check.exit, t), report.check.output === '' ? t('ssh wrote nothing.') : report.check.output.replace(/\n$/, ''));
  return `${lines.join('\n')}\n`;
}

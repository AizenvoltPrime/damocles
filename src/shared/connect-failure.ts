import type { LocalizedText } from './localized-text';

// Why an attempt failed; a view words connectFailure.<code> with its params (failureMessage), from locales/connect-failure.*.json.
export const SSH_FAILURE_CODES = [
  'hostKeyChanged', 'hostKeyRefused', 'permissionDenied', 'unresolved', 'refused', 'timedOut', 'unreachable', 'cancelled',
  'unsupportedOs', 'glibcTooOld', 'glibcxxMissing', 'kernelTooOld', 'macosTooOld', 'windowsBuildTooOld', 'nixLdMissing',
  'noexec', 'lowSpace', 'installFolderInvalid', 'installFolderUnsafe', 'hashMismatch', 'downloadAndUploadFailed', 'selfTestFailed', 'bridgeFailed',
  // ~/.damocles another account could read or change ({exposure} read or write), with the first such entry as evidence
  // ({entry}, {access} read or change, {whoKind} user, group or everyone, {whoName}, {acl} 1 for an ACL entry) and the count of
  // Damocles' SSH private keys in it ({sshKeys}); repairPending: the marker of a repair that is still needed, naming the other
  // hosts that still run Damocles from the folder ({hosts}, space-separated, '' for none)
  'folderNotPrivate', 'repairPending',
  // no server runs on the host and its security floor {floor} is above this app, so the bridge started none
  'belowFloor',
  // the host's security floor or the server's version could not be read ({reason}: an errno code or `unreadable`), so the
  // bridge could not tell whether it may start a server and started none
  'floorUnreadable',
  // an automatic connect found that Remove Damocles server ran on the host and the version it needs is not installed, so it
  // installed nothing; a connect the user starts installs again
  'serverRemoved',
  // the host's saved address holds something the parser's rules now refuse (params.setting); ssh did not start
  'destinationRefused', 'unknown',
  // a container attempt: folderUntrusted and configRefused ran nothing; composeUnsupported: a dockerComposeFile configuration,
  // whose Compose files the confirmation cannot show; devcontainerFailed {message}: the CLI's own text; containerNeedsBuild: the
  // devcontainer is stopped or gone and nobody watched the attempt, which only a watched one builds; containerPaused {container,
  // engine}: the engine's name of the paused container and the engine that unpauses it
  'folderUntrusted', 'configRefused', 'composeUnsupported', 'noDevcontainerConfig', 'containerEngineMissing', 'devcontainerFailed',
  'containerNotRunning', 'viaNotConnected', 'containerFeatureMissing', 'containerNeedsBuild', 'containerPaused',
  // a WSL attempt: wsl.exe no longer lists the record's distro {distro}
  'distroNotListed',
] as const;
export type SshFailureCode = (typeof SSH_FAILURE_CODES)[number];
// handshakeFailed: the bridge ran but hello, welcome or attach did not complete (params.reason); containerFolderFailed, only as
// a ConnectStepEvent's folderFailure: a devcontainer connected but its workspace folder did not open as a project (no params)
export type ConnectFailureCode = SshFailureCode | 'handshakeFailed' | 'containerFolderFailed';

export interface ConnectFailure {
  readonly code: ConnectFailureCode;
  readonly params: Readonly<Record<string, string | number>>;
}

// A page's Connect on a saved host, or Add to <host>. ok: connected (added); watched: main handed the attempt to the Connect
// dialog, which shows how it ends; failure: the failed connect attempt; error: main's or the host engine's text.
export interface HostActionResult {
  readonly ok: boolean;
  readonly watched?: true;
  readonly error?: LocalizedText;
  readonly failure?: ConnectFailure;
}

// plural: picks the message's plural form for that count
type Translate = (key: string, values?: Record<string, unknown>, plural?: number) => string;

/**
 * A failure main reported as a code, in the user's language; name is this computer's name for the host, locale the language
 * a list of hosts is joined in.
 */
export function failureText(failure: ConnectFailure, name: string, t: Translate, locale = 'en'): string {
  const { key, named, plural } = failureMessage(failure, name, locale);
  return plural === undefined ? t(key, named) : t(key, named, plural);
}

/**
 * failureText's message key, arguments and plural count, for a view that renders the message later. Its words follow the language
 * shown then, but a list of hosts stays joined in locale.
 */
export function failureMessage(failure: ConnectFailure, name: string, locale = 'en'): { readonly key: string; readonly named: Readonly<Record<string, string | number>>; readonly plural?: number } {
  const key = `connectFailure.${failureKey(failure)}`;
  if (failure.code === 'repairPending') {
    const hosts = repairHosts(failure);
    return { key, named: { ...failure.params, name, hosts: new Intl.ListFormat(locale, { type: 'conjunction' }).format(hosts) }, plural: hosts.length };
  }
  return { key, named: { ...failure.params, name } };
}

const repairHosts = (failure: ConnectFailure): string[] => String(failure.params['hosts'] ?? '').split(' ').filter((host) => host !== '');

/** The cause a folderNotPrivate refusal names, a line of its own under its text; undefined for any other failure. */
export function failureEvidence(failure: ConnectFailure, t: Translate): string | undefined {
  if (failure.code !== 'folderNotPrivate') return undefined;
  return evidenceLine(failure.params, t, '');
}

/** The same cause after a repair moved the folder aside: "could be read" or "could be changed". */
export function pastEvidence(evidence: EvidenceParams, t: Translate): string {
  return evidenceLine(evidence, t, '_past');
}

type EvidenceParams = Readonly<Partial<Record<'entry' | 'access' | 'whoKind' | 'whoName' | 'acl', string | number>>>;

function evidenceLine(params: EvidenceParams, t: Translate, tense: '' | '_past'): string {
  const { entry, access, whoKind, whoName, acl } = params;
  const kind = whoKind === 'user' || whoKind === 'group' ? `${whoKind}${acl === 1 ? 'Acl' : ''}` : 'everyone';
  const who = t(`connectFailure.who_${kind}`, { account: whoName ?? '' });
  return t(`connectFailure.evidence_${access === 'change' ? 'change' : 'read'}${tense}`, { entry: entry ?? '', who });
}

// A code whose reason changes what the user should do has its own text.
function failureKey(failure: ConnectFailure): string {
  const reason = failure.params['reason'];
  if (failure.code === 'folderNotPrivate') return failure.params['exposure'] === 'write' ? 'folderNotPrivate_write' : 'folderNotPrivate_read';
  if (failure.code === 'repairPending') return repairHosts(failure).length > 0 ? 'repairPending' : 'repairPending_alone';
  if (failure.code === 'noexec' && reason === 'notWritable') return 'noexecNotWritable';
  if (failure.code === 'noexec' && reason === 'homeNotWritable') return 'noexecHomeNotWritable';
  if (failure.code === 'downloadAndUploadFailed' && reason === 'unpublished') return 'downloadAndUploadFailed_unpublished';
  if (failure.code === 'unknown' && (reason === 'sshMissing' || reason === 'noPackage' || reason === 'wslExited')) return `unknown_${reason}`;
  if (failure.code === 'permissionDenied' && typeof failure.params['hop'] === 'string') return 'permissionDenied_hop';
  return failure.code;
}

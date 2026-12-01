import type { LocalizedText } from './localized-text';

// Why an attempt failed; a view words connectFailure.<code> with its params (failureMessage).
export const SSH_FAILURE_CODES = [
  'hostKeyChanged', 'hostKeyRefused', 'permissionDenied', 'unresolved', 'refused', 'timedOut', 'unreachable', 'cancelled',
  'unsupportedOs', 'glibcTooOld', 'glibcxxMissing', 'kernelTooOld', 'macosTooOld', 'windowsBuildTooOld', 'nixLdMissing',
  'noexec', 'lowSpace', 'installFolderInvalid', 'installFolderUnsafe', 'hashMismatch', 'downloadAndUploadFailed', 'selfTestFailed', 'bridgeFailed',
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

/** A failure main reported as a code, in the user's language; name is this computer's name for the host. */
export function failureText(failure: ConnectFailure, name: string, t: Translate): string {
  const { key, named } = failureMessage(failure, name);
  return t(key, named);
}

/** failureText's message key and arguments, for a view that renders it later in the language it shows then. */
export function failureMessage(failure: ConnectFailure, name: string): { readonly key: string; readonly named: Readonly<Record<string, string | number>> } {
  return { key: `connectFailure.${failureKey(failure)}`, named: { ...failure.params, name } };
}

// A code whose reason changes what the user should do has its own text.
function failureKey(failure: ConnectFailure): string {
  const reason = failure.params['reason'];
  if (failure.code === 'noexec' && reason === 'notWritable') return 'noexecNotWritable';
  if (failure.code === 'downloadAndUploadFailed' && reason === 'unpublished') return 'downloadAndUploadFailed_unpublished';
  if (failure.code === 'unknown' && (reason === 'sshMissing' || reason === 'noPackage' || reason === 'wslExited')) return `unknown_${reason}`;
  if (failure.code === 'permissionDenied' && typeof failure.params['hop'] === 'string') return 'permissionDenied_hop';
  return failure.code;
}

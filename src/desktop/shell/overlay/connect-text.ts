import { isolated } from '../../../shared/bidi-isolate';
import { failureText } from '../../../shared/connect-failure';
import { CLOCK_SKEW_WARN_MS, CONNECT_STEPS, PASSWORDLESS_NOTICE_CODES, SHARED_HOME_SEPARATOR, type ConnectFailure, type ConnectStep, type ConnectStepEvent, type FolderRepairMode, type HostCardInfo, type HostDevice, type HostNotice, type HostParseRefusal, type PasswordlessFailure, type PasswordlessNoticeCode, type SshFailureCode } from '../../preload/overlay-channels';

// plural: picks the message's plural form for that count
type Translate = (key: string, values?: Record<string, unknown>, plural?: number) => string;

// Failures the host card answers with an install folder field; ~/.damocles itself (homeNotWritable) is made whatever that folder is.
const INSTALL_FOLDER_FAILURES: ReadonlySet<string> = new Set(['noexec', 'lowSpace', 'installFolderInvalid', 'installFolderUnsafe']);

export function needsInstallFolder(failure: ConnectFailure | undefined): boolean {
  return failure !== undefined && INSTALL_FOLDER_FAILURES.has(failure.code) && failure.params['reason'] !== 'homeNotWritable';
}

type Transport = ConnectStepEvent['transport'];

/** The steps an attempt over the transport may show: wsl.exe and an engine's exec need no sign-in, and only a container builds. */
export const connectSteps = (transport: Transport): readonly ConnectStep[] => CONNECT_STEPS.filter((name) => (name !== 'authenticating' || transport === 'ssh') && (name !== 'building' || transport === 'container'));

/** A step's label: a WSL attempt starts its distro and a container attempt attaches where an ssh one connects. */
export function connectStepLabel(step: ConnectStep, transport: Transport, name: string, t: Translate): string {
  if (step !== 'connecting' || transport === 'ssh') return t(`remote.step.${step}`);
  return transport === 'wsl' ? t('remote.step.wslConnecting', { name }) : t('remote.step.attaching');
}

/** A card notice whose action is the passwordless setup, which then holds the host's only setup action. */
export const isPasswordlessNotice = (code: string): code is PasswordlessNoticeCode => (PASSWORDLESS_NOTICE_CODES as readonly string[]).includes(code);

/** A failed passwordless setup's message key: a code whose params change what the user should do has a text for each. */
export function passwordlessFailureKey({ code, params }: PasswordlessFailure): string {
  const { command, owner, hop, cause } = params;
  const key = `remote.passwordless.failure.${code}`;
  if (code === 'unsafeWritable') return `${key}${owner === 'root' ? 'Root' : ''}${command === undefined ? 'Manual' : ''}`;
  if (code === 'verifyUnanswered') return `${key}${hop !== undefined ? 'Hop' : cause !== undefined ? 'Cause' : ''}`;
  return key;
}

/** What kept the setup's check from the host's answer (verifyUnanswered's cause), as the Connect dialog words it; '' for none. */
export function passwordlessCauseText({ params }: PasswordlessFailure, name: string, t: Translate): string {
  const { cause } = params;
  return cause === undefined ? '' : failureText({ code: cause as SshFailureCode, params: {} }, name, t);
}

// A product name, the same in every language.
export const wslVersionName = (version: 1 | 2): string => `WSL ${version}`;

/** A WSL host's address line: its distro when the host's name differs, and its WSL version ("Ubuntu-24.04 · WSL 2"). */
export function distroDetail(name: string, wsl: { readonly distro: string; readonly version: 1 | 2 }): string {
  return [...(name === wsl.distro ? [] : [wsl.distro]), wslVersionName(wsl.version)].join(' · ');
}

export { endProcessesCommand } from '../../../shared/repair-commands';
export { failureEvidence, failureMessage, failureText, pastEvidence } from '../../../shared/connect-failure';

/** A failure whose folder and entry are marked for PathText, so failureText and failureEvidence of it isolate each path. */
export function markedPaths(failure: ConnectFailure): ConnectFailure {
  const marked = (['folder', 'entry'] as const).flatMap((name) => (failure.params[name] === undefined ? [] : [[name, isolated(String(failure.params[name]))] as const]));
  return { ...failure, params: { ...failure.params, ...Object.fromEntries(marked) } };
}

/** The repair a refusal of ~/.damocles needs: read makes it private, write and pending start it fresh. */
export function needsFolderRepair(failure: ConnectFailure | undefined): 'read' | 'write' | 'pending' | undefined {
  if (failure?.code === 'repairPending') return 'pending';
  if (failure?.code !== 'folderNotPrivate') return undefined;
  return failure.params['exposure'] === 'write' ? 'write' : 'read';
}

/** The repair the refusal's button runs: a pending repair runs the write repair again. */
export function folderRepairMode(failure: ConnectFailure | undefined): FolderRepairMode | undefined {
  const needed = needsFolderRepair(failure);
  return needed === undefined || needed === 'read' ? needed : 'write';
}

/** The text of a "+ New host" entry main refused, by its reason; a destination's failed part (host, user, port) has its own. */
export function refusalText(refusal: { readonly refused: string; readonly reason: HostParseRefusal }, t: Translate): string {
  const key = refusal.reason === 'destination' && refusal.refused !== 'destination' ? `destination_${refusal.refused}` : refusal.reason;
  return t(`remote.connect.refusal.${key}`, { option: refusal.refused });
}

// Refusals of text that may still become a command as the user types show only when no card matches it as a search.
const DEFINITE_REFUSALS: ReadonlySet<HostParseRefusal> = new Set(['option', 'fixed', 'value', 'relativePath', 'conflict', 'typography']);

export function isDefiniteRefusal(reason: HostParseRefusal): boolean {
  return DEFINITE_REFUSALS.has(reason);
}

export interface NoticeView {
  readonly key: string;
  readonly text: string;
  // a command the user runs on the host themselves, shown as code
  readonly command?: string;
}

function noticeView(notice: HostNotice, name: string, t: Translate, locale: string): NoticeView {
  if (notice.code === 'sharedHome') {
    const others = String(notice.params.hosts ?? '').split(SHARED_HOME_SEPARATOR);
    return { key: notice.code, text: t('remote.notice.sharedHome', { others: new Intl.ListFormat(locale, { type: 'conjunction' }).format(others), name }, others.length) };
  }
  if (notice.code === 'serverInUse') return { key: notice.code, text: t('remote.notice.serverInUse', { ...notice.params, name }, Number(notice.params.devices)) };
  const text = t(`remote.notice.${notice.code}`, { ...notice.params, name });
  const suggested = notice.params.suggested;
  return notice.code === 'watchLimit' && suggested !== undefined
    ? { key: notice.code, text, command: `sudo sysctl fs.inotify.max_user_watches=${suggested}` }
    : { key: notice.code, text };
}

/** The probe's notices, then the clock skew warning once the handshake measured more than CLOCK_SKEW_WARN_MS. */
export function hostNotices(host: Pick<HostCardInfo, 'name' | 'notices' | 'clockSkewMs'>, t: Translate, locale: string): NoticeView[] {
  const views = host.notices.map((notice) => noticeView(notice, host.name, t, locale));
  const skew = host.clockSkewMs;
  if (skew !== undefined && Math.abs(skew) > CLOCK_SKEW_WARN_MS) {
    const minutes = Math.round(Math.abs(skew) / 60_000);
    views.push({ key: 'clockSkew', text: t(skew > 0 ? 'remote.notice.clockAhead' : 'remote.notice.clockBehind', { name: host.name, minutes }) });
  }
  return views;
}

/** The devices attached to a host besides this one. */
export function otherDeviceCount(devices: readonly HostDevice[] | undefined): number {
  return devices?.filter((device) => !device.self).length ?? 0;
}

/** Attached devices go by different names, so people likely share one server account. */
export function devicesDiffer(devices: readonly HostDevice[] | undefined): boolean {
  return new Set(devices?.map((device) => device.deviceName)).size > 1;
}

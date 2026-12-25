// Make private's stage for a ~/.damocles other accounts could only read (D16): its text with the secret-holding entries and the
// install folder as quoted literals, and its outcome from the status lines it printed. A remote host runs it as stage 0 runs
// stage 1; this computer runs the same text.
import { psQuote, shellQuote } from './quote';
import PRIVATIZE_POSIX from './privatize-posix.sh';
import PRIVATIZE_WINDOWS from './privatize-windows.ps1';
import { damoclesSecretEntries, type SecretEntry, type SecretEntryKind } from '../damocles-secrets';
import { isExposedSecretKind, isSecretEntry, PROVIDER_ID, type ExposedSecret, type ExposedSecretKind } from '../../shared/exposed-secrets';

const PARAMETERS = /# BEGIN PARAMETERS\r?\n[\s\S]*?# END PARAMETERS/;
const UNSAFE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const UNSAFE_ALL = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;
// items a stage names of one secret entry that it deleted or left, then the entry itself for the rest; a test pins
// MAX_NAMED_PER_ENTRY of all four stages
export const MAX_NAMED_PER_ENTRY = 60;
// a parameter holds at most as many characters as probe-parse.ts allows
const MAX_PARAM_CHARS = 4096;
// the deleted items each kind of secret entry yields, and whether they name the entry itself only or also a name directly in it
const SECRETS_OF: Readonly<Record<SecretEntryKind, { readonly secrets: readonly ExposedSecretKind[]; readonly children: boolean }>> = {
  sshKeys: { secrets: ['sshKey'], children: true },
  piAuth: { secrets: ['piAuth', 'signIn', 'apiKey'], children: false },
  mcpOAuth: { secrets: ['mcp'], children: true },
  browserProfile: { secrets: ['browserProfile'], children: false },
  browserProfiles: { secrets: ['browserProfile'], children: true },
  configFile: { secrets: ['configTokens'], children: false },
};

export interface PrivatizeParameters {
  readonly secrets: readonly SecretEntry[];
}

export interface PosixPrivatizeParameters extends PrivatizeParameters {
  // the host's configured install folder, whose <folder>/<user> holds the server whose Node reads pi's auth.json; absent: the
  // default ~/.damocles/server
  readonly installFolder?: string;
}

// The stage reads D_SECRETS as `<kind>:<path>` pairs joined by ';'.
export function secretsParameter(secrets: readonly SecretEntry[]): string {
  for (const { kind, path } of secrets) {
    if (!Object.hasOwn(SECRETS_OF, kind) || !isSecretEntry(path) || /[:;]/.test(path)) throw new RangeError('a secret entry outside the home or holding a separator');
  }
  return secrets.map(({ kind, path }) => `${kind}:${path}`).join(';');
}

function installFolderParameter(folder: string | undefined): string {
  if (folder !== undefined && (folder === '' || UNSAFE.test(folder))) throw new RangeError('an install folder that is empty or holds a control character');
  return folder ?? '';
}

export function withParameters(template: string, block: string): string {
  if (!PARAMETERS.test(template)) throw new Error('the stage template has no parameter block');
  return template.replace(PARAMETERS, () => `# BEGIN PARAMETERS\n${block}\n# END PARAMETERS`);
}

export function buildPosixPrivatize(params: PosixPrivatizeParameters, template: string = PRIVATIZE_POSIX): string {
  return withParameters(template, [
    `D_SECRETS=${shellQuote(secretsParameter(params.secrets))}`,
    `D_INSTALL_FOLDER=${shellQuote(installFolderParameter(params.installFolder))}`,
  ].join('\n'));
}

export function buildWindowsPrivatize(params: PrivatizeParameters, template: string = PRIVATIZE_WINDOWS): string {
  return withParameters(template, `$D_SECRETS = ${psQuote(secretsParameter(params.secrets))}`);
}

// The classification's evidence as folderNotPrivate carries it, which needsFullRepair repeats.
export type HomeEvidence = {
  readonly folder: string;
  readonly exposure: 'read' | 'write';
  readonly entry: string;
  readonly access: 'read' | 'change';
  readonly whoKind: 'user' | 'group' | 'everyone';
  readonly whoName: string;
  readonly acl: 0 | 1;
  readonly sshKeys: number;
};
export type PrivatizeEvidence = HomeEvidence & { readonly exposure: 'write' };

// Why a stage could not do its work when the OS gave no reason, so a view words it; {reason} then holds: leadsToHome, the folder
// ~/.damocles leads to, which holds the home folder; notEntered, the account that owns the folder this user cannot enter;
// stillOpen, nothing (an entry still grants another account); toolMissing, the program the stage needs; script, nothing (the
// stage's own log line says what).
export const FOLDER_CAUSES = ['leadsToHome', 'notEntered', 'stillOpen', 'toolMissing', 'script'] as const;
export type FolderCause = (typeof FOLDER_CAUSES)[number];
export type FolderReason = {
  readonly folder: string;
  // the OS's own text, or what cause says it holds
  readonly reason: string;
  readonly cause?: FolderCause;
};

// needsFullRepair: another account could change something, so the write repair is needed; notMadePrivate: the folder could not
// be made private; notDeleted: it is private, but kept stays in it, whatever run found it exposed; stageFailed: outside the
// protocol, killed, or exited non-zero ({exitCode}). A failure carries the entries the stage deleted before it, and those it could
// not, when there are any.
type Named = { readonly exposed?: readonly ExposedSecret[]; readonly kept?: readonly ExposedSecret[] };
export type PrivatizeOutcome =
  | { readonly ok: true; readonly exposed: readonly ExposedSecret[] }
  | ({ readonly ok: false; readonly code: 'needsFullRepair'; readonly params: PrivatizeEvidence } & Named)
  | ({ readonly ok: false; readonly code: 'notMadePrivate'; readonly params: FolderReason } & Named)
  | { readonly ok: false; readonly code: 'notDeleted'; readonly params: Readonly<Record<string, never>>; readonly exposed: readonly ExposedSecret[]; readonly kept: readonly ExposedSecret[] }
  | ({ readonly ok: false; readonly code: 'stageFailed'; readonly params: { readonly code: 'protocol' | 'killed' } | { readonly code: 'exit'; readonly exitCode: string } } & Named);

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
export const hasOnly = (record: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(record).every((key) => keys.includes(key));
// A bounded text as shown: a control or format character, which a file or account name may hold, becomes U+FFFD.
export const shown = (value: unknown): string | undefined => (typeof value === 'string' && value.length <= MAX_PARAM_CHARS ? value.replace(UNSAFE_ALL, '\uFFFD') : undefined);

function homeEvidenceOf(raw: unknown): HomeEvidence | undefined {
  if (!isRecord(raw) || !hasOnly(raw, ['folder', 'exposure', 'entry', 'access', 'whoKind', 'whoName', 'acl', 'sshKeys'])) return undefined;
  const { exposure, access, whoKind, acl, sshKeys } = raw;
  const [folder, entry, whoName] = [shown(raw['folder']), shown(raw['entry']), shown(raw['whoName'])];
  if (folder === undefined || folder === '' || (exposure !== 'read' && exposure !== 'write') || entry === undefined || whoName === undefined) return undefined;
  if ((access !== 'read' && access !== 'change') || (whoKind !== 'user' && whoKind !== 'group' && whoKind !== 'everyone')) return undefined;
  if ((acl !== 0 && acl !== 1) || typeof sshKeys !== 'number' || !Number.isSafeInteger(sshKeys) || sshKeys < 0) return undefined;
  return { folder, exposure, entry, access, whoKind, whoName, acl, sshKeys };
}

function evidenceOf(raw: unknown): PrivatizeEvidence | undefined {
  const evidence = homeEvidenceOf(raw);
  return evidence?.exposure === 'write' ? { ...evidence, exposure: 'write' } : undefined;
}

// The stages' definitions, which end where their own main part begins, then a main part that only classifies.
const definitions = (template: string): string => template.slice(0, template.indexOf('# BEGIN MAIN'));

/** Make private's own classification of ~/.damocles, printed as one home line and changing nothing; a folder it cannot enter, or whose classification did not finish, gets none. */
export function buildPosixClassify(template: string = PRIVATIZE_POSIX): string {
  return `${definitions(template)}umask 077
PATH=/usr/bin:/bin:/usr/sbin:/sbin:/run/current-system/sw/bin
export PATH
unset TMPDIR CDPATH GREP_OPTIONS POSIXLY_CORRECT CLICOLOR CLICOLOR_FORCE COLORTERM QUOTING_STYLE
ex_tab=$(printf '\\t')
data="$HOME/.damocles"
if [ -n "$(canonical "$data")" ]; then classify_damocles_home "$data" || exit 1; elif [ -e "$data" ]; then exit 1; else exposure=''; fi
if [ -z "$exposure" ]; then say '{"kind":"home"}'; exit 0; fi
say "{\\"kind\\":\\"home\\",\\"params\\":{\\"folder\\":\\"$(json_str "$data")\\",\\"exposure\\":\\"$exposure\\",\\"entry\\":\\"$(json_str "$ev_entry")\\",\\"access\\":\\"$ev_access\\",\\"whoKind\\":\\"$ev_who_kind\\",\\"whoName\\":\\"$(json_str "$ev_who_name")\\",\\"acl\\":$ev_acl,\\"sshKeys\\":$ssh_keys}}"
`;
}

export function buildWindowsClassify(template: string = PRIVATIZE_WINDOWS): string {
  return `${definitions(template)}$ErrorActionPreference = 'Stop'
$data = Join-Path $env:USERPROFILE '.damocles'
$found = $null
if ([IO.Directory]::Exists($data)) { $found = Get-DamoclesExposure $data }
if ($null -eq $found) { Send-DamoclesLine '{"kind":"home"}' } else { Send-DamoclesLine (ConvertTo-Json -Compress -InputObject @{ kind = 'home'; params = $found }) }
`;
}

/** The connect check of ~\.damocles' top folder alone: the classification's line for a private one, and none for any other. */
export function buildWindowsTopCheck(template: string = PRIVATIZE_WINDOWS): string {
  return `${definitions(template)}$ErrorActionPreference = 'Stop'
if (Test-DamoclesFolderPrivate (Join-Path $env:USERPROFILE '.damocles') $true $true) { Send-DamoclesLine '{"kind":"home"}' }
`;
}

/** What the classification found: the evidence, 'private' when no other account can read or change anything, or undefined for a stage that did not say. */
export function classifyOutcome(lines: readonly string[], code: number | null): HomeEvidence | 'private' | undefined {
  if (code !== 0 || lines.length !== 1) return undefined;
  let message: unknown;
  try {
    message = JSON.parse(lines[0]!);
  } catch {
    return undefined;
  }
  if (!isRecord(message) || message['kind'] !== 'home' || !hasOnly(message, ['kind', 'params'])) return undefined;
  return message['params'] === undefined ? 'private' : homeEvidenceOf(message['params']);
}

// Whether a deleted item lies where the stage was sent to look: a secret entry itself, or a name directly in a folder of them,
// of the kinds that entry yields.
function isSent(item: ExposedSecret, secrets: readonly SecretEntry[]): boolean {
  return secrets.some(({ kind, path }) => {
    const { secrets: kinds, children } = SECRETS_OF[kind];
    if (!kinds.includes(item.secret)) return false;
    return item.entry === path || (children && item.entry.startsWith(`${path}/`) && !item.entry.slice(path.length + 1).includes('/'));
  });
}

export function exposedOf(raw: Record<string, unknown>, secrets: readonly SecretEntry[]): ExposedSecret | undefined {
  if (!hasOnly(raw, ['kind', 'secret', 'entry', 'provider'])) return undefined;
  const { secret, provider } = raw;
  const entry = shown(raw['entry']);
  if (!isExposedSecretKind(secret) || !isSecretEntry(entry)) return undefined;
  const named = secret === 'signIn' || secret === 'apiKey';
  if (named !== (provider !== undefined)) return undefined;
  const item: ExposedSecret | undefined = provider === undefined ? { secret, entry } : typeof provider === 'string' && PROVIDER_ID.test(provider) ? { secret, entry, provider } : undefined;
  return item && isSent(item, secrets) ? item : undefined;
}

/**
 * The stage's outcome from its status lines (without their marker) and exit code: the deleted entries once it said privated
 * and exited 0, its own failure, or stageFailed for anything outside the protocol; `secrets`, the entries it was sent. A line
 * it refuses hides no later one, since another account may have named what the line tells.
 */
export function privatizeOutcome(lines: readonly string[], code: number | null, secrets: readonly SecretEntry[] = damoclesSecretEntries()): PrivatizeOutcome {
  const exposed: ExposedSecret[] = [];
  const kept: ExposedSecret[] = [];
  let refused = false;
  const named = (): Named => ({ ...(exposed.length > 0 ? { exposed } : {}), ...(kept.length > 0 ? { kept } : {}) });
  const stageFailed = (): PrivatizeOutcome => {
    if (refused) return { ok: false, code: 'stageFailed', params: { code: 'protocol' }, ...named() };
    return { ok: false, code: 'stageFailed', params: code === null ? { code: 'killed' } : { code: 'exit', exitCode: String(code) }, ...named() };
  };
  for (const line of lines) {
    const message = recordOf(line);
    switch (message?.['kind']) {
      case 'privated':
        refused ||= kept.length > 0;
        return code === 0 && !refused ? { ok: true, exposed } : stageFailed();
      case 'exposed':
      case 'kept': {
        const item = exposedOf(message, secrets);
        if (item) addSecret(message['kind'] === 'kept' ? kept : exposed, item);
        else refused = true;
        break;
      }
      case 'fail': {
        const [failed, params] = [message['code'], message['params']];
        if (failed === 'notDeleted' && kept.length > 0 && isRecord(params) && hasOnly(params, [])) return { ok: false, code: failed, params: {}, exposed, kept };
        const failure = failureOf(failed, params);
        if (failure) return { ok: false, ...failure, ...named() };
        refused = true;
        break;
      }
      default:
        refused = true;
    }
  }
  return stageFailed();
}

type StageFailure = { readonly code: 'needsFullRepair'; readonly params: PrivatizeEvidence } | { readonly code: 'notMadePrivate'; readonly params: FolderReason };

function failureOf(code: unknown, params: unknown): StageFailure | undefined {
  if (code === 'needsFullRepair') {
    const evidence = evidenceOf(params);
    return evidence && { code, params: evidence };
  }
  if (code !== 'notMadePrivate' || !isRecord(params)) return undefined;
  const reason = folderReasonOf(params);
  return reason && hasOnly(params, ['folder', 'reason', 'cause']) ? { code, params: reason } : undefined;
}

/** A status line's object; undefined for a line that is none. */
export function recordOf(line: string): Record<string, unknown> | undefined {
  try {
    const message: unknown = JSON.parse(line);
    return isRecord(message) ? message : undefined;
  } catch {
    return undefined;
  }
}

/** The folder and why the stage could not do its work there, of a failure's params; undefined for one outside the protocol. */
export function folderReasonOf(params: Readonly<Record<string, unknown>>): FolderReason | undefined {
  const [folder, reason] = [shown(params['folder']), shown(params['reason'])];
  if (folder === undefined || folder === '' || reason === undefined) return undefined;
  if (params['cause'] === undefined) return { folder, reason };
  const cause = FOLDER_CAUSES.find((name) => name === params['cause']);
  return cause && { folder, reason, cause };
}

/** Adds an item unless the list names it already: two entries may read the same once their names are shown. */
export function addSecret(items: ExposedSecret[], item: ExposedSecret): void {
  if (!items.some(({ secret, entry, provider }) => secret === item.secret && entry === item.entry && provider === item.provider)) items.push(item);
}

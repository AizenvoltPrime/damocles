// This computer's ~/.damocles in the VS Code extension (D15): the launch check's warning, the two repairs and their results as
// VS Code notifications, and the lists behind Show Details as plain text in the Damocles output channel. The desktop app's banner
// shows the same findings.
import * as vscode from 'vscode';
import { carryRepair, checkDamoclesHome, damoclesSshKeyFiles, homeIsRepaired, privatizeHome, quarantineHome, toldSoFar, type HomeEvidence, type HomeFinding, type PrivatizeOutcome, type RepairEvidence, type RepairHistory, type RepairOutcome } from '../core/private-home';
import { DAMOCLES_HOME_DIR } from '../core/paths';
import { log, showLog } from '../core/logger';
import { apiKeyConsole, isGitHubSignIn, providerName, signInsFirst, type ExposedSecret } from '../shared/exposed-secrets';
import { causeToFix, endProcessesCommand, isWindowsPath, privateFolderCommands, reasonInSentence, reviewedWorktreeCommand } from '../shared/repair-commands';

/** Workspace state: the fresh start this window's user confirmed, a FreshStartRequest, which its reload runs. */
export const FRESH_START_KEY = 'damocles.privateHome.freshStart';
// at: when it was confirmed, in epoch ms; the rest is what the window knew of the folder, which no later run finds again
type FreshStartRequest = { readonly at: number } & Pick<RepairHistory, 'evidence' | 'heldOpen'>;
// a reload follows the confirmation at once; an older request is of a window that never came back then
const FRESH_START_TTL_MS = 5 * 60_000;

export interface PrivateHomeDeps {
  readonly state: Pick<vscode.Memento, 'get' | 'update'>;
  readonly folder?: string;
  readonly platform?: NodeJS.Platform;
  readonly check?: () => Promise<HomeFinding | undefined>;
  readonly isRepaired?: () => Promise<boolean>;
  readonly privatize?: () => Promise<PrivatizeOutcome>;
  readonly quarantine?: () => Promise<RepairOutcome>;
  // the names of Damocles' SSH private keys in the folder
  readonly sshKeys?: () => Promise<readonly string[]>;
  readonly now?: () => number;
}

type FreshStart = RepairOutcome | 'repaired' | { readonly ok: false; readonly code: 'threw'; readonly params: { readonly reason: string } };
type Evidence = Pick<HomeEvidence, 'entry' | 'access' | 'whoKind' | 'whoName' | 'acl'> | RepairEvidence;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const joined = (...parts: ReadonlyArray<string | undefined>): string => parts.filter((part) => part !== undefined && part !== '').join(' ');
const holdsSshKey = (secrets: readonly ExposedSecret[]): boolean => secrets.some((item) => item.secret === 'sshKey');
const evidenceOf = ({ entry, access, whoKind, whoName, acl }: Evidence): RepairHistory => ({ evidence: { entry, access, whoKind, whoName, acl } });

function evidenceText(evidence: Evidence, past: boolean): string {
  const { entry, access, whoKind, whoName, acl } = evidence;
  const who = whoKind === 'everyone'
    ? vscode.l10n.t('every account')
    : whoKind === 'group'
      ? (acl === 1 ? vscode.l10n.t('group {0} (ACL)', whoName) : vscode.l10n.t('group {0}', whoName))
      : (acl === 1 ? vscode.l10n.t('user {0} (ACL)', whoName) : vscode.l10n.t('user {0}', whoName));
  if (access === 'change') return past ? vscode.l10n.t('Cause: {0} could be changed by {1}.', entry, who) : vscode.l10n.t('Cause: {0} can be changed by {1}.', entry, who);
  return past ? vscode.l10n.t('Cause: {0} could be read by {1}.', entry, who) : vscode.l10n.t('Cause: {0} can be read by {1}.', entry, who);
}

// The stage's failure inside its sentence, which ends with its own full stop.
function reasonText(code: string, params: Readonly<Record<string, string | number>>): string {
  const hosts = String(params['hosts'] ?? '').split(' ').filter((host) => host !== '').map((host) => (host === '?' ? vscode.l10n.t('another machine') : host)).join(', ');
  switch (code) {
    case 'stillRunning': return vscode.l10n.t('Damocles servers still run here ({0})', String(params['pids'] ?? '').split(' ').join(', '));
    case 'otherMachines': return vscode.l10n.t('Damocles still runs from this folder on {0}', hosts);
    case 'daemonRunning': return vscode.l10n.t('a Damocles server started again meanwhile');
    case 'installInProgress': return vscode.l10n.t('a Damocles server is being installed here');
    case 'stageFailed':
      switch (params['code']) {
        case 'exit': return vscode.l10n.t('its script exited with code {0}', String(params['exitCode'] ?? ''));
        case 'killed': return vscode.l10n.t('it ended before its script did');
        case 'runKey': return vscode.l10n.t('its script could not read this computer\'s id');
        case 'userName': return vscode.l10n.t('your account reported no user name');
        default: return vscode.l10n.t('its script answered in a way Damocles does not read');
      }
    default: return folderReason(params);
  }
}

// What stopped a stage in the folder: a cause of its own (privatize.ts FolderCause), or the operating system's text as it is.
function folderReason(params: Readonly<Record<string, string | number>>): string {
  const reason = reasonInSentence(params['reason'], '?');
  switch (params['cause']) {
    case 'leadsToHome': return vscode.l10n.t('the folder leads to {0}, which holds your home folder', reason);
    case 'notEntered': return vscode.l10n.t('the folder belongs to {0}, and you cannot open it', reason);
    case 'stillOpen': return vscode.l10n.t('the folder is still open to other accounts, as on a drive that keeps no permissions');
    case 'toolMissing': return vscode.l10n.t('the program {0} is not installed', reason);
    case 'script': return vscode.l10n.t('a step of its script failed; the Damocles output has the details');
    default: return reasonInSentence(params['reason'], vscode.l10n.t('the operating system gave no reason'));
  }
}

// What the user does about a cause no change of the folder's permissions lifts.
function fixText(cause: unknown): string | undefined {
  switch (causeToFix(cause)) {
    case 'leadsToHome': return vscode.l10n.t('Make it a folder of its own, then try again.');
    case 'notEntered': return vscode.l10n.t('Ask an administrator to make you its owner, then try again.');
    case 'toolMissing': return vscode.l10n.t('Install the findutils package, then try again.');
    case undefined: return undefined;
  }
}

// One line per secret-holding entry with its next step, in signInsFirst's order, the MCP authorizations as one: after read deleted
// them (kept: once it can), or what write's old folder still holds. A config file is listed apart, by its path.
function secretLines(secrets: readonly ExposedSecret[], moved: boolean, kept = false): string[] {
  const seenMcp = secrets.findIndex((item) => item.secret === 'mcp');
  return signInsFirst(secrets.filter((item, index) => item.secret !== 'mcp' || index === seenMcp)).map((item) => {
    const provider = item.provider === undefined ? '' : providerName(item.provider);
    const place = `${moved ? '.damocles' : '~/.damocles'}/${item.entry}`;
    switch (item.secret) {
      case 'configTokens': return `${place}: ${moved ? vscode.l10n.t('If you typed tokens or keys into this file, revoke them where they were issued. It moved with the old folder, so set up what it held again with new ones.') : vscode.l10n.t('If you typed tokens or keys into this file, revoke them where they were issued and put new ones in. Damocles kept the file.')}`;
      case 'sshKey': return `${vscode.l10n.t('SSH key {0}', place)}: ${kept ? vscode.l10n.t('The Damocles desktop app lists the hosts that trust it once it is deleted.') : vscode.l10n.t('The Damocles desktop app replaces it on the hosts that trust it when you next open it.')}`;
      case 'signIn': {
        const revoke = (): string => (isGitHubSignIn(item.provider) ? vscode.l10n.t('Revoke it in GitHub under Settings, Applications, then sign in again.') : vscode.l10n.t('Revoke it at {0}, then sign in again.', provider));
        return `${vscode.l10n.t('{0} sign-in', provider)}: ${moved ? revoke() : vscode.l10n.t('Sign in to {0} again and revoke the old sign-in there.', provider)}`;
      }
      case 'apiKey': {
        const console = apiKeyConsole(item.provider);
        return `${vscode.l10n.t('{0} API key', provider)}: ${console !== undefined ? vscode.l10n.t('Revoke it in the {0}, then add a new one in Damocles.', console) : vscode.l10n.t('Revoke it at {0}, then add a new one in Damocles.', provider)}`;
      }
      case 'piAuth': return `${vscode.l10n.t('The agent\'s sign-ins and API keys')}: ${moved ? vscode.l10n.t('Revoke them at each provider the agent used, then sign in again.') : vscode.l10n.t('Sign in again to each provider the agent used, and revoke the old sign-ins and keys there.')}`;
      case 'mcp': return `${vscode.l10n.t('MCP authorizations')}: ${moved ? vscode.l10n.t('Revoke them in each MCP server\'s settings, then authorize each MCP server again.') : vscode.l10n.t('Authorize each MCP server again.')}`;
      case 'browserProfile': {
        const profile = item.entry.startsWith('browser-profiles/') ? item.entry.slice('browser-profiles/'.length) : undefined;
        return `${profile === undefined ? vscode.l10n.t('The agent\'s browser profile') : vscode.l10n.t('The agent\'s browser profile for {0}', profile)}: ${moved ? vscode.l10n.t('Sign out the sessions of sites the agent\'s browser used, then sign in again.') : vscode.l10n.t('Sign in again on sites the agent\'s browser used, and sign out other sessions there.')}`;
      }
    }
  });
}

const isConfigFile = (item: ExposedSecret): boolean => item.secret === 'configTokens';
const deletedOf = (secrets: readonly ExposedSecret[]): readonly ExposedSecret[] => secrets.filter((item) => !isConfigFile(item));

type Worktree = NonNullable<RepairOutcome['worktrees']>[number];
function worktreeLines(worktrees: readonly Worktree[], more: number): string[] {
  if (worktrees.length === 0 && more === 0) return [];
  const cause = (worktree: Worktree): string => {
    if (worktree.state === 'reconnected') return vscode.l10n.t('Reconnected to its project, with its branch and unsaved work.');
    const shell = isWindowsPath(worktree.to) ? 'PowerShell' : vscode.l10n.t('a terminal');
    switch (worktree.cause) {
      case 'changed': return vscode.l10n.t('Locked for review: its .git file names another record. Damocles pointed the project\'s record at the new place and changed nothing in the folder. Check its files, then run this in {0}, which first gives it a .git file that names its own record:', shell);
      case 'foreign': return vscode.l10n.t('Locked for review: the folder, a folder above it or an entry in it belongs to another account or can be changed by one, so the project\'s record still names the old place. Run no git command in it; copy only what you checked.');
      case 'ambiguous': return vscode.l10n.t('Locked for review: more than one of your projects\' records names it. Check which project it belongs to and its files, then run this in {0} for that project:', shell);
      case 'failed': return vscode.l10n.t('Locked for review: the repair ended before it pointed the project\'s record at the new place. Check its files, then run this in {0}:', shell);
      case 'unlocked': return vscode.l10n.t('Another account owns the record of it in its project, so Damocles changed nothing there, and git may drop that record. Copy only what you checked.');
      case 'gone': return vscode.l10n.t('Damocles found no record of it in your projects: the project was deleted. Its files are in the moved folder: copy what you need.');
    }
  };
  return [
    vscode.l10n.t('Git worktrees that moved with the old folder:'),
    vscode.l10n.t('Another account could have changed their files: check them before you run, build or merge anything.'),
    ...worktrees.flatMap((worktree) => {
      const command = reviewedWorktreeCommand(worktree);
      const of = [worktree.project, worktree.branch].filter((part) => part !== undefined).join(' ');
      return [`- ${worktree.to}${of === '' ? '' : ` (${of})`}: ${cause(worktree)}`, ...(command !== undefined ? [`  ${command}`] : [])];
    }),
    ...(more > 0 ? [vscode.l10n.t('{0} more moved too. Run git worktree list in your projects: those marked locked wait for your review.', String(more))] : []),
    vscode.l10n.t('A folder of this window that lies in one of them is in its new place.'),
  ];
}

// what a person reads of one list; the output channel holds the repair's own line for each of the rest
const MAX_LISTED = 60;
function list(heading: string, lines: readonly string[]): string[] {
  const unlisted = lines.length - MAX_LISTED;
  if (lines.length === 0) return [];
  return [heading, ...lines.slice(0, MAX_LISTED).map((line) => `- ${line}`), ...(unlisted > 0 ? [`- ${vscode.l10n.t('and {0} more', String(unlisted))}`] : [])];
}
const writeDetails = (lines: readonly string[]): void => {
  for (const line of lines) log(line);
};

export class PrivateHomeNotice {
  private readonly deps: Required<Omit<PrivateHomeDeps, 'folder'>> & { readonly folder: string };
  // what the repairs of this window did until now, which every result tells whole; a reload keeps FreshStartRequest's part of it
  private history: RepairHistory = {};

  constructor(deps: PrivateHomeDeps) {
    const home = { folder: deps.folder ?? DAMOCLES_HOME_DIR, log: (line: string) => log(line) };
    this.deps = {
      platform: process.platform,
      check: () => checkDamoclesHome(home),
      isRepaired: () => homeIsRepaired(home),
      privatize: () => privatizeHome(home),
      quarantine: () => quarantineHome(home),
      sshKeys: () => damoclesSshKeyFiles(home.folder),
      now: Date.now,
      ...deps,
      folder: home.folder,
    };
  }

  /**
   * The fresh start this window's user confirmed before the reload, run before activation opens anything in ~/.damocles: on
   * Windows a file this extension host held open would stop the move. Activation goes on whatever its outcome, which show()
   * tells; undefined without a request.
   */
  async runRequested(): Promise<FreshStart | undefined> {
    const { state, now } = this.deps;
    const asked = state.get<FreshStartRequest>(FRESH_START_KEY);
    if (asked === undefined) return undefined;
    // taken before it runs, so an extension host that dies meanwhile never runs it again by itself; one that cannot be taken never runs
    try {
      await state.update(FRESH_START_KEY, undefined);
    } catch (err) {
      log(`[home] the confirmed fresh start did not run: its request could not be cleared: ${errorText(err)}`);
      return undefined;
    }
    const { at, ...known } = asked;
    if (typeof at !== 'number' || now() - at > FRESH_START_TTL_MS || now() < at) return undefined;
    this.history = known;
    return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Starting Damocles fresh...') }, async () => {
      try {
        // another window or the desktop app may have started it fresh since
        return (await this.deps.isRepaired()) ? 'repaired' as const : await this.deps.quarantine();
      } catch (err) {
        log(`[home] the repair did not run: ${errorText(err)}`);
        return { ok: false as const, code: 'threw' as const, params: { reason: errorText(err) } };
      }
    });
  }

  /** The launch check's warning, and the result of the fresh start this activation ran, whose new folder may not be private. */
  async show(fresh: FreshStart | undefined): Promise<void> {
    const isFresh = typeof fresh === 'object' && (fresh.ok || ('quarantine' in fresh && fresh.quarantine !== undefined));
    await Promise.all([fresh !== undefined ? this.freshStarted(fresh) : undefined, fresh === undefined || isFresh ? this.warn() : undefined]);
  }

  private async warn(): Promise<void> {
    const found = await this.deps.check();
    if (found?.kind === 'open' && found.exposure === 'read') return this.readFound(found.evidence);
    if (found) return this.writeFound(found.kind === 'pending' ? found : { kind: 'open', evidence: found.evidence });
  }

  private async readFound(evidence: Evidence | undefined): Promise<void> {
    const make = vscode.l10n.t('Make Private');
    const message = joined(vscode.l10n.t('Other accounts on this computer can read {0}, where Damocles keeps sign-ins and keys.', this.deps.folder), evidence && evidenceText(evidence, false));
    if ((await vscode.window.showWarningMessage(message, make, vscode.l10n.t('Not Now'))) === make) await this.makePrivate();
  }

  private async makePrivate(): Promise<void> {
    const { folder, platform } = this.deps;
    for (;;) {
      const outcome = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Making {0} private...', folder) }, () => this.deps.privatize()).then((ended) => ended, (err: unknown) => {
        log(`[home] the repair did not run: ${errorText(err)}`);
        return { ok: false as const, code: 'threw' as const, params: { reason: errorText(err) } };
      });
      this.history = carryRepair(this.history, outcome);
      if (!outcome.ok && outcome.code === 'needsFullRepair') return this.writeFound({ kind: 'open', evidence: outcome.params });
      const { exposed = [], kept = [] } = this.history;
      const [deleted, configFiles] = [deletedOf(exposed), exposed.filter(isConfigFile)];
      const details = vscode.l10n.t('Show Details');
      writeDetails([
        ...list(vscode.l10n.t('Not deleted yet:'), secretLines(kept, false, true)),
        ...list(vscode.l10n.t('Deleted because other accounts could read them:'), secretLines(deleted, false)),
        ...list(vscode.l10n.t('Config files other accounts could read:'), secretLines(configFiles, false)),
      ]);
      const sshKeys = holdsSshKey(deleted) ? vscode.l10n.t('The Damocles desktop app lists the hosts that still trust the deleted SSH keys and replaces the keys there when you next open it.') : undefined;
      const config = configFiles.length > 0 ? vscode.l10n.t('Other accounts could also read config files you may have typed tokens into; Show Details names them.') : undefined;
      if (outcome.ok) {
        const count = secretLines(deleted, false).length;
        if (count === 0 && config === undefined) {
          void vscode.window.showInformationMessage(vscode.l10n.t('{0} is private now. No sign-ins or keys were readable.', folder));
          return;
        }
        const done = count === 0
          ? vscode.l10n.t('{0} is private now.', folder)
          : count === 1
            ? vscode.l10n.t('{0} is private now. Damocles deleted 1 sign-in or key other accounts could read; Show Details says what to do about it.', folder)
            : vscode.l10n.t('{0} is private now. Damocles deleted {1} sign-ins and keys other accounts could read; Show Details says what to do for each.', folder, String(count));
        const files = count === 0 ? vscode.l10n.t('Other accounts could read config files you may have typed tokens into; Show Details names them.') : config;
        if ((await vscode.window.showInformationMessage(joined(done, files, sshKeys), details)) === details) showLog();
        return;
      }
      const again = vscode.l10n.t('Try Again');
      if (outcome.code === 'notDeleted') {
        const stays = vscode.l10n.t('{0} is private now, but Damocles could not delete everything other accounts could read. Close the agent\'s browser and other programs that have it open, then try again.', folder);
        const answer = await vscode.window.showErrorMessage(joined(stays, config, sshKeys), again, details);
        if (answer === details) showLog();
        if (answer !== again) return;
        continue;
      }
      const reason = reasonText(outcome.code, outcome.params);
      const { cause } = outcome.params as { readonly cause?: string };
      const fix = fixText(cause);
      const commands = privateFolderCommands(folder, platform, cause);
      const message = fix !== undefined
        ? joined(vscode.l10n.t('Damocles could not make {0} private: {1}.', folder, reason), fix)
        : commands.length === 0
          // Windows has no command: only the repair's own pass closes the folder there
          ? vscode.l10n.t('Damocles could not make {0} private: {1}. Try Again closes each entry of it that another account can reach.', folder, reason)
          : commands.length > 1
            ? vscode.l10n.t('Damocles could not make {0} private: {1}. Run {2}, then {3} in a terminal, then try again.', folder, reason, commands[0]!, commands[1]!)
            : vscode.l10n.t('Damocles could not make {0} private: {1}. Run {2} in a terminal, then try again.', folder, reason, commands[0]!);
      const copy = vscode.l10n.t('Copy Command');
      const chosen = await vscode.window.showErrorMessage(joined(message, config, sshKeys), again, ...(commands.length > 0 ? [copy] : []), ...(exposed.length > 0 || kept.length > 0 ? [details] : []));
      if (chosen === copy) await vscode.env.clipboard.writeText(commands.join('\n'));
      else if (chosen === details) showLog();
      if (chosen !== again) return;
    }
  }

  private async writeFound(found: { readonly kind: 'open'; readonly evidence?: Evidence | undefined } | { readonly kind: 'pending'; readonly hosts: readonly string[] }): Promise<void> {
    const { folder } = this.deps;
    if (found.kind === 'open' && found.evidence) this.history = carryRepair(this.history, evidenceOf(found.evidence));
    const start = vscode.l10n.t('Make Private and Start Fresh...');
    const message = found.kind === 'open'
      ? joined(vscode.l10n.t('Another account on this computer can change files in {0}, so Damocles\' settings, extensions and keys may have been changed.', folder), found.evidence && evidenceText(found.evidence, false))
      : found.hosts.length === 0
        ? vscode.l10n.t('A repair of {0} is still needed. Make Private and Start Fresh does it.', folder)
        : vscode.l10n.t('A repair of {0} is not finished: Damocles still ran from it on {1}. Stop Damocles there, then run it again here.', folder, found.hosts.join(', '));
    // Show Details on the confirmation comes back to this warning, which VS Code has closed
    while ((await vscode.window.showWarningMessage(message, start, vscode.l10n.t('Not Now'))) === start) {
      const answer = await this.confirm();
      if (answer === 'cancel') return;
      if (answer === 'start') return this.requestFreshStart();
      const keys = await this.deps.sshKeys();
      writeDetails([message, this.movesText(), ...list(vscode.l10n.t('Damocles\' SSH keys move with it. The Damocles desktop app lists the hosts that still trust them and replaces the keys there when you next open it.'), keys.map((name) => `~/.damocles/ssh/${name}`))]);
      showLog();
    }
  }

  private movesText(): string {
    const { folder } = this.deps;
    return joined(
      vscode.l10n.t('{0} moves to {1}, kept private for your review.', folder, `${folder}-quarantine-${vscode.l10n.t('<time>')}`),
      vscode.l10n.t('Chats\' git worktrees move too, with their unsaved work: Damocles reconnects them to their projects, and Show Details lists each afterwards.'),
    );
  }

  /**
   * VS Code 1.150 focuses the first item that is no close affordance, in its own and in the system's dialog, wherever the close
   * affordance stands, so Show Details comes first: Enter alone never starts fresh.
   */
  private async confirm(): Promise<'details' | 'start' | 'cancel'> {
    const details = { title: vscode.l10n.t('Show Details') };
    const start = { title: vscode.l10n.t('Stop and Start Fresh') };
    const detail = joined(
      vscode.l10n.t('Damocles restarts and running chats stop.'),
      vscode.l10n.t('This window reloads.'),
      this.movesText(),
      vscode.l10n.t('SSH keys, sign-ins, MCP authorizations, settings, chats and memories start over.'),
      (await this.deps.sshKeys()).length > 0 ? vscode.l10n.t('Damocles\' SSH keys move with it. The Damocles desktop app lists the hosts that still trust them and replaces the keys there when you next open it.') : undefined,
      vscode.l10n.t('Close other Damocles windows first.'),
    );
    const chosen = await vscode.window.showWarningMessage<vscode.MessageItem>(vscode.l10n.t('Make {0} private and start fresh?', this.deps.folder), { modal: true, detail }, details, start, { title: vscode.l10n.t('Cancel'), isCloseAffordance: true });
    return chosen === details ? 'details' : chosen === start ? 'start' : 'cancel';
  }

  // The reload ends everything this window holds open in the folder; its activation then runs the repair first (runRequested).
  private async requestFreshStart(): Promise<void> {
    const { evidence, heldOpen } = this.history;
    const request: FreshStartRequest = { at: this.deps.now(), ...(evidence !== undefined ? { evidence } : {}), ...(heldOpen ? { heldOpen } : {}) };
    await this.deps.state.update(FRESH_START_KEY, request);
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  private async freshStarted(outcome: FreshStart): Promise<void> {
    const { folder, platform } = this.deps;
    if (outcome === 'repaired' || ('already' in outcome && outcome.already)) {
      void vscode.window.showInformationMessage(vscode.l10n.t('{0} is private already: another Damocles window repaired it.', folder));
      return;
    }
    this.history = carryRepair(this.history, outcome);
    const told = toldSoFar(this.history);
    const { quarantine, left = [] } = told;
    // another account may still change the old folder's permissions (Windows), so no text calls that folder private
    const heldOpen = quarantine !== undefined && told.heldOpen ? vscode.l10n.t('Another account may still change the old folder\'s permissions until it signs out or Windows restarts. Restart Windows, then check them before you use anything in that folder.') : undefined;
    if (quarantine !== undefined) {
      writeDetails([
        ...(heldOpen !== undefined ? [vscode.l10n.t('The old folder, kept for your review: {0}', quarantine), heldOpen] : [vscode.l10n.t('The old folder, kept private for your review: {0}', quarantine)]),
        ...(told.evidence !== undefined ? [evidenceText(told.evidence, true)] : []),
        ...list(vscode.l10n.t('Revoke these sign-ins and keys left in the old folder:'), secretLines(deletedOf(left), true)),
        ...list(vscode.l10n.t('Config files in the old folder:'), secretLines(left.filter(isConfigFile), true)),
        ...worktreeLines(told.worktrees ?? [], told.moreWorktrees ?? 0),
      ]);
    }
    const copyPath = vscode.l10n.t('Copy Path');
    const details = vscode.l10n.t('Show Details');
    const sshKeys = holdsSshKey(left) ? vscode.l10n.t('The Damocles desktop app lists the hosts that still trust the moved SSH keys and replaces the keys there when you next open it.') : undefined;
    const followUp = async (chosen: string | undefined): Promise<void> => {
      if (chosen === copyPath && quarantine !== undefined) await vscode.env.clipboard.writeText(quarantine);
      else if (chosen === details) showLog();
    };
    if (outcome.ok) {
      const done = quarantine === undefined ? vscode.l10n.t('Damocles started fresh.') : vscode.l10n.t('Damocles started fresh. The old folder is in {0}.', quarantine);
      return followUp(await vscode.window.showInformationMessage(joined(done, heldOpen, sshKeys), ...(quarantine === undefined ? [] : [copyPath, details])));
    }
    const failed = vscode.l10n.t('Damocles could not start fresh: {0}.', reasonText(outcome.code, outcome.params));
    if (quarantine !== undefined) return followUp(await vscode.window.showErrorMessage(joined(failed, vscode.l10n.t('The old folder had already moved to {0}, so Damocles runs from a fresh one.', quarantine), heldOpen, sshKeys), copyPath, details));
    const again = vscode.l10n.t('Try Again');
    const showLogs = vscode.l10n.t('Show Log');
    const chosen = await vscode.window.showErrorMessage(joined(failed, vscode.l10n.t('Nothing was moved.'), hintText(outcome.code, outcome.params, platform, told.heldOpen === true)), again, showLogs);
    if (chosen === again) await this.requestFreshStart();
    else if (chosen === showLogs) showLog();
  }
}

// held: another account may still change the folder's permissions (Windows), so no hint says it is private
function hintText(code: string, params: Readonly<Record<string, string | number>>, platform: NodeJS.Platform, held: boolean): string | undefined {
  if (code === 'stillRunning') return vscode.l10n.t('Run {0} in a terminal, then try again. A process that stays needs a restart of the computer.', endProcessesCommand(params['os'], String(params['pids'] ?? '').split(' '), true));
  const fix = code === 'notMadePrivate' ? fixText(params['cause']) : undefined;
  if (fix !== undefined) return fix;
  if (held) return vscode.l10n.t('Another account may still change the folder\'s permissions until it signs out or Windows restarts; then try again.');
  if (code === 'otherMachines') return vscode.l10n.t('The folder is private now. Stop Damocles there, then try again.');
  if (code !== 'quarantineFailed') return undefined;
  return platform === 'win32'
    ? vscode.l10n.t('The folder is private now. An open terminal, editor or program in it stops the move: close them and other Damocles and VS Code windows, then try again.')
    : vscode.l10n.t('The folder is private now.');
}

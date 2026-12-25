import type { ElectronApplication, Locator, Page, TestInfo } from '@playwright/test';
import { FOLDER_REPAIR_STEPS, OVERLAY_CHANNELS, type ConnectFailure, type ConnectStepEvent, type FolderRepairMode, type FolderRepairRun, type HostCardInfo, type HostOperations, type KeyReplacementBatch, type KeyReplacementRow, type PasswordlessRun, type RemovalInfo } from '../../../src/desktop/preload/overlay-channels';
import { activeChat, expect, test, type DesktopFixtures } from '../support/fixtures';
import { writeUserSettings, type HermeticHome } from '../support/hermetic';
import { readyOverlay } from '../support/overlay';
import { answerOverlayCall, holdMainPushes, holdOverlayCall, lastRequest, toOverlay } from '../support/overlay-standins';
import { seedMarkedHosts } from '../support/private-home';
import { allowDesignWidths, saveScreenshot, settled, showShellTheme, showTheme, THEMES, windowShot, type Theme } from '../support/screenshots';
import { setContentSize } from '../support/settings';
import { shellPage } from '../support/shell';
import { clickMenu, promptReady } from '../support/ui';

// Visual parity captures of S7, S8, S9, S11, S12, S13, S15, S17 and S18 at the design's 768 and 1280 px in Dark and Light, and in
// Greek at 768 px. Each state is the design's own sample, delivered to the overlay page as main sends it.

interface Shots {
  readonly language: 'en' | 'el';
  readonly sizes: ReadonlyArray<readonly [width: number, theme: Theme]>;
}
const RUNS: readonly Shots[] = [
  { language: 'en', sizes: [768, 1280].flatMap((width) => THEMES.map((theme) => [width, theme] as const)) },
  { language: 'el', sizes: [[768, 'dark']] },
];

const HELD = [OVERLAY_CHANNELS.connectHosts, OVERLAY_CHANNELS.connectDistros, OVERLAY_CHANNELS.connectStep, OVERLAY_CHANNELS.hostsOperationsChanged, OVERLAY_CHANNELS.replaceKeysState];
const BASE = { kind: 'ssh', connection: 'connected', signInNeeded: false, recentFolders: [], projectFolders: [], notices: [], allowBypass: false, passwordless: false, keyInstalledByDamocles: false, lingerEnabledByDamocles: false } as const;
const DEV_BOX: HostCardInfo = { ...BASE, hostId: 'dev', name: 'dev-box', destinationLabel: 'dev@10.0.4.12' };
const BUILD_01: HostCardInfo = { ...BASE, hostId: 'b1', name: 'build-01', destinationLabel: 'ci@build-01.lan' };
const BUILD_02: HostCardInfo = { ...BASE, hostId: 'b2', name: 'build-02', destinationLabel: 'ci@build-02.lan' };
const AUTHORIZED_KEYS = '/home/dev/.ssh/authorized_keys';
const FOLDER = '/home/ci/.damocles';
const QUARANTINE = '/home/ci/.damocles-quarantine-20260714-143207';
const RUNNING_WORK: RemovalInfo['runs'] = [
  { kind: 'chat', id: 'c1', title: 'Fix the flaky login test', state: 'running' },
  { kind: 'terminal', id: 't1', title: 'npm run dev', state: 'background' },
];

test.setTimeout(900_000);

interface Stage {
  readonly app: ElectronApplication;
  readonly overlay: Page;
  readonly dialog: Locator;
  readonly card: Locator;
  /** Saves `target` at each size and theme of the run, `show` scrolled into view. */
  shoot(name: string, target: Locator, show?: Locator): Promise<void>;
  openConnect(host: HostCardInfo): Promise<void>;
  openCard(host: HostCardInfo): Promise<void>;
  host(host: HostCardInfo): Promise<void>;
  operations(hostId: string, operations: Omit<HostOperations, 'hostId' | 'revision'>): Promise<void>;
  close(): Promise<void>;
}

async function openStage(home: HermeticHome, launch: DesktopFixtures['launch'], testInfo: TestInfo, shots: Shots): Promise<Stage> {
  if (shots.language === 'el') writeUserSettings(home, { 'damocles.desktop.language': 'el' });
  const { app } = await launch({ env: { DAMOCLES_E2E_HOOKS: '1' } });
  await expect((await activeChat(app)).locator('textarea').first()).toBeVisible();
  const overlay = await readyOverlay(app);
  await allowDesignWidths(app);
  await holdMainPushes(app, HELD);
  await answerOverlayCall(app, OVERLAY_CHANNELS.hostsRuns, []);
  const dialog = overlay.getByTestId('connect-dialog');
  const card = overlay.getByTestId('host-card');
  let revision = 0;
  const showHost = (host: HostCardInfo): Promise<void> => toOverlay(app, OVERLAY_CHANNELS.connectHosts, [host]);
  const openConnect = async (host: HostCardInfo): Promise<void> => {
    await clickMenu(app, 'damocles.remote.connectToHost');
    await expect(dialog).toBeVisible();
    await showHost(host);
    await expect(dialog.locator(`[data-host-id="${host.hostId}"]`)).toBeVisible();
  };
  return {
    app, overlay, dialog, card, openConnect,
    host: showHost,
    async shoot(name, target, show) {
      for (const [width, theme] of shots.sizes) {
        await setContentSize(app, width, 900);
        await showShellTheme(app, theme);
        await show?.evaluate((element) => element.scrollIntoView({ block: 'nearest' }));
        await settled(overlay);
        await saveScreenshot(overlay, testInfo, `${name}-${shots.language}-${width}-${theme}`, target);
      }
    },
    async openCard(host) {
      await answerOverlayCall(app, OVERLAY_CHANNELS.hostsOperations, { hostId: host.hostId, revision: 0 });
      await openConnect(host);
      await dialog.locator(`[data-host-id="${host.hostId}"] [data-testid="host-details"]`).click();
      await expect(card).toBeVisible();
    },
    async operations(hostId, operations) {
      revision += 1;
      await toOverlay(app, OVERLAY_CHANNELS.hostsOperationsChanged, { hostId, revision, ...operations });
    },
    async close() {
      await dialog.locator('button:has(svg.lucide-x)').first().click();
      await expect(dialog).toHaveCount(0);
    },
  };
}

const done = { generate: 'done', install: 'done', verify: 'done' } as const;
const verifyFailed = { generate: 'done', install: 'done', verify: 'failed' } as const;
const failed = (code: 'unsafeWritable' | 'unsafeOwner' | 'verifyRefused' | 'verifyFailed', params: Readonly<Record<string, string>> = {}): PasswordlessRun => ({ steps: verifyFailed, result: { ok: false, step: 'verify', code, params } });
const unsafeWritable = failed('unsafeWritable', { path: '/home/dev', command: "chmod go-w '/home/dev'" });
const removed = { ok: true, removals: [{ key: 'shared', file: AUTHORIZED_KEYS, outcome: 'removed' }] } as const;
const kept = { ok: true, removals: [{ key: 'shared', file: AUTHORIZED_KEYS, outcome: 'kept', code: 'writeFailed', reason: 'permission denied' }] } as const;

const refusal = (exposure: 'read' | 'write'): ConnectFailure => ({
  code: 'folderNotPrivate',
  params: exposure === 'read'
    ? { folder: FOLDER, exposure, entry: FOLDER, access: 'read', whoKind: 'group', whoName: 'developers', acl: 0, sshKeys: 1 }
    : { folder: FOLDER, exposure, entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1, sshKeys: 1 },
});
const pending = (hosts: string): ConnectFailure => ({ code: 'repairPending', params: { folder: FOLDER, hosts } });
const refusedStep = (failure: ConnectFailure): ConnectStepEvent => ({ attemptId: 'a1', hostId: 'b1', transport: 'ssh', step: 'failed', visited: ['connecting', 'authenticating', 'checking'], failure, notices: [] });

for (const shots of RUNS) {
  test(`S7, S8 and S15: the passwordless setup and its card notices (${shots.language})`, async ({ foreground: _foreground, home, launch }, testInfo) => {
    const stage = await openStage(home, launch, testInfo, shots);
    const safety = stage.card.getByTestId('host-card-safety');
    const notice = stage.card.getByTestId('host-notice');
    await stage.openCard(DEV_BOX);
    const s7 = async (name: string, run: PasswordlessRun, passwordless = false): Promise<void> => {
      await stage.host({ ...DEV_BOX, passwordless });
      await stage.operations('dev', { passwordless: run });
      await stage.shoot(`S7-${name}`, stage.dialog, safety);
    };
    await s7('default', unsafeWritable);
    await s7('unsafeOwner', failed('unsafeOwner', { path: '/home/dev/.ssh' }));
    await s7('verifyRefused', failed('verifyRefused'));
    await s7('verifyFailed', failed('verifyFailed'));
    await s7('retrying', { steps: { generate: 'done', install: 'running', verify: 'pending' } });
    await s7('done', { steps: done, result: removed, remove: { key: 'shared', state: 'done' } }, true);
    await s7('partial', { steps: done, result: kept, remove: { key: 'shared', state: 'unfinished' } }, true);
    await stage.operations('dev', {});

    const waiting = { key: 'shared', state: 'pending' } as const;
    const noticed = async (screen: 'S8' | 'S15', code: 'keyRefused' | 'sharedKey'): Promise<void> => {
      const host = { ...DEV_BOX, passwordless: true, notices: [{ code, params: {} }] };
      const show = async (name: string, shown: HostCardInfo, run: PasswordlessRun | undefined, at: Locator): Promise<void> => {
        await stage.host(shown);
        await stage.operations('dev', run === undefined ? {} : { passwordless: { ...run, notice: code } });
        await stage.shoot(`${screen}-${name}`, stage.dialog, at);
      };
      await show('default', host, undefined, notice);
      await show('offline', { ...host, connection: 'offline' }, undefined, notice);
      const running = screen === 'S8' ? { generate: 'done', install: 'running', verify: 'pending' } as const : done;
      await show('running', host, { steps: running, remove: screen === 'S8' ? waiting : { key: 'shared', state: 'running' } }, notice);
      const failure: PasswordlessRun = screen === 'S8' ? unsafeWritable : { steps: { generate: 'done', install: 'failed', verify: 'pending' }, result: { ok: false, step: 'install', code: 'installFailed', params: {} } };
      await show('failed', host, { ...failure, remove: waiting }, notice);
      const without = { ...host, notices: [] };
      await show('done', without, { steps: done, result: removed, remove: { key: 'shared', state: 'done' } }, safety);
      await show('partial', without, { steps: done, result: kept, remove: { key: 'shared', state: 'unfinished' } }, safety);
      await stage.operations('dev', {});
    };
    await noticed('S8', 'keyRefused');
    await noticed('S15', 'sharedKey');
    await stage.close();
  });

  test(`S9 and S18's card: the shared-key note and the old key notices (${shots.language})`, async ({ foreground: _foreground, home, launch }, testInfo) => {
    const stage = await openStage(home, launch, testInfo, shots);
    const removal = stage.overlay.locator('[data-testid="remove-server-dialog"][data-state="open"]');
    const note = removal.getByTestId('remove-server-shared-key');
    await stage.openCard({ ...DEV_BOX, passwordless: true, keyInstalledByDamocles: true });
    const s9 = async (name: string, sharedKeyHosts: readonly string[], ticked = true): Promise<void> => {
      const info: RemovalInfo = { runs: RUNNING_WORK, offerRemoveKey: true, offerDisableLinger: false, otherDevices: [], sharedKeyHosts, sharedKeyHostCount: sharedKeyHosts.length };
      await answerOverlayCall(stage.app, OVERLAY_CHANNELS.hostsRemovalInfo, info);
      await stage.card.getByTestId('remove-server').click();
      await expect(removal).toBeVisible();
      if (!ticked) {
        await removal.getByTestId('remove-server-key').click();
        await expect(note).toHaveCount(0);
      }
      await stage.shoot(`S9-${name}`, removal, ticked ? note : undefined);
      await removal.getByTestId('remove-server-cancel').click();
      await expect(removal).toHaveCount(0);
    };
    await s9('default', ['build-01']);
    await s9('two', ['build-01', 'gpu-03']);
    await s9('many', ['build-01', 'build-02', 'build-03', 'build-04', 'ci-runner', 'ci-runner-02', 'staging', 'staging-eu', 'prod-web-01', 'prod-web-02', 'prod-db', 'gpu-01', 'gpu-02', 'gpu-03', 'gpu-04', 'ml-train', 'ml-infer', 'data-lake', 'etl-01', 'etl-02', 'analytics', 'kafka-01', 'kafka-02', 'redis-cache', 'vpn-gw', 'bastion', 'monitor', 'grafana', 'logs-01', 'backup', 'nas-home', 'win-build']);
    await s9('unticked', ['build-01', 'gpu-03'], false);
    await stage.close();

    const notice = stage.card.getByTestId('host-notice');
    const trusted = { ...BUILD_02, notices: [{ code: 'oldKeyTrusted', params: {} }] };
    await stage.openCard({ ...trusted, connection: 'offline' });
    await stage.shoot('S18-card-offline', stage.dialog, notice);
    await stage.host(trusted);
    await stage.shoot('S18-card-connected', stage.dialog, notice);
    const file = '/home/ci/.ssh/authorized_keys';
    await stage.host({ ...trusted, notices: [{ code: 'oldKeyTrusted', params: { failure: 'ownership', file, command: `sudo chown ci '${file}'` } }] });
    await stage.shoot('S18-card-removal-failed', stage.dialog, notice);
    await stage.host({ ...BUILD_02, notices: [{ code: 'oldKeyRemoved', params: { file } }] });
    await stage.shoot('S18-card-removed', stage.dialog, notice);
    await stage.close();
  });

  test(`S11, S12 and S13: the refused folder and its two repairs (${shots.language})`, async ({ foreground: _foreground, home, launch }, testInfo) => {
    const stage = await openStage(home, launch, testInfo, shots);
    const { app, overlay } = stage;
    await answerOverlayCall(app, OVERLAY_CHANNELS.connectStart, { ok: true, attemptId: 'a1', hostId: 'b1' });
    await answerOverlayCall(app, OVERLAY_CHANNELS.hostsOperations, { hostId: 'b1', revision: 0 });
    await answerOverlayCall(app, OVERLAY_CHANNELS.hostsRemovalInfo, { runs: RUNNING_WORK, offerRemoveKey: false, offerDisableLinger: false, otherDevices: [], sharedKeyHosts: [], sharedKeyHostCount: 0 });
    await holdOverlayCall(app, OVERLAY_CHANNELS.hostsMakePrivate);
    const confirm = overlay.locator('[data-testid="repair-confirm-dialog"][data-state="open"]');

    for (const mode of ['read', 'write'] as const) {
      const host: HostCardInfo = { ...BUILD_01, connection: 'failed', failure: refusal(mode), installFolder: '/opt/damocles' };
      await stage.openCard(host);
      await stage.shoot(`S11-card-${mode}`, stage.dialog, stage.card.getByTestId('host-card-failure'));
      await stage.close();
    }

    const refuse = async (failure: ConnectFailure, connected = false): Promise<void> => {
      const host: HostCardInfo = { ...BUILD_01, connection: 'failed', failure };
      await stage.openConnect(host);
      await toOverlay(app, OVERLAY_CHANNELS.connectStep, refusedStep(failure));
      await stage.dialog.getByTestId('host-card-button').click();
      await expect(stage.dialog.getByTestId('connect-failure')).toBeVisible();
      // write lists the running work of a host still connected
      if (connected) await stage.host({ ...host, connection: 'connected' });
    };
    const repairing = async (mode: FolderRepairMode, run: Partial<FolderRepairRun> = {}): Promise<void> => {
      const steps = Object.fromEntries(FOLDER_REPAIR_STEPS[mode].map((step, index) => [step, index === 0 ? 'running' : 'pending']));
      await stage.operations('b1', { repair: { mode, folder: FOLDER, steps, ...run } });
    };

    for (const [name, hosts] of [['pending', 'build-02 build-03'], ['pending-alone', '']] as const) {
      await refuse(pending(hosts));
      await stage.shoot(`S11-${name}`, stage.dialog);
      await stage.close();
    }

    await refuse(refusal('read'));
    await stage.shoot('S11-default', stage.dialog);
    await stage.dialog.getByTestId('repair-open').click();
    await expect(confirm).toBeVisible();
    await stage.shoot('S12-default', confirm);
    await confirm.getByTestId('confirm-action').click();
    await expect(stage.dialog.getByTestId('repair-progress')).toBeVisible();
    await repairing('read');
    await stage.shoot('S13-read-running', stage.dialog);
    await repairing('read', { steps: { private: 'done', replace: 'done', connect: 'running' }, connect: { step: 'checking', visited: ['connecting', 'authenticating', 'checking'] } });
    await stage.shoot('S13-read-connecting', stage.dialog);
    await repairing('read', { steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'needsFullRepair', params: refusal('write').params } });
    await stage.shoot('S13-needsFullRepair', stage.dialog);
    await repairing('read', { steps: { private: 'failed', replace: 'pending', connect: 'pending' }, result: { ok: false, code: 'notMadePrivate', params: { folder: FOLDER, reason: 'Operation not permitted' } } });
    await stage.shoot('S13-read-notMadePrivate', stage.dialog);
    const readDone = { private: 'done', replace: 'done', connect: 'done' } as const;
    await repairing('read', { steps: readDone, result: { ok: true, exposed: [] } });
    await stage.shoot('S13-read-nothing', stage.dialog);
    await repairing('read', { steps: readDone, result: { ok: true, exposed: [
      { secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'mcp', entry: 'mcp/oauth/sha256-a' }, { secret: 'browserProfile', entry: 'browser-profile' },
    ] } });
    await stage.shoot('S13-read-done', stage.dialog, overlay.getByTestId('repair-done'));
    await stage.close();

    await refuse(refusal('write'), true);
    await stage.shoot('S11-write', stage.dialog);
    await stage.dialog.getByTestId('repair-open').click();
    await expect(confirm).toBeVisible();
    await stage.shoot('S12-write', confirm);
    await confirm.getByTestId('confirm-action').click();
    await expect(stage.dialog.getByTestId('repair-progress')).toBeVisible();
    await repairing('write');
    await stage.shoot('S13-write', stage.dialog);
    await repairing('write', { prompt: { attemptId: 'a2', promptId: 'p1', kind: 'secret', secretKind: 'password', text: "ci@build-01.lan's password:" } });
    await stage.shoot('S13-password', stage.dialog);
    const planned = { quarantine: QUARANTINE, installFolder: '/opt/damocles', versionsDeleted: true } as const;
    await repairing('write', { ...planned, steps: { stop: 'done', private: 'done', quarantine: 'done', connect: 'running' }, connect: { step: 'installing', visited: ['connecting', 'authenticating', 'checking', 'installing'] } });
    await stage.shoot('S13-write-installing', stage.dialog);
    const failedAt = async (code: Exclude<Extract<FolderRepairRun['result'], { ok: false }>['code'], 'cancelled'>, step: 'stop' | 'private' | 'quarantine', params: Readonly<Record<string, string | number>>): Promise<void> => {
      const order = FOLDER_REPAIR_STEPS.write;
      const steps = Object.fromEntries(order.map((name, index) => [name, index < order.indexOf(step) ? 'done' : name === step ? 'failed' : 'pending']));
      await repairing('write', { ...(step === 'quarantine' ? planned : {}), steps, result: { ok: false, code, params } });
      await stage.shoot(`S13-${code}`, stage.dialog);
    };
    await failedAt('stillRunning', 'stop', { pids: '4121 4188', os: 'posix' });
    await failedAt('notMadePrivate', 'private', { folder: FOLDER, reason: 'Operation not permitted' });
    await failedAt('stageFailed', 'private', { code: 'exit', exitCode: 1 });
    await failedAt('otherMachines', 'quarantine', { hosts: 'build-02 build-03' });
    await failedAt('daemonRunning', 'quarantine', {});
    await failedAt('installInProgress', 'quarantine', {});
    await failedAt('quarantineFailed', 'quarantine', { folder: FOLDER, quarantine: QUARANTINE, reason: 'Permission denied' });
    await failedAt('deleteFailed', 'quarantine', { quarantine: QUARANTINE, installFolder: '/opt/damocles' });
    const writeDone = { stop: 'done', private: 'done', quarantine: 'done', connect: 'done' } as const;
    const place = (name: string): string => `${QUARANTINE}/worktrees/app/${name}`;
    await repairing('write', { ...planned, steps: writeDone, connect: { step: 'connected', visited: ['connecting', 'authenticating', 'checking', 'installing', 'starting'] }, result: {
      ok: true,
      exposed: [],
      quarantine: QUARANTINE,
      evidence: { entry: `${FOLDER}/hooks.json`, access: 'change', whoKind: 'user', whoName: 'bob', acl: 1 },
      left: [{ secret: 'sshKey', entry: 'ssh/id_ed25519' }, { secret: 'signIn', entry: 'pi/agent/auth.json', provider: 'github-copilot' }, { secret: 'mcp', entry: 'mcp/oauth/sha256-a' }, { secret: 'apiKey', entry: 'pi/agent/auth.json', provider: 'anthropic' }],
      worktrees: [
        { from: `${FOLDER}/worktrees/app/login`, to: place('login'), project: '/srv/app', branch: 'feat/login', state: 'reconnected' },
        { from: `${FOLDER}/worktrees/app/search`, to: place('search'), project: '/srv/app', record: '/srv/app/.git/worktrees/search', branch: 'feat/search', state: 'review', cause: 'failed' },
      ],
    } });
    await stage.shoot('S13-success', stage.dialog, overlay.getByTestId('repair-revoke'));
    await stage.shoot('S13-success-worktrees', stage.dialog, overlay.getByTestId('repair-worktrees'));
    await stage.close();
  });

  test(`S17 and S18's banner: the marked hosts and their key replacement (${shots.language})`, async ({ foreground: _foreground, home, launch }, testInfo) => {
    const names = [['build-01', 'ci@build-01.lan'], ['build-02', 'ci@build-02.lan'], ['gpu-01', 'alexios@10.0.4.31'], ['mac-mini', 'alexios@mac-mini.local']] as const;
    seedMarkedHosts(home, names.map(([name]) => name));
    const stage = await openStage(home, launch, testInfo, shots);
    const { app, overlay } = stage;
    const shell = await shellPage(app);
    await promptReady(shell.getByTestId('marked-hosts-banner'));
    for (const [width, theme] of shots.sizes) {
      await setContentSize(app, width, 900);
      await showTheme(app, shell, theme);
      await windowShot(app, testInfo, `S18-banner-${shots.language}-${width}-${theme}`);
    }

    await shell.getByTestId('marked-hosts-replace').click();
    const dialog = overlay.getByTestId('replace-keys');
    await expect(dialog).toBeVisible();
    const request = await lastRequest(app);
    if (request?.kind !== 'replaceKeys') throw new Error(`the banner opened ${request?.kind ?? 'nothing'}`);
    const row = (index: number, rest: Partial<KeyReplacementRow> = {}): KeyReplacementRow => ({ hostId: `host-${names[index]![0]}`, name: names[index]![0], destinationLabel: names[index]![1], os: 'linux', state: 'waiting', ...rest });
    let revision = request.batch.revision;
    const batch = async (name: string, phase: KeyReplacementBatch['phase'], rows: readonly KeyReplacementRow[], rest: Partial<KeyReplacementBatch> = {}): Promise<void> => {
      revision += 1;
      await toOverlay(app, OVERLAY_CHANNELS.replaceKeysState, { batchId: request.batch.batchId, revision, phase, rows, ...rest } satisfies KeyReplacementBatch);
      await stage.shoot(`S17-${name}`, dialog);
    };
    const replaced = (index: number, file = '/home/ci/.ssh/authorized_keys'): KeyReplacementRow => row(index, { state: 'replaced', file });
    await batch('default', 'ready', [row(0), row(1), row(2), row(3)]);
    const asking = row(1, { state: 'running', step: 'connect', prompt: { attemptId: 'a1', promptId: 'p1', kind: 'secret', secretKind: 'password', text: "ci@build-02.lan's password:" } });
    await batch('running', 'running', [replaced(0), asking, row(2), row(3)]);
    await batch('stopping', 'running', [replaced(0), row(1, { state: 'running', step: 'install' }), row(2), row(3)], { stopping: true });
    const offline = row(2, { state: 'pending', reason: 'timedOut' });
    await batch('mixed', 'ended', [replaced(0), replaced(1), offline, row(3, { state: 'failed', failure: { kind: 'setup', code: 'installFailed', params: {} } })]);
    await batch('done', 'ended', [replaced(0), replaced(1), replaced(2, '/home/alexios/.ssh/authorized_keys'), replaced(3, '/Users/alexios/.ssh/authorized_keys')]);
    await batch('cancelled', 'ended', [replaced(0), replaced(1), row(2), row(3)], { stoppedAfter: 'host-build-02' });
    await dialog.getByTestId('replace-keys-close').click();
    await expect(dialog).toHaveCount(0);
  });
}

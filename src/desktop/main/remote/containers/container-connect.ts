// One connect of a container record (docs/invariants.md "Dev Containers"): a devcontainer whose container runs is joined as it
// is; one that is stopped or gone, when a user watches the attempt, and every Rebuild, passes the trust gate before
// `devcontainer up` runs. An attached container must be running. Then stage 0 runs under exec as the container's user.
import type { BuildLog } from '../../../preload/overlay-channels';
import type { ArtifactCache } from '../artifact-cache';
import type { ContainerFound, ContainerHostRecord } from '../host-store';
import type { ServerManifest } from '../server-manifest-format';
import { SshConnectError, type SshAttemptHooks } from '../ssh/ssh-transport';
import type { ContainerSide } from './container-side';
import type { FixedStageResult } from '../fixed-stage';
import { runContainerStage, startContainerTransport, type ContainerStageOptions, type ContainerTransportResult } from './container-transport';
import { DevcontainerTrustError, type DevcontainerTrustVerdict } from './devcontainer-trust';
import { CONTAINER_DATA_FOLDER, dataVolumeName } from '../../../daemon/container-commands';
import { devcontainerUp, giveDataFolder } from './devcontainer';
import { BuildLogBuffer, shownMessage } from './devcontainer-output';
import { parseInspect, parsePs, type InspectedContainer } from './docker-ps';

export interface ContainerConnectDeps {
  readonly side: ContainerSide;
  readonly install: () => Promise<{ readonly manifest: ServerManifest; readonly artifacts: ArtifactCache; readonly releasesUrl?: string }>;
  // folder trust, read-configuration and the confirmation (devcontainer-trust.ts), for a devcontainer record
  readonly gate: () => Promise<DevcontainerTrustVerdict>;
  readonly recordContainer: (found: ContainerFound) => Promise<void>;
  // up gave a container without the key's data volume, not yet told for this container id: its chats go with a rebuild
  readonly dataVolumeMissing: () => void;
  readonly hooks: Pick<SshAttemptHooks, 'step' | 'progress' | 'notice'> & { buildLog(log: BuildLog): void };
  readonly signal: AbortSignal;
  // the user started or joined the attempt (stage1.ts StageParameters.userStarted)
  readonly userStarted: () => boolean;
  // a user watches the attempt now; an attempt nobody watches never runs the gate or up
  readonly watched: () => boolean;
  installFolderSettled(): Promise<void>;
  readonly log: (line: string) => void;
}

/** What the trust gate's refusals and errors are as a connect failure; nothing ran for any of them. */
export function gateFailure(err: unknown): SshConnectError | undefined {
  if (!(err instanceof DevcontainerTrustError)) return undefined;
  return err.code === 'composeUnsupported' ? new SshConnectError('composeUnsupported', {}, '') : new SshConnectError('devcontainerFailed', { message: shownMessage(err.message) }, '');
}

/** The gate's verdict as the attempt goes on: proceed, or the failure naming why nothing ran. */
export async function passGate(gate: () => Promise<DevcontainerTrustVerdict>, folder: string): Promise<void> {
  let verdict: DevcontainerTrustVerdict;
  try {
    verdict = await gate();
  } catch (err) {
    throw gateFailure(err) ?? err;
  }
  if (verdict === 'folderUntrusted') throw new SshConnectError('folderUntrusted', { folder }, '');
  if (verdict === 'configRefused') throw new SshConnectError('configRefused', {}, '');
  if (verdict === 'cancelled') throw new SshConnectError('cancelled', {}, '');
  if (verdict === 'needsUser') throw new SshConnectError('containerNeedsBuild', {}, '');
}

async function inspectOne(side: ContainerSide, record: ContainerHostRecord, containerId: string): Promise<InspectedContainer | undefined> {
  const ran = await side.inspect(record.engine, [containerId]);
  if (ran.result === 'engineMissing') throw new SshConnectError('containerEngineMissing', { engine: record.engine }, '');
  // inspect exits non-zero for a container that is gone
  return ran.code === 0 ? parseInspect(ran.stdout).find((container) => container.id === containerId) : undefined;
}

// The attached container by its name among the running ones.
async function runningByName(side: ContainerSide, record: ContainerHostRecord, name: string): Promise<InspectedContainer | undefined> {
  const listed = await side.list(record.engine);
  if (listed.result === 'engineMissing') throw new SshConnectError('containerEngineMissing', { engine: record.engine }, '');
  if (listed.code !== 0) throw new SshConnectError('devcontainerFailed', { message: shownMessage(listed.stderr) || `${record.engine} ps exited with ${String(listed.code)}` }, '');
  const row = parsePs(listed.stdout).find((container) => container.name === name && (container.state === 'running' || container.state === 'paused'));
  if (row?.state === 'paused') throw new SshConnectError('containerPaused', { container: name, engine: record.engine }, '');
  return row && inspectOne(side, record, row.id);
}

/**
 * Runs `devcontainer up` (removeExisting: Rebuild), records what it found, and resolves the container; the caller passed the
 * trust gate first. Every log line reaches onLog's snapshot. up mounts the key's data volume only on a container it creates,
 * so a container it reused (made by VS Code or the CLI) has none: its ~/.damocles stays in the container, and the user is told
 * once per container.
 */
export async function upContainer(deps: Pick<ContainerConnectDeps, 'side' | 'recordContainer' | 'dataVolumeMissing' | 'signal' | 'log'>, record: ContainerHostRecord, removeExisting: boolean, onLog: (log: BuildLog) => void): Promise<{ readonly containerId: string; readonly user: string; readonly dataFolder: boolean }> {
  if (record.origin !== 'devcontainer' || record.workspaceFolder === undefined || record.configPath === undefined) throw new Error('Only a devcontainer record runs devcontainer up');
  const log = new BuildLogBuffer();
  const up = await devcontainerUp(deps.side, { engine: record.engine, workspaceFolder: record.workspaceFolder, configPath: record.configPath }, record.key, removeExisting, log, () => onLog(log.snapshot()), deps.signal);
  const inspected = await inspectOne(deps.side, record, up.containerId);
  if (!inspected) throw new SshConnectError('devcontainerFailed', { message: `devcontainer up gave ${up.containerId.slice(0, 12)}, which ${record.engine} does not list` }, '');
  const dataFolder = inspected.volumes.some((volume) => volume.name === dataVolumeName(record.key) && volume.destination === CONTAINER_DATA_FOLDER);
  if (dataFolder) await giveDataFolder(deps.side, record.engine, up.containerId, up.remoteUser);
  const tell = !dataFolder && record.dataNoticeShown !== up.containerId;
  await deps.recordContainer({ ...up, image: inspected.image, ...(dataFolder ? {} : { withoutDataVolume: true }), ...(tell ? { dataNoticeShown: up.containerId } : {}) });
  deps.log(`[containers] ${record.id}: devcontainer up gave ${up.containerId.slice(0, 12)} as ${up.remoteUser}${dataFolder ? '' : ', without the data volume'}`);
  if (tell) deps.dataVolumeMissing();
  return { containerId: up.containerId, user: up.remoteUser, dataFolder };
}

// The container to exec into and its user, while it runs: an attached one by its name, a devcontainer as recorded.
async function runningContainer(side: ContainerSide, record: ContainerHostRecord): Promise<{ readonly container: InspectedContainer; readonly user: string } | undefined> {
  if (record.origin === 'attach') {
    const name = record.containerName!;
    const found = await runningByName(side, record, name);
    if (!found) throw new SshConnectError('containerNotRunning', { name }, '');
    if (record.user === 'configured' && found.userRefused) throw new SshConnectError('devcontainerFailed', { message: `the configured user of ${name} is not a user name` }, '');
    return { container: found, user: record.user === 'root' ? 'root' : (found.user ?? 'root') };
  }
  if (record.containerId === undefined || record.remoteUser === undefined) return undefined;
  const found = await inspectOne(side, record, record.containerId);
  // docker refuses an exec into a paused container, and the devcontainer CLI never unpauses one
  if (found?.paused) throw new SshConnectError('containerPaused', { container: found.name, engine: record.engine }, '');
  return found?.running ? { container: found, user: record.remoteUser } : undefined;
}

/**
 * A fixed stage in the record's container, as the user a connect runs as. One that does not run fails: only a connect the
 * user watches runs `devcontainer up`, past its trust gate.
 */
export async function runStageInContainer(deps: Pick<ContainerStageOptions, 'side' | 'signal' | 'log' | 'onLine'>, record: ContainerHostRecord, script: string): Promise<FixedStageResult> {
  const running = await requireRunning(deps.side, record);
  try {
    return await runContainerStage({ ...deps, engine: record.engine, containerId: running.container.id, user: running.user }, script);
  } catch (err) {
    throw await execEndCause(deps.side, record, err);
  }
}

async function requireRunning(side: ContainerSide, record: ContainerHostRecord): Promise<{ readonly container: InspectedContainer; readonly user: string }> {
  const running = await runningContainer(side, record);
  if (!running) throw new SshConnectError('containerNotRunning', { name: record.name }, '');
  return running;
}

// Why an exec ended before its script: it ends the same way when its container stopped or its SSH host's connection dropped, and
// an exec through an SSH host gives no stderr to tell, so the container is looked at again. The exec's own failure otherwise.
async function execEndCause(side: ContainerSide, record: ContainerHostRecord, err: unknown): Promise<unknown> {
  if (!(err instanceof SshConnectError) || err.params['reason'] !== 'execExited') return err;
  const cause = await requireRunning(side, record).then(() => undefined, (found: unknown) => found);
  return cause instanceof SshConnectError ? new SshConnectError(cause.code, cause.params, err.stderrTail) : err;
}

/**
 * The data volume's folder while the devcontainer is the only running container that mounts the key's volume, so a record
 * another host name left in it is of a container a rebuild replaced; undefined when another one mounts it, or when the engine
 * does not tell of every running container.
 */
export async function unsharedDataFolder(side: ContainerSide, record: ContainerHostRecord): Promise<string | undefined> {
  if (record.origin !== 'devcontainer' || record.containerId === undefined) return undefined;
  const listed = await side.list(record.engine);
  if (listed.result !== 'ran' || listed.code !== 0) return undefined;
  const rows = parsePs(listed.stdout);
  // the parsers leave out what fails their checks, and one left out may mount it
  if (rows.length === 0 || rows.length !== listed.stdout.split(/\r?\n/).filter((line) => line.trim() !== '').length) return undefined;
  const ran = await side.inspect(record.engine, rows.map((row) => row.id));
  const containers = ran.result === 'ran' && ran.code === 0 ? parseInspect(ran.stdout) : [];
  if (containers.length !== rows.length) return undefined;
  const isVolume = ({ volumes }: InspectedContainer, at: string): boolean => volumes.some(({ name, destination }) => name === dataVolumeName(record.key) && destination === at);
  const own = containers.find(({ id }) => id === record.containerId);
  const folder = own && isVolume(own, CONTAINER_DATA_FOLDER) ? own.mountSources?.find(({ destination }) => destination === CONTAINER_DATA_FOLDER)?.source : undefined;
  if (folder === undefined || folder === '') return undefined;
  // a container that mounts the volume's own folder, or a folder above it, by its path shows a bind without the volume's name
  const reaches = (source: string): boolean => source.startsWith('/') && (source === folder || folder.startsWith(source.endsWith('/') ? source : `${source}/`));
  const mounts = containers.map((container) => container.mountSources?.filter(({ destination, source }) => reaches(source) || isVolume(container, destination)).length);
  return mounts.every((count, index) => count === (containers[index] === own ? 1 : 0)) ? CONTAINER_DATA_FOLDER : undefined;
}

// The container a connect execs into: the running one, else, for a devcontainer, what up starts.
// dataFolder: the container mounts the key's data volume, which stage 1 links ~/.damocles to
async function containerOf(deps: ContainerConnectDeps, record: ContainerHostRecord): Promise<{ readonly containerId: string; readonly user: string; readonly dataFolder: boolean }> {
  const running = await runningContainer(deps.side, record);
  if (running && record.origin === 'attach') {
    await deps.recordContainer({ containerId: running.container.id, image: running.container.image });
    return { containerId: running.container.id, user: running.user, dataFolder: false };
  }
  if (running) return { containerId: running.container.id, user: running.user, dataFolder: record.withoutDataVolume !== true };
  // up runs the consented initializeCommand and may build for minutes: only for a user who waits on it
  if (!deps.watched()) throw new SshConnectError('containerNeedsBuild', {}, '');
  deps.hooks.step('building');
  await passGate(deps.gate, record.workspaceFolder!);
  if (deps.signal.aborted) throw new SshConnectError('cancelled', {}, '');
  return upContainer(deps, record, false, (log) => deps.hooks.buildLog(log));
}

/** The container's transport: the container up or found, then stage 0 under exec, resolved once the bridge authenticated. */
export async function connectContainer(deps: ContainerConnectDeps, record: ContainerHostRecord): Promise<ContainerTransportResult> {
  const { containerId, user, dataFolder } = await containerOf(deps, record);
  if (deps.signal.aborted) throw new SshConnectError('cancelled', {}, '');
  const { manifest, artifacts, releasesUrl } = await deps.install();
  return startContainerTransport({
    side: deps.side,
    dataFolder,
    engine: record.engine,
    containerId,
    user,
    ...(record.settings.installFolder !== undefined ? { installFolder: record.settings.installFolder } : {}),
    ...(record.previousInstallFolder !== undefined ? { previousInstallFolder: record.previousInstallFolder } : {}),
    signal: deps.signal,
    userStarted: deps.userStarted,
    hooks: deps.hooks,
    installFolderSettled: () => deps.installFolderSettled(),
    manifest,
    ...(releasesUrl !== undefined ? { releasesUrl } : {}),
    artifacts,
    log: deps.log,
  });
}

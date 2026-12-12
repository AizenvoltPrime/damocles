import * as path from 'node:path';
import { isSafeAgentPathId } from '../../../shared/agent-path-id';
import { folderKey } from '../../workspace-folders/folder-key';

/** pi's agent folder in a Damocles home; PI_AGENT_DIR is this computer's. */
export function piAgentDirIn(damoclesHome: string): string {
  return path.join(damoclesHome, 'pi', 'agent');
}

/** A project's pi folder (pi's CONFIG_DIR_NAME), which holds its project settings and extensions. */
export function piProjectConfigDir(cwd: string): string {
  return path.join(cwd, '.pi');
}

/** pi's settings file in an agent folder or a project's pi folder (`settings-manager.js:123-124` in pi 1.10.0). */
export function piSettingsPathIn(configDir: string): string {
  return path.join(configDir, 'settings.json');
}

/** The folder pi imports every module of at load, in an agent folder or a project's pi folder (`collectAutoExtensionEntries`, `package-manager.js:2191`, `:2197`). */
export function piExtensionsDirIn(configDir: string): string {
  return path.join(configDir, 'extensions');
}

/** The folders pi installs `packages` into and imports them from, in an agent folder or a project's pi folder (`package-manager.js:1902-1910`, `:1978-1987`). */
export function piPackageDirsIn(configDir: string): string[] {
  return [path.join(configDir, 'npm'), path.join(configDir, 'git')];
}

/** pi's model definitions file in an agent folder, which may hold provider keys (`model-runtime.js:82`). */
export function piModelsPathIn(agentDir: string): string {
  return path.join(agentDir, 'models.json');
}

/** The last valid copy of models.json, which Damocles writes and pi loads in its place. */
export function piModelsAppliedPathIn(agentDir: string): string {
  return path.join(agentDir, 'models.applied.json');
}

/** A remote engine's copy of models.json, without built-in addresses; its own file, since this computer's core may share the agent folder. */
export function piModelsAppliedRemotePathIn(agentDir: string): string {
  return path.join(agentDir, 'models.applied.remote.json');
}

/** Damocles' metadata for the providers of models.json: location, preset, secret header names. */
export function piModelsSidecarPathIn(agentDir: string): string {
  return path.join(agentDir, 'models.damocles.json');
}

/** pi's model catalog cache in an agent folder (`model-runtime.js:86`). */
export function piModelsStorePathIn(agentDir: string): string {
  return path.join(agentDir, 'models-store.json');
}

/** The folder a Damocles home keeps its session leases in, outside every session dir. */
export function sessionLeaseDirIn(damoclesHome: string): string {
  return path.join(damoclesHome, 'locks', 'sessions');
}

/** The pre-session-subtree subagent transcript folders of a Damocles home, `<encoded-cwd>/<sessionId>/` below it. */
export function legacySubagentsDirIn(damoclesHome: string): string {
  return path.join(damoclesHome, 'pi', 'subagents');
}

/** The folder every pi session dir lies directly in. */
export function sessionsRootIn(agentDir: string): string {
  return path.join(path.resolve(agentDir), 'sessions');
}

// pi names a session file `<timestamp>_<sessionId>.jsonl` and its timestamp holds no `_` (`session-manager.js:735`, `:1282`, `:1435` in pi 1.10.0).
const SESSION_FILE_NAME = /^[^_]+_(.+)\.jsonl$/;

/** The pi session id a file's name carries; undefined for a name pi does not give a session file. */
export function piSessionFileId(filePath: string): string | undefined {
  const id = SESSION_FILE_NAME.exec(path.basename(filePath))?.[1];
  return id !== undefined && isSafeAgentPathId(id) ? id : undefined;
}

/** A file of a session store: a chat's session file, or a subagent's or team member's (agent-records.ts). */
export interface SessionFileKind {
  readonly kind: 'chat' | 'agent';
  // pi's session id, read from the file's name, which keys the file's lease
  readonly sessionId: string;
}

/**
 * Whether a canonical path names a session file below a canonical sessions root, compared as folder keys of this machine:
 * `<dir>/<file>` for a chat, `<dir>/<parent>/subagents/<file>` and `<dir>/<parent>/teams/<team>/members/<file>` for an agent.
 * Both paths must already be canonical (links followed, native spelling), or a link or another spelling escapes it.
 */
export function sessionFileAt(canonicalFile: string, canonicalRoot: string): SessionFileKind | undefined {
  const relative = path.relative(folderKey(canonicalRoot), folderKey(canonicalFile));
  const parts = relative.split(path.sep);
  if (relative === '' || path.isAbsolute(relative) || parts[0] === '..') return undefined;
  const sessionId = piSessionFileId(canonicalFile);
  if (sessionId === undefined) return undefined;
  if (parts.length === 2) return { kind: 'chat', sessionId };
  const agent = (parts.length === 4 && parts[2] === 'subagents') || (parts.length === 6 && parts[2] === 'teams' && parts[4] === 'members');
  return agent ? { kind: 'agent', sessionId } : undefined;
}

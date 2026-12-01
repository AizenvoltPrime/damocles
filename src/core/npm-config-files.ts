// npm's user and global config files, found as npm's own `@npmcli/config` finds them (docs/permissions.md "Control files").
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { findOnAbsolutePathAsync } from './system-tools';

// Windows: npm's own `npm.cmd` shim, which the launcher's cross-spawn start runs through cmd.exe, or a Volta-style `npm.exe`.
const NPM_NAMES = process.platform === 'win32' ? ['npm.cmd', 'npm.exe'] : ['npm'];

/** The npm CLI on an absolute PATH folder of this process. */
export function findNpm(): Promise<string | undefined> {
  return findOnAbsolutePathAsync(NPM_NAMES, process.platform, process.env);
}

type Keys = ReadonlyMap<string, string>;

const NO_KEYS: Keys = new Map();

/** `@npmcli/config`'s `env-replace.js`: `${NAME}` from the environment, `${NAME?}` empty when unset, a backslash before `$` escaping it. */
function envReplace(text: string): string {
  return text.replace(/(?<!\\)(\\*)\$\{([^${}?]+)(\?)?\}/g, (whole: string, escapes: string, name: string, optional: string | undefined) => {
    const value = process.env[name] ?? (optional === '?' ? '' : `\${${name}}`);
    return escapes.length % 2 === 1 ? whole.slice((escapes.length + 1) / 2) : escapes.slice(escapes.length / 2) + value;
  });
}

/** npm's `ini` `unsafe`: a quoted value unquoted, else the text before an unescaped `;` or `#`. */
function iniValue(raw: string): string {
  const text = raw.trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    const inner = text.startsWith("'") ? text.slice(1, -1) : text;
    try {
      const parsed: unknown = JSON.parse(inner);
      return typeof parsed === 'string' ? parsed : inner;
    } catch {
      return inner;
    }
  }
  let out = '';
  let escaped = false;
  for (const char of text) {
    if (escaped) {
      out += '\\;#'.includes(char) ? char : `\\${char}`;
      escaped = false;
    } else if (char === ';' || char === '#') {
      break;
    } else if (char === '\\') {
      escaped = true;
    } else {
      out += char;
    }
  }
  return (escaped ? `${out}\\` : out).trim();
}

/** The string keys of an npmrc before its first `[section]`, as npm's `ini` decodes them; a later key wins. */
function npmrcKeys(text: string): Keys {
  const keys = new Map<string, string>();
  for (const line of text.split(/[\r\n]+/)) {
    if (/^\s*([;#]|$)/.test(line)) continue;
    if (/^\[[^\]]*\]\s*$/.test(line)) break;
    const match = /^([^=]+)(=(.*))?$/.exec(line);
    if (match?.[2] === undefined) continue;
    const value = iniValue(match[3]!);
    if (value === 'true' || value === 'false' || value === 'null') continue;
    keys.set(envReplace(iniValue(match[1]!)), value);
  }
  return keys;
}

/** A file's npmrc keys; npm reads a file it cannot read as empty. */
async function readNpmrc(file: string): Promise<Keys> {
  try {
    return npmrcKeys(await readFile(file, 'utf8'));
  } catch {
    return NO_KEYS;
  }
}

/** The `npm_config_*` variables as npm's `loadEnv` keys them; an empty one is unset. */
function envKeys(): Keys {
  const keys = new Map<string, string>();
  for (const [name, value] of Object.entries(process.env)) {
    if (!/^npm_config_/i.test(name) || value === undefined || value === '') continue;
    const key = name.slice('npm_config_'.length);
    keys.set(key.startsWith('//') ? key : key.replace(/(?!^)_/g, '-').toLowerCase(), value);
  }
  return keys;
}

/** `parse-field.js` for a path value: trimmed, variables replaced, a leading `~/` from npm's home, then resolved. */
function npmPath(value: string): string {
  const text = envReplace(value.trim());
  const home = process.env['HOME'] || homedir();
  const tilde = process.platform === 'win32' ? /^~[/\\]/ : /^~\//;
  return tilde.test(text) && home ? path.resolve(home, text.slice(2)) : path.resolve(text);
}

/** `loadGlobalPrefix`: `PREFIX`, else node's folder on Windows and its parent elsewhere, below `DESTDIR` off Windows. */
function defaultPrefix(nodeExe: string | undefined): string | undefined {
  const prefix = process.env['PREFIX'];
  if (prefix) return prefix;
  if (nodeExe === undefined) return undefined;
  if (process.platform === 'win32') return path.dirname(nodeExe);
  const parent = path.dirname(path.dirname(nodeExe));
  const destDir = process.env['DESTDIR'];
  return destDir ? path.join(destDir, parent) : parent;
}

interface NpmConfig {
  readonly files: readonly string[];
  /** The global prefix npm settles on, which `npm.cmd` looks for a newer npm in. */
  readonly prefix: string | undefined;
}

/** The files one npm reads, `npmDir` its package folder, by `Config.load`'s layers: env, then user, global, builtin, defaults (a project's config is the caller's folder's). */
async function npmConfig(npmDir: string | undefined, nodeExe: string | undefined): Promise<NpmConfig> {
  const env = envKeys();
  const builtin = npmDir === undefined ? NO_KEYS : await readNpmrc(path.join(npmDir, 'npmrc'));
  const userFile = npmPath(env.get('userconfig') ?? builtin.get('userconfig') ?? '~/.npmrc');
  const user = await readNpmrc(userFile);
  const prefixOf = (...layers: Keys[]): string | undefined => {
    const set = layers.find((layer) => layer.has('prefix'))?.get('prefix') ?? defaultPrefix(nodeExe);
    return set === undefined ? undefined : npmPath(set);
  };
  const globalSet = env.get('globalconfig') ?? user.get('globalconfig') ?? builtin.get('globalconfig');
  const prefix = prefixOf(env, user, builtin);
  const globalFile = globalSet !== undefined ? npmPath(globalSet) : prefix === undefined ? undefined : path.resolve(prefix, 'etc/npmrc');
  if (globalFile === undefined) return { files: [userFile], prefix };
  return { files: [userFile, globalFile], prefix: prefixOf(env, user, await readNpmrc(globalFile), builtin) };
}

async function isFile(file: string): Promise<boolean> {
  return stat(file).then((found) => found.isFile(), () => false);
}

/** The package folder of the npm a POSIX `npm` links to (`<npm>/bin/npm-cli.js`), whose `#!/usr/bin/env node` runs PATH's node. */
async function posixNpm(npm: string | undefined): Promise<{ npmDir: string | undefined; nodeExe: string | undefined }> {
  const cli = npm === undefined ? undefined : await realpath(npm).catch(() => undefined);
  const npmDir = cli !== undefined && path.basename(cli) === 'npm-cli.js' && path.basename(path.dirname(cli)) === 'bin' ? path.dirname(path.dirname(cli)) : undefined;
  const node = await findOnAbsolutePathAsync('node', process.platform, process.env);
  // node's execPath is its real path off Windows
  return { npmDir, nodeExe: node === undefined ? undefined : await realpath(node).catch(() => node) };
}

/**
 * Every user and global config file the npm on PATH reads, for each npm the shim may run: `npm.cmd` runs its folder's
 * `node.exe` (else PATH's), first with its own npm, which finds the global prefix, then the npm installed in that prefix if any.
 */
async function resolveNpmConfigFiles(): Promise<readonly string[]> {
  const npm = await findNpm();
  if (process.platform !== 'win32') {
    const { npmDir, nodeExe } = await posixNpm(npm);
    return (await npmConfig(npmDir, nodeExe)).files;
  }
  const shim = npm !== undefined && path.basename(npm).toLowerCase() === 'npm.cmd' ? path.dirname(npm) : undefined;
  const ownNode = shim === undefined ? undefined : path.join(shim, 'node.exe');
  const nodeExe = ownNode !== undefined && await isFile(ownNode) ? ownNode : await findOnAbsolutePathAsync('node.exe', 'win32', process.env);
  const first = await npmConfig(shim === undefined ? undefined : path.join(shim, 'node_modules', 'npm'), nodeExe);
  const installed = shim === undefined || first.prefix === undefined ? undefined : path.join(first.prefix, 'node_modules', 'npm');
  if (installed === undefined || !await isFile(path.join(installed, 'bin', 'npm-cli.js'))) return first.files;
  return [...new Set([...first.files, ...(await npmConfig(installed, nodeExe)).files])];
}

let resolved: { readonly env: string; readonly files: Promise<readonly string[]> } | undefined;

/** `resolveNpmConfigFiles`, read once per process environment, since it finds npm on PATH and reads its config files. */
export function npmConfigFiles(): Promise<readonly string[]> {
  const env = JSON.stringify([homedir(), Object.entries(process.env)]);
  if (resolved?.env !== env) resolved = { env, files: resolveNpmConfigFiles() };
  return resolved.files;
}

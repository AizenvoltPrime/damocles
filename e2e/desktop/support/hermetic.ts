import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { restrictToUserAndSystem, type ToolRunner } from '../../../src/core/owner-only-acl';
import { SUBSCRIPTION_SOURCE } from '../../../src/core/pi-session/subscription-source';
import { DEFAULT_DECIDED_KEY } from '../../../src/desktop/main/themes/default-theme';
import { describeLeftovers } from './file-holders';
import { STUB_MODEL_ID } from './openai-stub';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

export interface HermeticHome {
  readonly root: string;
  readonly home: string;
  readonly userData: string;
  readonly damoclesDir: string;
  readonly agentDir: string;
  /** A project folder with its own .damocles dir, outside the home. */
  readonly project: string;
  dispose(): Promise<void>;
}

/**
 * Windows PowerShell 5.1's module analysis cache, warmed once per run by global-setup.ts under the hermetic environment and
 * copied into each profile a launch runs PowerShell under, the home's and the loopback daemon's: without it a shell's first
 * cmdlet analyses every module on the module path first, which on a GitHub runner (AWSPowershell, Az, Microsoft.Graph)
 * outlasts a test's wait. A machine-wide PSModuleAnalysisCachePath reaches local terminals from the registry and overrides
 * the home's copy; global-setup.ts warms that file in place.
 */
export const WINDOWS_POWERSHELL_CACHE = path.join(REPO_ROOT, 'dist', 'e2e-cache', 'ModuleAnalysisCache');
// Where Windows PowerShell 5.1 keeps the cache in its LocalApplicationData folder, which follows USERPROFILE, not LOCALAPPDATA.
export const WINDOWS_POWERSHELL_CACHE_IN_PROFILE = path.join('Microsoft', 'Windows', 'PowerShell', 'ModuleAnalysisCache');
// the loopback daemon's HOME and USERPROFILE in the launch's userData (main's startLoopbackTransport)
export const LOOPBACK_HOME_IN_USER_DATA = 'loopback-home';

// the system config folder list of every launch, empty, so the host's /etc/xdg (a kdeglobals) stays out
const XDG_CONFIG_DIRS_IN_ROOT = 'xdg';

/** An OS tool run by the worker itself, which has no process launcher; it throws with what the tool said when it fails. */
export const runTool: ToolRunner = async (file, args) => ({ code: 0, stdout: (await promisify(execFile)(file, [...args], { windowsHide: true })).stdout });

/**
 * ~/.damocles as Damocles makes it, for this user (and SYSTEM) alone: the runner's umask, or an ACL its temp folder hands down,
 * would leave it open to other accounts, whose banner every spec would then show (private-home.spec.ts).
 */
export async function makeDamoclesDir(folder: string): Promise<void> {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  await restrictToUserAndSystem(folder, runTool);
}

/**
 * A fresh HOME, userData and project folder under one temp root; nothing outside it is touched. Names stay short:
 * a checkpoint repo's GIT_DIR nests the encoded project path under the home, and git refuses one over 220 characters.
 */
export async function createHermeticHome(options: { readonly newInstall?: boolean } = {}): Promise<HermeticHome> {
  // Native realpath resolves the macOS /var symlink and Windows 8.3 short names; folder keys compare exact paths.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'd')));
  const home = path.join(root, 'h');
  const userData = path.join(root, 'ud');
  const project = path.join(root, 'p', 'alpha');
  const damoclesDir = path.join(home, '.damocles');
  const agentDir = path.join(damoclesDir, 'pi', 'agent');
  for (const dir of [home, userData, project, path.join(home, 'AppData', 'Roaming'), path.join(home, 'AppData', 'Local'), path.join(root, 'tmp'), path.join(root, XDG_CONFIG_DIRS_IN_ROOT)]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  // Main's first-launch seed picks System colors only where ~/.damocles and userData/state were absent at its start; the
  // marker keeps every other home on the built-in look, whose colors the specs check.
  if (options.newInstall !== true) {
    await makeDamoclesDir(damoclesDir);
    fs.mkdirSync(agentDir, { recursive: true });
    fs.mkdirSync(path.join(userData, 'state'));
    fs.writeFileSync(path.join(userData, 'state', 'global.json'), JSON.stringify({ [DEFAULT_DECIDED_KEY]: true }));
  }
  if (process.platform === 'win32') {
    for (const profile of [home, path.join(userData, LOOPBACK_HOME_IN_USER_DATA)]) {
      const cache = path.join(profile, 'AppData', 'Local', WINDOWS_POWERSHELL_CACHE_IN_PROFILE);
      fs.mkdirSync(path.dirname(cache), { recursive: true });
      fs.copyFileSync(WINDOWS_POWERSHELL_CACHE, cache);
    }
  }
  return {
    root,
    home,
    userData,
    damoclesDir,
    agentDir,
    project,
    // Windows frees a dead process's file handles late, and Chrome's helper processes (crashpad) outlive the browser by seconds,
    // so rm retries EBUSY and EPERM. rmSync would sleep between its retries on the worker's thread, where the foreground lock
    // refreshes (foreground.ts). A delete that still fails names what is left and the processes holding it.
    dispose: async () => {
      try {
        await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 25, retryDelay: 200 });
      } catch (err) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n${describeLeftovers(root)}`, { cause: err });
      }
    },
  };
}

/**
 * Registers the stub as pi's `openai` provider with an api_key credential, and selects its model. `input` is what pi
 * believes the stub model reads; image-reading tools answer a text-only model with text.
 */
export function seedStubModel(h: HermeticHome, baseUrl: string, input: readonly ('text' | 'image')[] = ['text']): void {
  const models = {
    providers: {
      openai: {
        baseUrl,
        api: 'openai-completions',
        models: [
          {
            id: STUB_MODEL_ID,
            name: 'Stub model',
            reasoning: false,
            input,
            contextWindow: 272000,
            maxTokens: 4096,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
  fs.writeFileSync(path.join(h.agentDir, 'models.json'), JSON.stringify(models, null, 2));
  // The runner cannot seed the safeStorage secret store. A persistent store gets this key at the first start; without a
  // keyring (the Linux runner) it stays in auth.json, where pi reads it again on every relaunch.
  writeAuth(h, { openai: { type: 'api_key', key: 'stub-key' } });
  writeUserSettings(h, { 'damocles.model': STUB_MODEL_ID });
}

/**
 * Installs the subscription plugin stub as pi's clone of the pinned plugin and lists it, as a finished download leaves them, so
 * signing in to Claude finds the plugin installed and downloads nothing.
 */
export function seedSubscriptionPlugin(h: HermeticHome): void {
  const repo = new URL(SUBSCRIPTION_SOURCE.slice(0, SUBSCRIPTION_SOURCE.lastIndexOf('@')));
  const clone = path.join(h.agentDir, 'git', repo.hostname, ...repo.pathname.split('/').filter(Boolean));
  fs.mkdirSync(path.join(clone, 'src'), { recursive: true });
  fs.copyFileSync(path.join(import.meta.dirname, '..', 'fixtures', 'subscription-plugin', 'src', 'index.ts'), path.join(clone, 'src', 'index.ts'));
  fs.writeFileSync(path.join(clone, 'package.json'), JSON.stringify({ name: 'subscription-plugin-stub', type: 'module', pi: { extensions: ['./src/index.ts'] } }, null, 2));
  const settings = path.join(h.agentDir, 'settings.json');
  const current = fs.existsSync(settings) ? (JSON.parse(fs.readFileSync(settings, 'utf8')) as Record<string, unknown>) : {};
  fs.writeFileSync(settings, JSON.stringify({ ...current, packages: [SUBSCRIPTION_SOURCE] }, null, 2));
}

export function writeAuth(h: HermeticHome, auth: Record<string, unknown>): void {
  fs.writeFileSync(path.join(h.agentDir, 'auth.json'), JSON.stringify(auth, null, 2), { mode: 0o600 });
}

/** ~/.damocles/settings.json, the desktop user settings scope; empty until something writes it. Main writes it by rename, so a read never sees half a file. */
/** A settings file's flat keys; `{}` while the file does not exist. */
export function readSettingsFile(file: string): Record<string, unknown> {
  return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>) : {};
}

export function readUserSettings(h: HermeticHome): Record<string, unknown> {
  return readSettingsFile(path.join(h.damoclesDir, 'settings.json'));
}

/** Merges flat dotted keys into ~/.damocles/settings.json. */
export function writeUserSettings(h: HermeticHome, values: Record<string, unknown>): void {
  fs.writeFileSync(path.join(h.damoclesDir, 'settings.json'), JSON.stringify({ ...readUserSettings(h), ...values }, null, 2));
}

/** Where git is sent for every GitHub URL in a launched app: a folder that does not exist, so nothing is fetched. */
const GITHUB_BLOCKED = 'file:///damocles-e2e-no-network/';

/** Set to `1` to let launches reach the developer's Linux keyring (Secret Service over the session D-Bus). */
export const OS_KEYRING_ENV = 'DAMOCLES_E2E_OS_KEYRING';

const PASSTHROUGH_ENV = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'COMSPEC', 'SystemDrive',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
  'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS', 'OS',
  'DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY', 'XDG_RUNTIME_DIR', 'LANG', 'LC_ALL', 'SHELL', 'TERM',
  // a server package archive the loopback daemon runs from instead of the checkout's dist/daemon.js
  'DAMOCLES_LOOPBACK_PACKAGE',
];

/** The APPDATA and XDG_CONFIG_HOME of every launch. */
export function appData(h: Pick<HermeticHome, 'home'>): string {
  return path.join(h.home, 'AppData', 'Roaming');
}

function localAppData(h: Pick<HermeticHome, 'home'>): string {
  return path.join(h.home, 'AppData', 'Local');
}

/**
 * The environment every launched process gets: an allowlist of OS variables plus the hermetic home.
 * Provider keys, proxies and CA overrides from the developer's shell never leak in.
 */
export function hermeticEnv(h: Pick<HermeticHome, 'root' | 'home'>, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of PASSTHROUGH_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOME: h.home,
    USERPROFILE: h.home,
    // The Windows profile layout under the home: Chrome refuses a debugging pipe when LOCALAPPDATA is not under USERPROFILE.
    APPDATA: appData(h),
    LOCALAPPDATA: localAppData(h),
    XDG_CONFIG_HOME: appData(h),
    XDG_CONFIG_DIRS: path.join(h.root, XDG_CONFIG_DIRS_IN_ROOT),
    XDG_CACHE_HOME: localAppData(h),
    TMPDIR: path.join(h.root, 'tmp'),
    TEMP: path.join(h.root, 'tmp'),
    TMP: path.join(h.root, 'tmp'),
    PI_OFFLINE: '1',
    PI_SKIP_VERSION_CHECK: '1',
    PI_TELEMETRY: '0',
    // The machine's git config stays out of the app's git and the specs' (support/git.ts), which run on this environment.
    GIT_CONFIG_NOSYSTEM: '1',
    // A git clone or fetch from GitHub (pi installing a package) fails at once instead of reaching the network.
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `url.${GITHUB_BLOCKED}.insteadOf`,
    GIT_CONFIG_VALUE_0: 'https://github.com/',
  });
  // libsecret falls back to $XDG_RUNTIME_DIR/bus, so without an unusable address safeStorage reads and writes the real keyring.
  // macOS safeStorage uses the mock keychain every launcher requests (--use-mock-keychain); Windows DPAPI stores nothing outside userData.
  const osKeyring = process.env[OS_KEYRING_ENV] === '1';
  if (!osKeyring) env['DBUS_SESSION_BUS_ADDRESS'] = 'disabled:';
  else if (process.env['DBUS_SESSION_BUS_ADDRESS'] !== undefined) env['DBUS_SESSION_BUS_ADDRESS'] = process.env['DBUS_SESSION_BUS_ADDRESS'];
  return { ...env, ...extra };
}

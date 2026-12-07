/**
 * The server package targets and the Node each one bundles.
 *
 * The Node version is the one the shipped Electron embeds, derived by running the installed Electron as Node; it is never
 * chosen here. NODE_RELEASES pins the archives of that version, each SHA-256 copied from the release's SHASUMS256.txt
 * (nodejs.org/dist/v<version>/, and unofficial-builds.nodejs.org/download/release/v<version>/ for musl). A new Electron
 * whose Node has no entry fails this script until its archives and its Alpine build image are pinned.
 *
 * `runner` and `alpine` are the release workflow's `package-server` matrix columns; server-targets.test.ts fails on drift.
 *
 *   node scripts/server-targets.ts                   # check the derived Node against the pinned archives
 *   node scripts/server-targets.ts --node-version    # print the derived Node version
 *   node scripts/server-targets.ts --github-outputs  # print version=, alpine-build-image= and alpine-target-image= lines
 */

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { isEntryPoint } from './entry-point.ts';

const NODE_DIST = 'https://nodejs.org/dist';
const NODE_UNOFFICIAL = 'https://unofficial-builds.nodejs.org/download/release';

export interface ServerTarget {
  platform: 'linux' | 'darwin' | 'win32';
  arch: 'x64' | 'arm64';
  libc: 'glibc' | 'musl' | null;
  runner: string;
  alpine: boolean;
  natives: string[];
  ptyPrebuild: string;
}

export const SERVER_TARGETS = {
  'linux-x64': {
    platform: 'linux', arch: 'x64', libc: 'glibc', runner: 'ubuntu-latest', alpine: false,
    natives: ['@vscode/ripgrep-linux-x64', '@parcel/watcher-linux-x64-glibc'], ptyPrebuild: 'linux-x64',
  },
  'linux-arm64': {
    platform: 'linux', arch: 'arm64', libc: 'glibc', runner: 'ubuntu-24.04-arm', alpine: false,
    natives: ['@vscode/ripgrep-linux-arm64', '@parcel/watcher-linux-arm64-glibc'], ptyPrebuild: 'linux-arm64',
  },
  'alpine-x64': {
    platform: 'linux', arch: 'x64', libc: 'musl', runner: 'ubuntu-latest', alpine: true,
    natives: ['@vscode/ripgrep-linux-x64', '@parcel/watcher-linux-x64-musl'], ptyPrebuild: 'linux-x64',
  },
  'alpine-arm64': {
    platform: 'linux', arch: 'arm64', libc: 'musl', runner: 'ubuntu-24.04-arm', alpine: true,
    natives: ['@vscode/ripgrep-linux-arm64', '@parcel/watcher-linux-arm64-musl'], ptyPrebuild: 'linux-arm64',
  },
  'darwin-x64': {
    platform: 'darwin', arch: 'x64', libc: null, runner: 'macos-15-intel', alpine: false,
    natives: ['@vscode/ripgrep-darwin-x64', '@parcel/watcher-darwin-x64'], ptyPrebuild: 'darwin-x64',
  },
  'darwin-arm64': {
    platform: 'darwin', arch: 'arm64', libc: null, runner: 'macos-latest', alpine: false,
    natives: ['@vscode/ripgrep-darwin-arm64', '@parcel/watcher-darwin-arm64'], ptyPrebuild: 'darwin-arm64',
  },
  'win32-x64': {
    platform: 'win32', arch: 'x64', libc: null, runner: 'windows-latest', alpine: false,
    natives: ['@vscode/ripgrep-win32-x64', '@koromix/koffi-win32-x64'], ptyPrebuild: 'win32-x64',
  },
  'win32-arm64': {
    platform: 'win32', arch: 'arm64', libc: null, runner: 'windows-11-arm', alpine: false,
    natives: ['@vscode/ripgrep-win32-arm64', '@koromix/koffi-win32-arm64'], ptyPrebuild: 'win32-arm64',
  },
} satisfies Record<string, ServerTarget>;

export type ServerTargetName = keyof typeof SERVER_TARGETS;

export function isServerTarget(name: string): name is ServerTargetName {
  return Object.hasOwn(SERVER_TARGETS, name);
}

export const SERVER_TARGET_NAMES: ServerTargetName[] = Object.keys(SERVER_TARGETS).filter(isServerTarget);

// The Dev Containers CLI a server package carries for `containers.up`; the daemon runs this file with the package's Node.
export const DEVCONTAINERS_CLI = '@devcontainers/cli';
export const DEVCONTAINERS_CLI_ENTRY = `node_modules/${DEVCONTAINERS_CLI}/devcontainer.js`;

// A clean Alpine target holding only the prerequisites docs/release.md "Server packages" names, where the Alpine legs
// self-test; pinned by its multi-arch index digest.
export const ALPINE_TARGET_IMAGE = 'alpine:3.24@sha256:be2656061b536c1883c4034790e21d0a09c5aaaf51968b89368a3c0371ea2c9a';
export const ALPINE_PREREQUISITES = ['libstdc++', 'libgcc'];

/**
 * The Node releases a server package may bundle: the ABI Electron must report, each target's archive, and the
 * node:<version>-alpine image, by its multi-arch index digest, the Alpine legs build node-pty in.
 */
export interface NodeArchive { url: string; sha256: string }

export interface NodeRelease {
  modules: string;
  napi: string;
  alpineImage: string;
  archives: Partial<Record<string, NodeArchive>>;
}

/** A release as nodeReleaseProblem checks it, which may still lack its Alpine image. */
export type PinnedReleases = Record<string, Omit<NodeRelease, 'alpineImage'> & { alpineImage?: string }>;

export const NODE_RELEASES: Record<string, NodeRelease> = {
  '24.23.0': {
    modules: '150',
    napi: '10',
    alpineImage: 'node:24.23.0-alpine3.24@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c',
    archives: {
      'linux-x64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-linux-x64.tar.gz`, sha256: '87245483164e626bcc267117435d5642609c53df37a26cc51d9545cc9956b49a' },
      'linux-arm64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-linux-arm64.tar.gz`, sha256: 'bf65da170e4379961830989f2ae8e56cc537797ff836568da955ea66a267a7fd' },
      'alpine-x64': { url: `${NODE_UNOFFICIAL}/v24.23.0/node-v24.23.0-linux-x64-musl.tar.gz`, sha256: 'b666e8f21e391b25e6b88624b3a90aa73aab995a9e045f51c7c06564b12bac18' },
      'alpine-arm64': { url: `${NODE_UNOFFICIAL}/v24.23.0/node-v24.23.0-linux-arm64-musl.tar.gz`, sha256: 'e2e982c569bf36632c4ea1588512683479820e85e5bb15918ee1817f269f50e5' },
      'darwin-x64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-darwin-x64.tar.gz`, sha256: 'fea7684ed898b204119a840a8283e7062eb61c5a185c1965996d2ebfc36ef666' },
      'darwin-arm64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-darwin-arm64.tar.gz`, sha256: 'fceeebf57c1f4f18aa6aa92114e60e3a55fa8a31210fffac52a2886b24a957c6' },
      'win32-x64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-win-x64.zip`, sha256: '7f8cb5585b380e593928948c25f94dedea987f5f5a8d51fbbf3b2a1511cc8772' },
      'win32-arm64': { url: `${NODE_DIST}/v24.23.0/node-v24.23.0-win-arm64.zip`, sha256: 'aae1d7736df4a9ba8d29aa4e15690b067f3444d19c1988ffddc9edfa7e9fc348' },
    },
  },
};

/** `electron` is absent when the executable is plain Node. */
export interface ElectronVersions { node: string; modules: string; napi: string; electron?: string }

/** The versions the installed Electron reports when run as Node. */
export function electronNodeVersions(electronPath: string = createRequire(import.meta.url)('electron')): ElectronVersions {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  const script = 'process.stdout.write(JSON.stringify({ node: process.versions.node, modules: process.versions.modules, napi: process.versions.napi, electron: process.versions.electron }))';
  const result = spawnSync(electronPath, ['-e', script], { env, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`${electronPath} -e failed (${result.status ?? result.error?.message}): ${result.stderr}`);
  return JSON.parse(result.stdout) as ElectronVersions;
}

/** Why `versions` (Electron's) has no pinned Node archives, or undefined when every target's archive is pinned for it. */
export function nodeReleaseProblem(versions: ElectronVersions, releases: PinnedReleases = NODE_RELEASES): string | undefined {
  const release = releases[versions.node];
  if (!release) return `Electron ${versions.electron} embeds Node ${versions.node}, which has no pinned archives in scripts/server-targets.ts NODE_RELEASES (pinned: ${Object.keys(releases).join(', ')}).`;
  if (release.modules !== versions.modules || release.napi !== versions.napi) {
    return `Electron ${versions.electron} embeds Node ${versions.node} with modules ${versions.modules} and napi ${versions.napi}, but NODE_RELEASES pins modules ${release.modules} and napi ${release.napi}.`;
  }
  const missing = Object.keys(SERVER_TARGETS).filter((target) => !release.archives[target]);
  if (missing.length) return `NODE_RELEASES ${versions.node} has no archive for ${missing.join(', ')}.`;
  if (!release.alpineImage) return `NODE_RELEASES ${versions.node} pins no alpineImage.`;
  return undefined;
}

/** The package file name of `target` at `version`: a .zip for Windows, unpacked there by tar.exe, else a .tar.gz. */
export function serverArtifact(target: string, version: string): string {
  return `damocles-server-${version}-${target}.${serverTarget(target).platform === 'win32' ? 'zip' : 'tar.gz'}`;
}

/** The spec of `target`; throws on a name SERVER_TARGETS does not hold. */
export function serverTarget(target: string): ServerTarget {
  if (!isServerTarget(target)) throw new Error(`Unknown server target ${target}; known: ${Object.keys(SERVER_TARGETS).join(', ')}`);
  return SERVER_TARGETS[target];
}

/** The pinned archive of `target` for Node `version`; throws when it is not pinned. */
export function nodeArchive(target: string, version: string, releases: PinnedReleases = NODE_RELEASES): NodeArchive {
  const archive = releases[version]?.archives[target];
  if (!archive) throw new Error(`No Node ${version} archive is pinned for ${target} in scripts/server-targets.ts.`);
  return archive;
}

/** The Node version the server packages bundle: Electron's, checked against the pinned archives. */
export function serverNodeVersion(): string {
  const versions = electronNodeVersions();
  const problem = nodeReleaseProblem(versions);
  if (problem) throw new Error(problem);
  return versions.node;
}

function main() {
  try {
    const version = serverNodeVersion();
    if (process.argv.includes('--github-outputs')) console.log(`version=${version}\nalpine-build-image=${NODE_RELEASES[version]?.alpineImage}\nalpine-target-image=${ALPINE_TARGET_IMAGE}`);
    else console.log(process.argv.includes('--node-version') ? version : `Electron's Node ${version} has pinned archives for all ${Object.keys(SERVER_TARGETS).length} server targets.`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

// Gated so importing the module never runs Electron.
if (isEntryPoint(import.meta.url)) main();

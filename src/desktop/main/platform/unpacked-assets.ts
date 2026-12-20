// Nothing on Windows loads @parcel/watcher and electron-builder.yml files leaves out its Windows prebuild, so this glob matches nothing there.
export const WATCHER_UNPACK = 'node_modules/@parcel/watcher-*/**';

// electron-builder.yml `asarUnpack` must equal this list; __tests__/app-paths.test.ts fails when they drift.
export const ASAR_UNPACK: readonly string[] = [
  // The unpacked bundles' module scope: without it Node takes the type of any package.json above the install folder.
  'dist/package.json',
  'dist/compass-worker.js',
  'dist/usage-stats-worker.js',
  'dist/sentinel.js',
  'dist/process-launcher-worker.js',
  'dist/memory-integrity-worker.js',
  'dist/session-meta-index-worker.js',
  'dist/voice-extract-worker.js',
  'dist/walk-child.js',
  'dist/diff-worker.js',
  // Main forks these from app.asar.unpacked, though a utility process can load its entry from app.asar (dist/core-host.js does).
  'dist/formatter-host.js',
  'dist/pty-host.js',
  // The pty host forks it as a file beside its own bundle.
  'dist/console-helper.js',
  'dist/quick-open-worker.js',
  'dist/watch-worker.js',
  'dist/pdf-merge-worker.js',
  // git and ssh execute the askpass scripts, which run the helper under the app's binary as Node.
  'dist/askpass-main.js',
  'dist/askpass/**',
  // git runs the credential helper scripts of the Git hosting accounts as files (src/core/scm/askpass/credential-config.ts).
  'dist/git-credential/**',
  // resources/bin/damocles runs it under the app's binary as Node from outside the app (docs/invariants.md "The damocles command").
  'dist/cli.js',
  'resources/grammars/**',
  // bash, zsh, fish and PowerShell read their integration scripts as real files.
  'resources/shell-integration/**',
  'python/**',
  // The compass worker runs from app.asar.unpacked/dist, so its one external resolves only from the unpacked node_modules.
  'node_modules/web-tree-sitter/**',
  // child_process.spawn cannot execute a file inside app.asar.
  'node_modules/@vscode/ripgrep-*/**',
  // The process launcher worker, the pty host and the console helper run from app.asar.unpacked/dist, so koffi's loader resolves only from the unpacked node_modules.
  'node_modules/koffi/**',
  // Native Node-API prebuilds; the @parcel/watcher JS loader stays inside the asar.
  'node_modules/@koromix/koffi-*/**',
  WATCHER_UNPACK,
  // node-pty's JS stays inside the asar: loaded from there, its spawn-helper path rewrite to app.asar.unpacked is correct.
  'node_modules/node-pty/prebuilds/**',
  // The Dev Containers CLI runs under the app's binary as Node with ELECTRON_NO_ASAR=1, which reads no file inside app.asar.
  'node_modules/@devcontainers/cli/**',
];

/** The ASAR_UNPACK globs that match files in a package built for `platform`. */
export function asarUnpackFor(platform: string): readonly string[] {
  return platform === 'win32' ? ASAR_UNPACK.filter((glob) => glob !== WATCHER_UNPACK) : ASAR_UNPACK;
}

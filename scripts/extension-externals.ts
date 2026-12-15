/**
 * Single source of truth for the extension bundle's esbuild `external` packages — the dependencies that
 * are deliberately NOT bundled into dist/extension.cjs (pure-ESM packages with import.meta, native
 * binaries, packages that must keep a single shared instance) and therefore reach the running extension
 * via `require()` / dynamic `import()`. Every entry except `vscode` (provided by the host) MUST ship in
 * the VSIX as real node_modules.
 *
 * `esbuild.config.ts` uses this for its `external` list, and `scripts/sync-vscodeignore.ts` derives the
 * `.vscodeignore` node_modules allowlist from it + each package's production-dependency closure. Keeping
 * the externals here — not duplicated in both files — is what stops the bundle and the VSIX from drifting
 * (the bug that previously left the default `pi` engine's deps out of the package).
 */
export const EXTENSION_EXTERNALS = [
  'vscode',
  // Node built-in SQLite (memory subsystem, Slice 1). A `node:`-prefixed builtin — esbuild
  // auto-externalizes it for platform:'node', and it has no node_modules to ship, so
  // sync-vscodeignore.ts skips `node:`-prefixed entries when deriving the VSIX allowlist.
  'node:sqlite',
  'zod',
  'web-tree-sitter',
  '@vscode/ripgrep',
  // pi agent harness — pure ESM with import.meta(.resolve); must stay external and ship as real
  // node_modules, loaded only via dynamic import() from CJS (blocker B2).
  '@earendil-works/pi-coding-agent',
  '@earendil-works/pi-agent-core',
  '@earendil-works/pi-ai',
  '@earendil-works/pi-tui',
  'jiti',
  'typebox',
  // pi's MCP client — pure ESM with subpath exports (`/oauth`); kept external and loaded only via
  // dynamic import() from CJS, mirroring the pi harness.
  '@earendil-works/pi-mcp',
  '@earendil-works/pi-mcp/*',
  // Patchright (patched Playwright, Apache-2.0) — the browser automation engine (Slice 1). CJS
  // `require('patchright')` from src/core/browser; must stay external and ship as real
  // node_modules (it spawns a Node driver subprocess from patchright-core via process.execPath —
  // esbuild bundling would break that path resolution). `patchright-core` (the driver package) flows
  // into the VSIX allowlist automatically via the production-dependency closure walk. NO browsers are
  // bundled — Chrome is launched via channel:'chrome'.
  'patchright',
  // koffi (native FFI), used by the Windows job objects of the process launcher and by the drive
  // mappings the walk process and the permission gate read (dos-devices.ts), and required lazily on
  // win32 only. Must stay external: koffi resolves its own .node out of a per-platform
  // `@koromix/koffi-<platform>-<arch>` package at runtime, which bundling would break. That
  // package is an optionalDependency of koffi, so the closure walk carries it and its .node into the
  // VSIX allowlist. Keep koffi itself in `optionalDependencies`: it has no musl prebuild and compiles
  // from source on Alpine, where nothing ever loads it, and the release workflow asserts its `.node`
  // is inside every win32 VSIX rather than trusting the install.
  'koffi',
  // @parcel/watcher resolves its native prebuild by package name (an optionalDependency the closure walk ships),
  // so it is never bundled; only macOS loads it (src/core/fsevents-hub.ts), and the release workflow asserts the
  // darwin VSIX holds it.
  '@parcel/watcher',
];

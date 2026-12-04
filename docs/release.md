# Releasing Damocles

This document describes how one tag turns into per-platform VSIXes and desktop installers, and how they reach GitHub Releases, the Visual Studio Marketplace and the Open VSX Registry.

## Overview

`.github/workflows/release.yml` runs when a tag matching `v*` is pushed, and as the dry run when started by hand ("Dry run"). It has sixteen jobs.

```
Before the apps are signed:
verify ─┬─ package (7 VSIX legs)
        ├─ remote-e2e (Windows and macOS target suites)
        ├─ reference-e2e
        └─ sign-browser-helper ─ package-server (8 server legs) ─┬─ e2e-desktop (26 shards)
                                                                 └─ package-desktop (5 installer legs) ─┬─ verify-desktop-install (deb, rpm, dmg)
                                                                                                        └─ desktop-update-test (linux-x64, mac-arm64)

After every job above has passed:
sign-windows ─┬─ verify-desktop-install-windows (nsis) ─────┬─ release-notes ─ attest ─ release
              └─ desktop-update-test-windows (win-arm64) ───┘
```

Every job that does not test the signed Windows files runs before `sign-windows`, so a run that fails such a check spends no SignPath quota on the apps. The one request made earlier is `sign-browser-helper`'s: the Windows server packages carry a signed `bin/helpers/browser.exe`, and each package's SHA-256 is sealed into `app.asar` before `sign-windows` runs, so a run that fails after `verify` still spends that request.

1. **`verify`** runs once on `ubuntu-latest` under Node 24. It first checks that the Git hosting OAuth app values are set, which a tag release needs (see the secrets paragraph below). After `npm ci` it fetches the grammars and wake models and uploads them as `fetched-assets` (see "The verify job"), checks the `package.json` version against the tag, then runs `npm run typecheck`, `npm run lint`, `npm test`, `npm run smoke:pi`, `node scripts/sync-vscodeignore.ts --check` and `node scripts/protocol-compat.ts --check`. All eight gates must pass before any packaging starts.
2. **`package`** builds one `.vsix` per VS Code target platform. There are seven targets: `win32-x64`, `win32-arm64`, `darwin-arm64`, `linux-x64`, `linux-arm64`, `alpine-x64`, `alpine-arm64`. There is no `darwin-x64` target, so an Intel Mac gets no artifact from the matrix. The matrix is `fail-fast: true`, so the first failing leg cancels the others. Each leg runs three integrity checks against the VSIX it produced, then uploads it as the artifact `vsix-<target>` with a 7 day retention and `if-no-files-found: error`.
3. **`package-server`** builds, verifies and self-tests one remote server package per target, Linux, Alpine, macOS and Windows on x64 and arm64, and uploads each as `server-<target>`. It waits for **`sign-browser-helper`**, which builds the Windows packages' `bin/helpers/browser.exe` for x64 and arm64 and has SignPath sign both; the Windows legs pack the signed copy once it proves to be the one they build. See "Server packages".
4. **`package-desktop`** builds the desktop installers, one leg per target: Windows x64 and arm64 (NSIS), macOS arm64 (dmg and zip), Linux x64 and arm64 (deb and rpm). Each leg packages, checks the package's contents and Electron fuses, runs the end-to-end suite against the packaged app, and uploads the leg's installers, blockmaps and `latest*.yml` as `desktop-<target>`; a Windows leg uploads its unpacked app instead. The matrix is `fail-fast: false`, so a failing leg does not cancel the others and one run reports every platform's result; `release` still needs every leg. See "Desktop installers" below.
5. **`sign-windows`** waits for `verify`, `package`, `package-desktop`, `e2e-desktop`, `remote-e2e`, `reference-e2e`, `verify-desktop-install` and `desktop-update-test`, then signs both Windows apps through SignPath (each app's `Damocles.exe` and its `resources/app.asar.unpacked/dist/askpass/ssh-askpass.exe`), builds their installers from the signed apps, signs those, rebuilds their update feeds from the signed files, and uploads `desktop-win-x64` and `desktop-win-arm64`. See docs/desktop-signing.md "The signing job structure".
6. **`e2e-desktop`** runs the dev end-to-end suite on the same five targets and runners, in parallel with `package-desktop` once `package-server` has passed, split into Playwright shards. See "Desktop end-to-end suite".
7. **`remote-e2e`** calls `remote-e2e-nightly.yml`, the remote suites against a Windows and a macOS runner's own sshd, and **`reference-e2e`** runs `daemon-upgrade.spec.ts` against the reference server package on the Docker fixtures. Both need only `verify`. See "Remote end-to-end suites".
8. **`verify-desktop-install`** and **`verify-desktop-install-windows`** install those installers on fresh runners and launch them. The first takes the macOS and Linux legs and runs before signing; the second takes the Windows leg, on the signed installer. Both run the same steps (a YAML anchor in the workflow). See "Install verification".
9. **`desktop-update-test`** and **`desktop-update-test-windows`** install version N and update it to a locally served N+1, split the same way. See "Update tests".
10. **`release-notes`** downloads the `vsix-*`, `desktop-*` and `server-*` artifacts, checks that all seven VSIXes, every desktop artifact and all eight server packages are there, and writes the release notes from `CHANGELOG.md` (see "Tagging a release") as the `release-notes` artifact. It runs on the dry run too.
11. **`attest`** (tag runs only) downloads the same artifacts and creates a GitHub build provenance attestation for every file the release attaches. See "Provenance and checksums".
12. **`release`** (tag runs only) runs only when every job above passed. It downloads the `vsix-*`, `desktop-*` and `server-*` artifacts into `dist-artifacts/` and the release notes, writes `SHA256SUMS` over them, creates one GitHub Release with all of them and `SHA256SUMS` attached, and publishes each VSIX to the Visual Studio Marketplace (gated on `VSCE_PAT`) and to the Open VSX Registry (gated on `OVSX_PAT`).

Each publish step is gated independently. When one secret is unset, that step is skipped without failing the run, and the GitHub Release still carries every VSIX, installer and server package.

The workflow's `GITHUB_TOKEN` is read-only (`permissions: contents: read`), and every checkout sets `persist-credentials: false`, so no build step, and no dependency install script, can push or move a tag. Four jobs widen the token for themselves only: `sign-browser-helper` and `sign-windows` get `actions: read`, with which SignPath's action reads the run's job details and artifacts, `attest` gets `id-token: write` and `attestations: write`, and `release` gets `contents: write`, which `gh release create` uses through `GH_TOKEN: ${{ github.token }}`. No personal access token is involved. The repository secrets are `VSCE_PAT` and `OVSX_PAT`, which only `release` reads, in its Visual Studio Marketplace and Open VSX publish steps; `SIGNPATH_API_TOKEN`, which only `sign-browser-helper` and `sign-windows` read, in their SignPath signing steps; and `DAMOCLES_FORGE_GITHUB_CLIENT_SECRET`, the built-in GitHub OAuth app's client secret, which only `package-desktop`'s "Build desktop" step reads. The two client ids, `DAMOCLES_FORGE_GITHUB_CLIENT_ID` and `DAMOCLES_FORGE_GITLAB_CLIENT_ID`, are repository variables (Settings > Secrets and variables > Actions > Variables), not secrets, and the same step reads them; docs/git-hosting.md "Building Damocles with OAuth apps" describes the apps. A tag release fails in `verify` when any of the three is unset; a manual run warns and builds without them, and its github.com and gitlab.com sign-in then lacks the routes they enable. `release` and `sign-windows` install with `npm ci --ignore-scripts`, and `sign-browser-helper` installs nothing, since `scripts/browser-helper.ts` imports only Node built-ins. A `PAT` repository secret left from earlier releases is not read; delete it. No other job reads a secret: `verify`'s check is given only whether the client secret is set. Every `uses:` is pinned to a full commit SHA with its version in a trailing comment, Dependabot's `github-actions` updates keep those pins current, and `scripts/__tests__/release-targets.test.ts` fails on a tag or branch pin.

Per-platform VSIXes are required because `@vscode/ripgrep` resolves its binary from a per-platform optional dependency (`@vscode/ripgrep-win32-x64`, `@vscode/ripgrep-linux-arm64`, and so on). `npm ci` installs only the one matching the build machine, so a single universal VSIX would carry only the publisher's host binary and would ship no working ripgrep for any other platform. Damocles calls ripgrep for `@` file autocomplete.

## The verify job

The eight gates, in workflow order, with the step name the Actions log shows:

| Step name | What it runs |
| --- | --- |
| Check the Git hosting OAuth app values | on a pushed tag, exits 1 with an `::error::` naming each of `DAMOCLES_FORGE_GITHUB_CLIENT_ID`, `DAMOCLES_FORGE_GITHUB_CLIENT_SECRET` and `DAMOCLES_FORGE_GITLAB_CLIENT_ID` that is empty; on a manual run it emits a `::warning::` instead. It receives only whether each is set, never a value |
| Verify package.json version matches tag | compares `node -p "require('./package.json').version"` against `${GITHUB_REF_NAME#v}` and exits 1 when they differ |
| Typecheck | `npm run typecheck` |
| Lint | `npm run lint`: ESLint and stylelint with `--max-warnings 0`, so any warning fails it; ESLint also enforces that core code never imports `vscode` or `electron` |
| Test | `npm test` |
| Smoke test pi runtime contract | `npm run smoke:pi` |
| Verify .vscodeignore allowlist is in sync | `node scripts/sync-vscodeignore.ts --check` |
| Protocol compatibility | `node scripts/protocol-compat.ts --check`: the committed `src/remote/protocol-snapshot.json` matches the wire's contracts, so a tag on a commit no pull request checked cannot ship a stale snapshot |

Before the gates, the "Fetch the grammars and wake models" step runs `npm run fetch:assets` and uploads the tree-sitter `.wasm` grammars (from `tree-sitter-wasms` through `npm pack`) and the five wake model files (the int8 `.onnx` encoder, decoder and joiner, `tokens.txt` and `bpe.model`, extracted with the system `tar` from the sherpa-onnx `kws-models` release archive; the archive and each file are checked against the size and SHA-256 in `MODEL_MANIFEST.json`'s `wake_model`) as the artifact `fetched-assets`, kept one day. Every `package`, `package-desktop`, `e2e-desktop`, `sign-windows` and `reference-e2e` job, and both jobs of `remote-e2e`, downloads it before its first build or test, so the `fetch:assets` their npm scripts run finds every file present and downloads nothing. A run therefore fetches these files once: an outage of their hosts fails `verify` alone, before any packaging starts. Other hosts are still reached later: `package-server` and the remote suites download the Node of each server package from nodejs.org (or unofficial-builds.nodejs.org), `sign-browser-helper`, the Windows `package-server` legs and every Windows desktop build download the pinned zig from ziglang.org ("Server packages"), and the remote suites' fixture images install from Docker Hub and the Ubuntu, Alpine and CentOS vault package mirrors. `test:remote` builds only the images and packages its selected specs need, so `reference-e2e` reaches Docker Hub and the Ubuntu mirror alone. `scripts/__tests__/release-targets.test.ts` fails when a job that builds or tests does not restore the artifact first.

`npm run smoke:pi` runs `scripts/pi-smoke.ts`, which imports pi for real with no auth and no network. It asserts that every pi subpath the extension resolves is reachable from the installed `node_modules`, that `ModelRuntime.prototype.completeSimple` is a function, and that an agent dir seeded with `compaction.enabled=false` yields a session with auto-compaction off. Like every script in `scripts/`, it is TypeScript that Node runs by stripping types, so it needs Node 22.18 or later to run at all; the job pins Node 24.

`node scripts/sync-vscodeignore.ts --check` is a staleness gate on the committed `.vscodeignore`. It is described under "How `.vscodeignore` is built" below.

## How the matrix works

`scripts/release-targets.ts` owns the packaging-relevant columns. `RELEASE_TARGETS` maps each target key to its `rgPkg` and `rgBin`, and the Linux and Alpine entries also carry `arch` and `libc`. Read that file for the per-target values rather than a table here, which would rot.

Actions resolves `strategy.matrix` before any JavaScript could run, so the workflow cannot import that module and keeps its own static copy of the same data. `scripts/__tests__/release-targets.test.ts` parses the workflow and fails when the two disagree on the target set, on any `rgPkg` or `rgBin`, on the size floor, or on which targets are containerised. That test is the only thing standing between a renamed ripgrep package and a silently broken release artifact, and `npm test` in the `verify` job runs it.

The shape of the matrix:

- Each target runs on a runner whose OS and CPU architecture match it, so `npm ci` picks the host-matching optional dependencies natively. No cross-install flags, and no per-OS special cases for native build tooling such as `@rollup/rollup-*` or `@swc/core-*`.
- `alpine-x64` and `alpine-arm64` run on `ubuntu-latest` and `ubuntu-24.04-arm` respectively, but build inside a `node:24-alpine` Docker container mounted on the host workspace. The container installs `git python3 make g++ libc6-compat` with `apk`, copies `/work` to `/build`, runs `npm ci` and `vsce package` there, and copies the VSIX back to the host, which uploads it. Building against musl libc in the container is what makes the artifact loadable on an Alpine host.
- The workflow matrix carries four columns the targets file does not: `runner`, `alpineContainer`, `nativeAsset`, and `nativeReason`. `nativeAsset` is the koffi `.node` binary on the two `win32` targets and `dist/sentinel.js` on the other five.

Packaging is plain `npm run package -- --target <target> --out "$VSIX_NAME"`, with no `--no-dependencies`. The `package` script runs `vsce package`. `@vscode/vsce` and `ovsx` are exact-pinned devDependencies, so every packaging and publishing step runs the version in `package-lock.json`. The `release` job installs them with `npm ci --ignore-scripts` and calls `node_modules/.bin/vsce` and `node_modules/.bin/ovsx`, so no install script runs in the job that holds `VSCE_PAT` and `OVSX_PAT`. `VSIX_NAME` is `damocles-<target>-<tag>.vsix`. There is no separate `npm run build` step, because `vscode:prepublish` runs `node scripts/sync-vscodeignore.ts && npm run build` for every `vsce package` invocation.

## How `.vscodeignore` is built

`.vscodeignore` excludes `node_modules/**` and then re-includes an allowlist that `scripts/sync-vscodeignore.ts` generates between two marker comments (it generates the dist block the same way, below). The script derives the allowlist from `EXTENSION_EXTERNALS` in `scripts/extension-externals.ts`, dropping `vscode` and any `node:` builtin, and walks each remaining package's installed production dependency closure, skipping the optional peers `UNREACHABLE_OPTIONAL_PEERS` names because no shipped code loads them. Packages that declare `os` or `cpu` collapse to a platform-family glob, so `@vscode/ripgrep-win32-x64` becomes `!node_modules/@vscode/ripgrep-*/**` and the generated block stays platform-neutral. Large pure-runtime packages are narrowed further to per-extension globs plus their license and notice files (`isLicenseFile`), which MIT and Apache-2.0 require to ship with every copy, and the script throws when a narrowed package contains a file extension that is in neither its keep set nor its reviewed-dead set.

Two consequences for the pipeline:

- The `verify` job runs `node scripts/sync-vscodeignore.ts --check`, which exits 1 when the committed block differs from what the script would generate. That catches a hand-edited or forgotten `.vscodeignore`. It runs on one platform so it fails fast, before the matrix starts.
- Every matrix leg regenerates the block in place through `vscode:prepublish`, because each build machine installs a different set of optional native packages. Packaging therefore never fails on benign cross-OS closure differences, and the committed file only has to be correct for the platform it was generated on.

SQLite uses Node's built-in `node:sqlite`, so no WASM or native SQLite module is bundled.

### Keeping the desktop app out of the VSIX

The desktop app shares the repository, so the VSIX must exclude its build output, packaging config, end-to-end suite and dependencies. Two checks enforce this:

- `DESKTOP_EXCLUDE_RULES` in `scripts/sync-vscodeignore.ts` lists the `.vscodeignore` lines that do it: the Monaco editor (`dist/webview/assets/monaco-*`), `dist/desktop/**`, `dist/desktop-shell/**`, Damocles Core's bundle (`dist/core-host.js`), the loopback daemon and its terminal host, which only dev and e2e runs use (`dist/daemon.js`, `dist/terminal-host.js`), the formatter and pty hosts and the Quick Open and watch workers (`dist/formatter-host.js`, `dist/pty-host.js`, `dist/quick-open-worker.js`, `dist/watch-worker.js`), `dist-desktop/**` (electron-builder output), `e2e/**`, `dist/e2e*/**` (Playwright output and the second-process helper), `build/**` (the Linux package files and icons, the macOS Icon Composer icon and the Windows installer script), `types/**` (typecheck-only stubs), `electron-builder.yml`, every Playwright config (`playwright.*.config.ts`), `vite.shell.config.ts`, the Windows icon (`resources/icon.ico`), the terminal's shell integration scripts (`resources/shell-integration/**`) and `**/*.log`. `--check` exits 1 when a rule is missing, or when a negation other than the generated `!node_modules/` block, the generated dist block's exact file paths or a root file name such as `!README.md` could re-include one of these files, because vsce keeps any file a negation matches.

The script also generates a second marked block for `dist/`: it excludes every file there (`dist/*` and `dist/!(webview)/**`) and re-includes by exact path `dist/package.json` and the extension bundles `scripts/extension-bundles.ts` names, the same list `esbuild.config.ts` builds. `dist/webview/` keeps its own rules. So the desktop CLI and server helpers, and any scratch file a local run leaves in `dist/`, never reach a VSIX built on a developer's machine.
- `DESKTOP_ONLY_PACKAGES` and `DESKTOP_ONLY_PACKAGE_PREFIXES` name the packages only the desktop app uses: `electron`, `electron-updater`, `@parcel/watcher` and its `@parcel/watcher-*` prebuilds, `node-pty`, `monaco-editor`, every `@xterm/*` package, the `@fontsource-variable/geist`, `@fontsource-variable/geist-mono` and `@fontsource-variable/inter` fonts, `@playwright/test`, `playwright`, `playwright-core`, `electron-builder`, `app-builder-lib`, `app-builder-bin`, `dmg-builder` and every `@electron/*` package. Generating the allowlist throws when one of them enters the extension's dependency closure.

Both rule lists also drive `--check-vsix-listing <file> --vsix <vsix>`, which reads a built VSIX's `unzip -Z1` listing and exits 1 on any entry they match. It also keeps the VSIX's CommonJS scope: the listing must hold `extension/package.json`, the entry its `main` names and `extension/dist/package.json` (`requiredVsixEntries`), and the `dist/package.json` it reads from the VSIX must declare `"type": "commonjs"` (`vsixScopeProblems`). Without that file the manifest's `"type": "module"` makes the workers in `dist/` load as ES modules and fail on `require`, while `extension.cjs` still activates. The `package` job runs it on every VSIX, so the check sees what vsce actually packed, not only what `.vscodeignore` says. To run it locally:

```bash
npm run package -- --target win32-x64 --out /tmp/damocles.vsix
unzip -Z1 /tmp/damocles.vsix > /tmp/listing.txt
node scripts/sync-vscodeignore.ts --check-vsix-listing /tmp/listing.txt --vsix /tmp/damocles.vsix
```

## Per-VSIX verification

Every matrix leg runs three integrity steps against the VSIX it just produced. The names in bold below appear verbatim in `.github/workflows/release.yml` and in the Actions log, so grep for one to find the step.

**Verify VSIX bundles the ripgrep binary** writes `unzip -l "$VSIX_NAME"` to a temp file and fixed-string greps it for the target's ripgrep binary, then applies the size floor:

```bash
rg_expected="extension/node_modules/@vscode/${{ matrix.rgPkg }}/bin/${{ matrix.rgBin }}"
grep -qF "$rg_expected" "$listing" || fail
size=$(wc -c < "$VSIX_NAME")
[ "$size" -ge 30000000 ] || fail
```

**Verify VSIX bundles this target's shell-cleanup asset** greps the same listing for `extension/${{ matrix.nativeAsset }}`. On `win32-x64` and `win32-arm64` that is the koffi native module Damocles uses for job objects, without which a stopped command's background jobs survive. On the other five targets it is `dist/sentinel.js`, without which a closed panel leaves process groups running. Both failure messages print the full VSIX listing before exiting 1.

**Verify VSIX carries no desktop-only file** runs `node scripts/sync-vscodeignore.ts --check-vsix-listing` on the VSIX listing and the VSIX, which also checks its CommonJS scope (see "Keeping the desktop app out of the VSIX"). Every leg sets up Node 24 first, the Alpine legs included, because running a `.ts` script needs Node 22.18 or later; the Alpine legs set it up without the npm cache, since their host runs no npm and the listing mode reads no `node_modules`.

The ripgrep check proves the target-specific binary is present at the path the runtime resolves. The asset check proves the build produced this target's shell-cleanup asset rather than another target's, which the ripgrep check cannot see because `alpine-x64` and `linux-x64` share a `rgPkg`.

### The size floor

The floor is `30000000` bytes, written as a literal in the "Verify VSIX bundles the ripgrep binary" step and as `MIN_VSIX_BYTES = 30_000_000` in `scripts/release-targets.ts`. `scripts/__tests__/release-targets.test.ts` extracts the literal from the workflow and asserts it equals `MIN_VSIX_BYTES`, so the two cannot drift.

What the floor catches is one failure class: a VSIX that `vsce` produced with no `node_modules/` at all, from a stray `--no-dependencies` flag or a `.vscodeignore` whose allowlist stopped matching. Such an artifact is a few MB and every content check on it would also fail, but the size check reports it in one number instead of one missing path.

The floor is deliberately slack, not a tight bound. A measurement to anchor it: the locally built `damocles-2.26.0.vsix` is 55,685,876 bytes, from `wc -c < damocles-2.26.0.vsix`, which puts the floor at roughly 54 percent of it. VSIXes are gitignored, so that file is not in a fresh clone and you have to build one to repeat the measurement. That headroom exists because artifact size tracks dependency churn rather than anything Damocles controls, and a pi upgrade can move it in either direction. Measure the artifact you have before raising the floor, and do not set the new value close to that measurement.

## Verifying a VSIX locally

Build on the matching host OS. Cross-install is not supported here, because of both the ripgrep optional dependency and native build tooling such as Rollup.

```bash
npm ci
npm run package -- --target <target> --out /tmp/damocles-<target>.vsix
unzip -l /tmp/damocles-<target>.vsix | grep -F "extension/node_modules/@vscode/<rgPkg>/bin/<rgBin>"
unzip -l /tmp/damocles-<target>.vsix | grep -F "extension/<nativeAsset>"
```

Take `<rgPkg>` and `<rgBin>` from `RELEASE_TARGETS` in `scripts/release-targets.ts`, and `<nativeAsset>` from the workflow matrix entry for the target. There is no `npm run build` line because `vsce package` runs `vscode:prepublish`, which syncs `.vscodeignore` and builds.

For the two Alpine targets, run the same sequence inside `docker run --rm -v $PWD:/work -w /work node:24-alpine sh -c '...'`.

### From Windows, without a matching host

`npm run package:linux-wsl` runs `scripts/package-wsl.ts`. It copies the tracked working tree into a WSL distro and runs the same `npm ci` and `npm run package -- --target <target>` there, then applies the ripgrep path check and the `MIN_VSIX_BYTES` size check to the artifact it copies back to the repo root. It does not run the shell-cleanup asset check; that one stays in the workflow.

It exists because `@vscode/ripgrep` resolves its binary from a per-platform optional dependency, so a Windows `npm install` leaves `rg.exe` and nothing for Linux, and the Unix executable bit cannot survive an NTFS round-trip.

```bash
npm run package:linux-wsl                                        # linux-x64, default distro
npm run package:linux-wsl -- --target linux-arm64 --distro Ubuntu
npm run package:linux-wsl -- --help
```

The supported targets are `WSL_TARGETS`, the `RELEASE_TARGETS` entries that declare an `arch` and a `libc`: `linux-x64`, `linux-arm64`, `alpine-x64`, `alpine-arm64`. The default is `linux-x64`.

Files come from `git ls-files` for the path list and from the working tree for the content, so uncommitted edits are packed, and the two gitignored fetched asset directories are copied too so `fetch:assets` does not re-download them. The build happens in `$HOME/.damocles-vsix-build` inside the distro, which the script deletes once the checks pass. The distro needs Node 24 or later, on `PATH` or through nvm: the build uses nvm's Node 24 when nvm is installed and stops before `npm ci` on an older Node (`WSL_NODE_SETUP` in `scripts/wsl-node.ts`, which `dist:linux-wsl` runs too), since the build's scripts are TypeScript that Node 22.18 or later runs.

The distro has to match the target. The script probes `uname -m` and the `ID` field of `/etc/os-release`, and refuses an `alpine-*` target on a glibc distro or a `*-arm64` target on an x64 distro. Neither the ripgrep check nor the size check can see a libc or architecture mismatch, because `alpine-x64` reuses the glibc ripgrep package name, so a mismatched artifact would pass both and then fail to load on the host you meant to test. Use the release workflow for targets your machine cannot build.

## Desktop installers

`package-desktop` has one leg per desktop target, each on the runner its VSIX counterpart uses, so `npm ci` installs that platform's native prebuilds (ripgrep, koffi, `@parcel/watcher`) natively. `DESKTOP_TARGETS` in `scripts/release-targets.ts` holds each leg's runner, platform, arch, Windows channel, packaged app path and artifact names, and `scripts/__tests__/release-targets.test.ts` fails when the workflow matrix, that module or `electron-builder.yml` disagree.

| Leg | Runner | Artifacts (`<v>` is the version) |
| --- | --- | --- |
| `win-x64` | `windows-latest` | `Damocles-Setup-<v>-x64.exe`, its `.blockmap`, `latest-x64.yml` |
| `win-arm64` | `windows-11-arm` | `Damocles-Setup-<v>-arm64.exe`, its `.blockmap`, `latest-arm64.yml` |
| `mac-arm64` | `macos-latest` | `Damocles-<v>-arm64.dmg`, `Damocles-<v>-arm64.zip`, their `.blockmap`s, `latest-mac.yml` |
| `linux-x64` | `ubuntu-latest` | `damocles_<v>_amd64.deb`, `damocles-<v>.x86_64.rpm`, `latest-linux.yml` |
| `linux-arm64` | `ubuntu-24.04-arm` | `damocles_<v>_arm64.deb`, `damocles-<v>.aarch64.rpm`, `latest-linux-arm64.yml` |

Each leg runs, in order:

1. Linux only: `apt-get install rpm xvfb`. electron-builder needs `rpmbuild` for the rpm target, and the packaged-app suite runs under `xvfb-run`.
2. `npm ci`, then the `fetched-assets` download.
3. `npm run build` and `npm run build:desktop`. On Windows the desktop build also compiles `dist/askpass/ssh-askpass.exe`, the SSH_ASKPASS Windows ssh runs, from `resources/askpass/ssh-askpass.cs` with .NET Framework 4's `%SystemRoot%\Microsoft.NET\Framework64\v4.0.30319\csc.exe` (`scripts/askpass-trampoline.ts`), with `ProductName` `Damocles`, `FileVersion` the version and `ProductVersion` its four-part form, as `Damocles.exe` has them. A prerelease version's `FileVersion` is its `x.y.z` part, since csc takes numbers only there (CS1607 under `/warnaserror+`); SignPath refuses a prerelease anyway (`docs/desktop-signing.md`). A Windows build without `csc.exe` fails; other platforms skip it. A Windows desktop build also writes the checkout's `dist/server-bin/helpers/browser.exe` with the pinned zig (`writeCheckoutBrowserHelper`, "Server packages"), which only a checkout's loopback daemon uses and the package never ships. `verify-desktop-package.ts` fails a Windows app without it, or with a file that is not a PE executable.
4. electron-builder, always with `--publish never`. Without it electron-builder publishes by itself when it detects a CI tag build, and races the `release` job. Every call also names its targets (`nsis`, `dmg zip`, `deb rpm`), because the `arch` lists in `electron-builder.yml` would otherwise add architectures the runner cannot build.
   - Windows: **Build unpacked Windows app** runs `electron-builder --win nsis --<arch>`. The leg runs the checks below on the unpacked app and uploads it; the `sign-windows` job signs it, builds the installer from it with `--prepackaged` and signs that (docs/desktop-signing.md "The signing job structure"), so the released installer holds the exact tree that passed the checks. The unsigned installer this step writes is never uploaded. The step must name the `nsis` target rather than `--dir`: electron-builder writes `resources/app-update.yml`, the installed app's update feed, only after packing for an NSIS target, and `--prepackaged` skips packing.
   - macOS and Linux: **Build macOS and Linux installers** builds the installers in one step and leaves the unpacked app beside them.
   - Windows update channel: both Windows builds pass `-c.publish.channel=latest-<arch>`. Without it both arches would write `latest.yml` and one would overwrite the other in the release. The app requests the same channel (`latest-${process.arch}`). macOS and Linux keep electron-updater's default feed names, which already differ per arch.
5. **Verify desktop package integrity and fuses**: `node scripts/verify-desktop-package.ts --platform <os> --arch <arch> --app <unpacked app>`. It checks the packed `package.json` (`main` is `dist/desktop/main.js`, `type` is `commonjs` from `extraMetadata.type`, the version is the repo's and it carries no devDependencies), the bundles' scope file `app.asar.unpacked/dist/package.json`, which must declare `"type": "commonjs"` (`checkDistScope`, the "dist scope" line) because Node loads the unpacked workers from outside the archive's manifest, the ripgrep binary for the platform, every grammar `.wasm`, the Python voice package with its wake models, the scripts main runs in another process or thread (`compass-worker.js`, `usage-stats-worker.js`, `process-launcher-worker.js`, `memory-integrity-worker.js`, `session-meta-index-worker.js`, `voice-extract-worker.js`, `walk-child.js`, `diff-worker.js`, `quick-open-worker.js`, `watch-worker.js`, `sentinel.js`, `formatter-host.js`, `pty-host.js`, `askpass-main.js`, and the damocles command's `cli.js`: every `dist/*.js` in `ASAR_UNPACK`), the unpacked tree against `ASAR_UNPACK` for the platform, so the Dev Containers CLI (`node_modules/@devcontainers/cli/**`) is unpacked, the damocles command's `resources/bin` scripts (`damocles` an LF sh script, mode 0755 where the file system keeps modes, and `damocles.cmd` a CRLF batch file that turns delayed expansion off), Damocles Core's bundle `dist/core-host.js` inside `app.asar` with no unpacked copy (a utility process loads it from the archive, so it stays under asar integrity), koffi on Windows, the `@parcel/watcher` prebuild on macOS and Linux and its absence on Windows, node-pty's prebuild for the target alone with no debug symbols or native sources (`spawn-helper` mode 0755, and `codesign -v` on each native binary on macOS), the bash, zsh and fish shell integration scripts with LF line endings, the packed `dist/desktop/CHANGELOG.md`, which must equal the repo's and hold the version's `## [x.y.z] - ` section with notes under it (outside a tag run, the `## [Unreleased]` section while the changelog has one), and the license notices (`LICENSE` and `THIRD-PARTY-NOTICES.md` in `app.asar`, Monaco's `ThirdPartyNotices.txt` in the resources directory), the `damocles://` registration (the macOS `Info.plist`'s `CFBundleURLTypes`, the `.desktop` file inside the Linux leg's deb and rpm, read through `dpkg-deb` and `rpm2cpio`, and on Windows the packed main bundle's `setAsDefaultProtocolClient` call, which must pass `--` before the link), the built-in themes (`dist/desktop-shell/themes` holds exactly the files of `resources/themes`, each with the repo's bytes, and `app.asar` holds no second copy under `resources/themes`), the absence of the theme validator (`dist/theme-validate.js` and `dist/theme-validate/`, which only the community store's CI runs), then reads the Electron fuses back from the built binary with `@electron/fuses` and fails unless they match docs/invariants.md exactly: `runAsNode` on, `enableCookieEncryption` on, `enableEmbeddedAsarIntegrityValidation` on, `onlyLoadAppFromAsar` on, `enableNodeOptionsEnvironmentVariable` off, `enableNodeCliInspectArguments` off, `grantFileProtocolExtraPrivileges` off.
6. **End-to-end suite against the packaged app**: `npm run test:desktop:packaged` with `DAMOCLES_E2E_PACKAGED_APP` set to the packaged executable. The test harness reads that variable; the app never does. Linux makes the packaged app's `chrome-sandbox` root-owned and setuid first, for the reason in "Desktop end-to-end suite".
   On Windows, **Verify the tested Windows app is still clean** then runs the integrity check again, because `sign-windows` signs and packs the directory the suite just ran from, and the check fails on runtime leftovers such as `__pycache__` in the Python package.
7. **Verify this leg's release artifacts** (macOS and Linux; `sign-windows` runs it for Windows): `node scripts/release-targets.ts --check-desktop-artifacts <target> dist-desktop` fails when an artifact in `DESKTOP_TARGETS` is missing or electron-builder wrote one under a name the module does not list.
8. The `win-arm64`, `mac-arm64` and `linux-x64` legs build version N+1 for the update test (see "Update tests") into `dist-desktop/next`.
9. macOS and Linux upload `desktop-<target>`: only installers, blockmaps and `latest*.yml`. Windows uploads the unpacked app as `unpacked-<target>` for `sign-windows`, which uploads `desktop-<target>` with the signed installer. Otherwise the unpacked app, `builder-debug.yml` and `builder-effective-config.yaml` never leave the runner. Unless the job was cancelled, the packaged-app suite's Playwright report uploads as `e2e-report-<target>`, from `dist/e2e-report/packaged` and `dist/e2e-results/packaged`.

## Server packages

`package-server` builds one server package per remote target: the daemon and Damocles Core bundles, the git credential relay helpers (`dist/git-credential/`), the Node the shipped Electron embeds, and the production `node_modules` closure of the desktop externals for that target. `SERVER_TARGETS` in `scripts/server-targets.ts` holds each leg's runner, its native npm packages and its node-pty prebuild, and `NODE_RELEASES` pins every Node archive by the SHA-256 in that release's `SHASUMS256.txt` (nodejs.org, or unofficial-builds.nodejs.org for musl) and the `node:<version>-alpine` image the Alpine legs build in by its multi-arch index digest. `verify` runs `node scripts/server-targets.ts --github-outputs`, which runs the installed Electron as Node and fails when its Node has no pinned archives or image; the step assigns its output on a line of its own, so that failure fails the step. Every leg takes the version from there, and the Alpine legs the build image and `ALPINE_TARGET_IMAGE`, a clean `alpine` pinned by digest. An Alpine host needs `libstdc++` and `libgcc` (`ALPINE_PREREQUISITES`), which the musl Node and node-pty link against.

Every package also carries the Claude subscription plugin (`@gotgenes/pi-anthropic-auth`, MIT) in `dist/subscription-plugin/`: its `package.json`, `LICENSE` and `src/` at the commit `src/core/pi-session/subscription-pin.json` pins, which `SUBSCRIPTION_SOURCE` (the copy this computer installs) reads too. `scripts/subscription-plugin.ts` takes them from GitHub's archive of that commit into `dist/server-packages/.cache/` and accepts them only when their digest (one SHA-256 over each file's path and SHA-256, in path order) equals the pinned `pluginSha256`, so the build fails on any other content; the server build vendors them into the staged `dist/` and the desktop build into the checkout's `dist/`, where the loopback daemon's core finds them. A daemon's core loads that copy and never downloads one ("Remote daemon and wire" in `docs/invariants.md`). Bumping the plugin changes the commit and the digest together: the build refuses the old digest and prints the new one. Neither the desktop package nor the VSIX ships it.

| Leg | Runner | Package |
| --- | --- | --- |
| `linux-x64`, `alpine-x64` | `ubuntu-latest` | `damocles-server-<v>-<target>.tar.gz` |
| `linux-arm64`, `alpine-arm64` | `ubuntu-24.04-arm` | `damocles-server-<v>-<target>.tar.gz` |
| `darwin-x64` | `macos-15-intel` | `damocles-server-<v>-darwin-x64.tar.gz` |
| `darwin-arm64` | `macos-latest` | `damocles-server-<v>-darwin-arm64.tar.gz` |
| `win32-x64` | `windows-latest` | `damocles-server-<v>-win32-x64.zip` |
| `win32-arm64` | `windows-11-arm` | `damocles-server-<v>-win32-arm64.zip` |

A package's `server-package.json` names the app `version` and the package's `serverVersion`, `<version>+<build>`, which a host installs it as (`<server version>-<target>`, "Remote daemon and wire" in `docs/invariants.md`). `<build>` is the first 12 lowercase hex digits of SHA-256 over every entry of the package but `server-package.json`, sorted by path, each as `<path>\0<mode octal>\0<SHA-256 of its data>\n`, then `server-package.json\0<JSON of its other fields>\n` (`build-server.ts` `packageBuild`), so it covers everything that runs, Node, the natives and the signed `browser.exe` included, uncommitted changes too, and the same inputs give the same build. The text files copied from the checkout's root (`ROOT_FILES`, `ROOT_FOLDERS`) ship with LF whatever line ends git checked out, and a file with a NUL in its first 8000 bytes (git's binary test, so the grammars' `.wasm`) byte for byte, so the checkout's line ends do not change the build; a `linux-x64` build from a Windows checkout and from a WSL clone of one commit, each after `npm ci`, gave one build. The build refuses a `package.json` version holding a `+` and a server version the handshake would refuse. The manifest names each package's `serverVersion` and a top-level `published`, true only from `--write-manifest`: the dev manifest a local `build:server` writes is unpublished, so the hosts of such a build get its packages from this computer and never download. Release asset names, their URLs and the app's server cache stay keyed by the app version.

A release can require servers to update. `src/desktop/main/remote/server-requirement.ts` holds `SERVER_REQUIREMENT`, `null` or `{ minimumServerVersion, graceHours }`: a server whose app version (its build ignored) is below `minimumServerVersion` must switch within `graceHours` of the app first seeing it on a host, with reminders, a 15-minute countdown and a switch with no confirmation at the deadline ("Remote daemon and wire" in `docs/invariants.md`). To raise it, set `minimumServerVersion` to the lowest version servers may keep running, which may be the release's own version and never a later one, and `graceHours` above 0 and at most 168, in the commit the release is tagged on; leave it as it is in a release that requires nothing new, so a server skipped releases ago is still required to update. `build-server.ts` writes it into the manifest as `requirement` (`serverManifest`, which refuses a minimum above the version or a grace out of bounds) and into every package's `server-package.json` as `minimumServerVersion` (`packageInfo`), absent with no requirement, so it changes each package's build. `verify-server-package.ts` fails a package whose `minimumServerVersion` is not the source's (`minimumVersionProblems`), and `verify-desktop-package.ts` a packed manifest whose `requirement` is not (`checkServerManifest`). Raising the minimum also raises every host's security floor: each daemon of the release writes the minimum to `<install folder>/security-floor` when it starts, and from then on an app below it cannot start its own server on that host and shows that it must update. Only a requirement raises the floor, so an app rolled back to a version at or above the minimum still works. Lowering `minimumServerVersion` in a later release lowers no host's floor.

Each leg runs `npm run build:server -- --target <target>`, then `node scripts/verify-server-package.ts --target <target> <archive>`, which assembles the archive again from the same inputs and fails unless the bytes match, checks that `server-package.json`'s `serverVersion` is its version and the build its other entries hash to (`serverVersionProblems`), that `dist/package.json` declares `"type": "commonjs"`, so the CommonJS bundles stay out of the root `package.json`'s `"type": "module"` scope (`distScopeProblems`), that `dist/terminal-host.js` is there and `dist/pty-host.js` is not, since a daemon starts its terminals in the terminal host and forks no pty host (`terminalHostProblems`), that `dist/subscription-plugin/` holds the pinned digest and its `LICENSE`, that the git credential relay helpers are an LF `.sh` and a CRLF `.cmd` that turns delayed expansion off (`credentialRelayProblems`), that `dist/cli-remote.js` and the damocles command's scripts are there, `bin/remote-cli/damocles` and `bin/helpers/browser.sh` as LF sh scripts on every target and on Windows also `bin/remote-cli/damocles.cmd` as a CRLF batch file that turns delayed expansion off (`cliScriptProblems`), that a Windows package's `bin/helpers/browser.exe` is a PE executable for the target's machine, AMD64 or ARM64, and no other package carries one (`browserHelperProblems`), that every path and name in `FROZEN_THROUGH_ACTIVE_LINK`, which shells of other server versions name through `<runDir>/active`, is there, each name in the file that reads it (`activeLinkProblems`, "The damocles command" in `docs/invariants.md`), and that `node_modules/@devcontainers/cli` holds the CLI's entry and bundle at the version `package-lock.json` pins (`devcontainersCliProblems`), checks the node-pty and `@parcel/watcher` prebuilds, the `GLIBC_2.28` and `GLIBCXX_3.4.25` ceilings with `readelf` on glibc targets and the musl linkage on Alpine, that no executable ELF file of an x64 Linux or Alpine package has a PT_LOAD aligned past 4 KiB, which WSL 1 cannot load (the build clamps Node's, "Remote connections and credentials" in `docs/invariants.md`), the file modes and the gzip header, and runs `bin/damocles-server self-test` on the leg's own machine; `--require-self-test` fails a leg whose runner is not its target. The Alpine legs build and verify in the pinned build image, where node-pty is first compiled against musl and passed as `--node-pty-binary`, with `--skip-self-test`, because that image's compilers and `libc6-compat` could hide a missing library or a glibc link; the next step unpacks the package in the clean Alpine image with only `ALPINE_PREREQUISITES` installed and runs the self-test there. A leg uploads only the workflow artifact `server-<target>`. `package-desktop` downloads all eight and writes `dist/desktop/server-manifest.json` (`node scripts/build-server.ts --write-manifest`, which reads each package's `serverVersion` and marks the manifest `published`) before electron-builder, so the hashes sit inside `app.asar`, and its **Verify desktop package integrity and fuses** step passes `--server-packages server-packages`, which fails unless the packed manifest parses as the app reads it, names the app's version, is `published` and names exactly those eight packages by file, SHA-256, size and `serverVersion` (`checkServerManifest`). `release-notes` checks the set with `node scripts/release-targets.ts --check-server-artifacts all <dir>`, and `attest` and `release` attest and attach them with the other assets, so a manual run builds and verifies them and publishes none.

A Windows package's `BROWSER`, `bin/helpers/browser.exe`, is compiled during the package build from `resources/server-bin/helpers/browser.c` (`scripts/browser-helper.ts`): no C runtime, `kernel32` only, stripped, with a version resource carrying `ProductName` `Damocles`, `FileVersion` the release's `x.y.z` and `ProductVersion` its four-part form, as `ssh-askpass.exe` has them. The compiler is zig 0.17.0, pinned by the SHA-256 and size of each host's archive from ziglang.org's `download/index.json` (`ZIG_ARCHIVES`), downloaded into `dist/server-packages/.cache/` from the community mirrors in random order with ziglang.org last (https://ziglang.org/download/community-mirrors/), and unpacked beside it once, published by a rename so concurrent builds share it. zig cross-compiles both Windows architectures from any build machine and writes the same bytes on each, so `verify-server-package.ts`'s rebuild compares the helper too. On a tag, and on a manual run with `sign` on, `sign-browser-helper` builds both helpers with `node scripts/browser-helper.ts --out browser-helpers`, has SignPath sign them with the `browser-helpers` artifact configuration (docs/desktop-signing.md "The browser helper"), checks them with `check-authenticode.ps1` and uploads `signed-browser-helpers`; each Windows leg passes its architecture's file as `--signed-browser-helper` to `build:server` and to `verify-server-package.ts`, which pack it only when it is the helper they build with an Authenticode signature added (`signedHelperProblems`: the certificate table cut off and the CheckSum and certificate directory zeroed, the rest equal). A manual run with `sign` off packs the unsigned helper.

## Desktop end-to-end suite

`e2e-desktop` runs the dev suite, `npm run test:desktop`, on the five desktop targets and the runners their `package-desktop` legs use. It needs only `verify` and `package-server`, so it runs beside `package-desktop` instead of before its packaging, and `attest` and `release` need it, so a failing test still blocks publishing. `scripts/e2e-shards.ts plan` splits each target's spec files across runners by run time: five on Windows and on `linux-x64`, seven on macOS and four on `linux-arm64`, 26 jobs in all ("Time limits" gives the measurements). The matrix is `fail-fast: false`, so every shard reports all its failures. `scripts/__tests__/release-targets.test.ts` fails when the job's targets or runners drift from `DESKTOP_TARGETS`, when a target's shard list and the count its plan splits the files into disagree, when the Linux suite's list path does not reach `xvfb-run`'s inner shell, or when `package-desktop` runs the dev suite again.

Each shard runs, in order:

1. Linux only: `apt-get install xvfb openbox`.
2. `npm ci`, the `fetched-assets` download, then **Download the Electron binary**: `npx --no install-electron`. The `electron` package has no install script and downloads its binary the first time something requires it, so without this step the setuid step below finds no `node_modules/electron/dist`, and two Playwright workers race to download the binary. The step is idempotent. The `verify`, `package` and `package-desktop` jobs never download the binary.
3. Linux only: Ubuntu 24.04 restricts unprivileged user namespaces for binaries without an AppArmor profile, so the step makes `node_modules/electron/dist/chrome-sandbox` root-owned and setuid, which lets Chromium use its setuid sandbox helper. The sandbox stays on: nothing in CI passes `--no-sandbox` or relaxes the kernel setting.
4. **Desktop end-to-end suite**: `node scripts/e2e-shards.ts plan --shard <n>/<total> --target <target>` writes the shard's spec files as a Playwright test list, then `npm run test:desktop -- --test-list=<list> --add-reporter=json` runs them and writes their times to `dist/e2e-report/timings.json`. The script runs `fetch:assets`, which finds the restored files and downloads nothing, and builds the webview and the desktop app (main, preloads, Damocles Core's host, workers and sentinel) itself, so the job has no separate build step; the suite never loads the extension bundle. On Linux it runs under `xvfb-run` on a 1920x1080 screen with the openbox window manager, because minimizing a window needs a window manager and the pane specs size the window to 1400x900. On Linux and macOS the suite runs one worker, here and in the packaged-app suite (`workers` in `playwright.desktop.config.ts`). On both, a session gives keyboard focus to one window of one app, and each test's app takes it when its window opens, so a parallel worker would take it from a test that is pressing keys: native key presses reach the menu only in the key window, and `toBeFocused` needs `document.hasFocus()`. On macOS the suite's `pressKeys` posts each key, modifiers included, to the app's process through the window server with `CGEventPostToPid` through koffi (`e2e/desktop/support/mac-key-event.ts`), so it takes the path a physical key takes. An event from `webContents.sendInputEvent` has no `NSEvent`, and Electron's macOS path hands only an `NSEvent` to the application menu, so such a key never reaches a menu accelerator or an Edit menu role. An `NSEvent` posted with `-[NSApplication postEvent:atStart:]` skips the window server, and with a non-editable element focused a menu key equivalent with Shift held never fires from it. On Windows the suite's global setup first builds Windows PowerShell 5.1's module analysis cache, and every test's hermetic home starts with a copy (`WINDOWS_POWERSHELL_CACHE` in `e2e/desktop/support/hermetic.ts`): without it, a Windows PowerShell terminal's first cmdlet analyses every module on the runner's module path first, which takes longer than a test waits. When the registry names a machine-wide `PSModuleAnalysisCachePath`, as GitHub's Windows images do, it warms that file too, under the environment a local terminal starts with, and a registry it cannot read fails the setup. On every platform the global setup then launches the app once to its first chat and quits it, so no test pays a fresh runner's first launch: in release run 39342461583 the first test of each macOS shard took 31 to 53 s against 12 to 21 s for the second, and in one, `git --version` missed the startup probe's 5 s deadline, which turns source control off for that launch. On Windows the step also points `TEMP` and `TMP` at `RUNNER_TEMP` before it starts the suite, as the packaged-app suite step does, so every test home, with its Electron user data and SQLite stores, sits on the runner's D: drive where the runner has one. C: is the OS disk on GitHub's Windows runners and much slower (actions/runner-images#8755): in release run 38138596439 every disk write on it stalled for two minutes, a memory database open that takes under 0.4 s took 21 s, and a test's app outlived its 30-second quit. `win-arm64` runners have no D:, so there `RUNNER_TEMP` and the test homes stay on C:.
The wallpaper and moving-wallpaper tests need GPU compositing and skip without it, as under Xvfb's software GL (each skipped test names the status it read, in the shard's report). `DAMOCLES_E2E_REQUIRE_GPU=1` in a shard's environment turns that skip into a failure. `linux-x64` sets it together with `DAMOCLES_E2E_SOFTWARE_GL=1`, which launches the app with SwiftShader as its GL driver (`--use-gl=angle --use-angle=swiftshader`), so its shards composite as a host with a GPU does and run the wallpaper tests on every release; the other targets set neither and skip those tests where their runner has no GPU compositing.
5. Shard 1 of each target runs the `@loopback` specs again with `DAMOCLES_LOOPBACK_PACKAGE` set to that target's server package (`server-<serverTarget>`): the loopback transport unpacks it into the test's user data and runs the bridge, the daemon and its children with the package's own Node.
6. Unless the job was cancelled, the shard's Playwright report uploads as `e2e-report-<target>-<n>`, from `dist/e2e-report` and `dist/e2e-results`: the suite's report and results under `dev`, its `timings.json`, and shard 1's loopback run under `loopback`, which its own `PLAYWRIGHT_HTML_OUTPUT_DIR` and `--output` keep from emptying the suite's. So a green shard keeps its report and launch diagnostics too. Traces are saved only for a failed attempt.

In CI the suite retries a failed test once, only to tell a flaky test from a broken one and to keep the first attempt's trace: `failOnFlakyTests` fails the shard on a test that passed on retry. The packaged-app suite in `package-desktop` runs under the same config, so a flaky test fails that leg too. `globalTimeout` ends a hung run 45 minutes after Playwright starts, global setup included, and Playwright then writes the report; each suite step's `timeout-minutes` lies past that, as "Time limits" sets out.

### Shard balance

Playwright's own `--shard` splits by test count, so one shard can draw every slow spec: on mac-arm64 the design specs, a minute or more each, put shard 1 past `globalTimeout` (release run 45524708882). `scripts/e2e-shards.ts plan` instead deals the spec files out longest first, each to the shard with the least time so far, by the target's recorded seconds per file in `e2e/desktop/shard-timings.json`. A file with no record counts its tests at the median seconds per test of the recorded files, or one second each when the target has none, so until a target's first refresh its shards split the files by test count. `plan` refuses more shards than spec files, since Playwright passes an empty test list. Whole files go to a shard, since a test list cannot name a test whose describe title holds `›`, and a file's serial tests stay together.

Refresh the timings after a release run, or when the suite changed a lot: download that run's `e2e-report-<target>-<n>` artifacts, then for each target run `node scripts/e2e-shards.ts timings --target <target> <each shard's timings.json>` and commit `e2e/desktop/shard-timings.json`. A file with a test that never started or was cut short, as when `globalTimeout` ended its shard, keeps its earlier record, since its time in that run is not known.

### Time limits

A job's `timeout-minutes` cancels the job, and a cancelled job skips every `if: ${{ !cancelled() }}` step, so a suite that hits it loses its report. A step's `timeout-minutes` fails only that step: the runner marks a timed-out step failed, not cancelled, unless the job itself was cancelled (`StepsRunner.cs` in actions/runner), and `cancelled()` reads only the job's status, so the `e2e-report-*` upload still runs. The limits therefore nest: Playwright's `globalTimeout` (45 minutes) inside each suite step's `timeout-minutes` (55), inside its job's (110 for `e2e-desktop`, which also runs the 20-minute server package loopback step on shard 1, and 90 for `package-desktop`).

The measurements below come from the release runs 38075559913 and 37964451858, the first two with this job's steps (`gh run view <id> --json jobs`, and the job logs for Playwright's own run time), and `scripts/__tests__/release-targets.test.ts` asserts every margin with them, counting every other step's own `timeout-minutes` (the loopback step's 20) into its job's:

| Budget (test constant) | Measured | Budget |
| --- | --- | --- |
| Job start to the suite step (`INSTALL_BUDGET_MIN`) | `e2e-desktop` on `win-arm64` 10.1 to 17.3 min, of which `npm ci` 9.6 to 16.7 min; under 2 min on the other targets. `package-desktop`, with its builds, up to 15.2 min on `win-arm64` | 25 min |
| `test:desktop`'s asset fetch, `install-electron`, branding and builds before Playwright starts, and the HTML report after it ends (`BUILD_AND_REPORT_BUDGET_MIN`) | 1.4 to 1.5 min (the step's duration less Playwright's reported run time); the report under a second. The packaged-app suite builds nothing first | 10 min |
| The report upload and post-job steps after the `e2e-desktop` suite (`UPLOAD_BUDGET_MIN`) | under 0.5 min | 5 min |
| `package-desktop`'s steps after its suite: the Windows installer, the N+1 build and the uploads (`PACKAGE_AFTER_SUITE_BUDGET_MIN`) | up to 3.2 min | 10 min |

Each suite step is 45 + 10 = 55 minutes. `e2e-desktop` needs 25 + 55 + 20 + 5 = 105 minutes and has 110; `package-desktop` needs 25 + 55 + 10 = 90 and has 90. If a measurement outgrows its budget, raise the budget, then the limits the test names.

The `e2e-desktop` shard counts aim to keep every shard's Playwright run under 34 minutes, about three quarters of `globalTimeout`. With Playwright splitting by count, in release run 43508105806 a target's longest shard ran about 1.2 times its average; until the timings balance a target, its count is sized for an average of at most 28 minutes. When a shard runs longer than 34 minutes in a CI run, add a shard to its target before raising `globalTimeout`.

Playwright's run time in release run 45153302649, from each shard's summary in the job log. A shard that hit the limit left tests not run; the sum with them is estimated at that shard's own pace. The attempts of tests that failed lengthened the shards they hit, and the averages leave them out. `mac-arm64`'s build ran out of memory before its suite, so its sum is its sum in release run 44864923409 times 1.26, the growth of `linux-arm64`'s sum between the two runs:

| Target | Workers | Shards then | Sum of the shards | Longest shard | Shards now | Average now |
| --- | --- | --- | --- | --- | --- | --- |
| `win-x64` | 2 | 4 | 123.4 min, 5.6 of them failing tests' attempts | 40.9 min | 5 | 24 min |
| `win-arm64` | 2 | 4 | 143.2 min, 8.4 of them failing tests' attempts | 41.5 min | 5 | 27 min |
| `mac-arm64` | 1 | 5 | not run; 145.5 min in run 44864923409, about 183 min at that growth | 31.5 min in run 44864923409 | 7 | 26 min |
| `linux-x64` | 1 | 3 | 124.2 min, 58 tests not run (about 137 min with them) | 45.0 min, the limit | 5 | 27 min |
| `linux-arm64` | 1 | 3 | 105.0 min | 39.0 min | 4 | 26 min |

`mac-arm64`'s count is an estimate; the longest shard of its next release run decides whether it keeps seven.

The remote suites nest the same way. `playwright.remote.config.ts` ends a hung run with a 45-minute `globalTimeout` in CI, and every `npm run test:remote` step allows 45 + 15 = 60 minutes. The 15 (`REMOTE_BUILD_AND_REPORT_BUDGET_MIN`) covers what `test:remote` does before Playwright's clock starts, the spec listing, the app build (1.4 to 1.5 minutes in `e2e-desktop`), any server package it was not given prebuilt and the fixture images it needs, and the HTML report after. A job's limit is the 25-minute install budget, plus every step limit in the job, plus 5 minutes for each suite step's upload:

| Job | Steps with a limit (minutes) | Needs | Has |
| --- | --- | --- | --- |
| pr.yml `ssh-build` | reference package 15, Linux and Alpine server packages 20 | 25 + 35 + 5 = 65 | 65 |
| pr.yml `ssh`, each of the 4 shards | suite 60 | 25 + 60 + 5 = 90 | 90 |
| pr.yml `devcontainer` | suite 60 | 25 + 60 + 5 = 90 | 90 |
| release.yml `reference-e2e` | reference package 15, suite 60 | 25 + 75 + 5 = 105 | 105 |
| remote-e2e-nightly.yml `windows-target` | OpenSSH install 15, two suites 60 each | 25 + 135 + 10 = 170 | 170 |
| remote-e2e-nightly.yml `darwin-target` | suite 60 | 25 + 60 + 5 = 90 | 90 |

The shard count and the 45 minutes come from one local run of the whole Docker suite: 73 tests in 34.9 minutes on 2 Windows workers, about 70 worker-minutes. A CI shard runs one worker (Linux, `workers` in the config), so four shards average 17.5 minutes each. Playwright splits shards by test count, not duration, and the long scenarios (the two 2-minute drops, the 5-minute latency test, the token expiry wait) do not spread evenly, so the estimate allows a shard 1.5 times the average, and a GitHub runner 1.3 times the local machine's time: 17.5 x 1.5 x 1.3 = about 34 minutes, which 45 minutes covers with a third to spare. When a shard's Playwright run time in a CI run passes 34 minutes, add a shard before raising `globalTimeout`. `scripts/__tests__/release-targets.test.ts` asserts every margin in this table.

## Remote end-to-end suites

`npm run test:remote` (`scripts/test-remote.ts`, `playwright.remote.config.ts`, specs in `e2e/remote`) runs the SSH specs against Docker sshd fixtures (Ubuntu 22.04, Alpine, CentOS 7). It first asks Playwright which specs its arguments select (`playwright test --list`, so `--grep`, `--shard` and file arguments all apply), then builds only what those specs need: the Ubuntu image and the Linux server package for any Docker spec, the Alpine or CentOS 7 image only for a spec that names it as `image: 'alpine'` or `image: 'centos7'`, and the Alpine server package, whose node-pty it compiles against musl in the pinned Alpine build image, only with the Alpine image. That compile needs `docker buildx` (bundled with Docker Desktop, a separate plugin on docker-ce) and registry access to resolve the architecture's image by its own digest; `npm run dist:local` builds both Alpine architectures, and the foreign one runs emulated, which on Linux docker-ce needs binfmt/QEMU registered (`docker run --privileged --rm tonistiigi/binfmt --install arm64,amd64`). The Alpine image is built from `ALPINE_TARGET_IMAGE` in `scripts/server-targets.ts`, passed as a build argument, so the fixture and the release's clean Alpine self-test use one pin. `DAMOCLES_E2E_PREBUILT`, a comma-separated list of `app` and `server-packages`, skips what an earlier run or job built; with `server-packages` the run fails before any fixture starts unless `dist/server-packages` and the dev manifest `dist/desktop/server-manifest.json` hold every package the selected specs need. A run removes only its own fixture containers and networks and those of runs that ended (docs/invariants.md, "A remote run removes only its own fixtures and those of runs that ended").

`pr.yml` runs the Docker suite on every pull request and every push to `main` in three jobs after `checks`:

1. **`ssh-build`** checks that the tag `remote-protocol-ref` is in the clone (see below), fetches the grammars and wake models, builds the reference server package and the `linux-x64` and `alpine-x64` server packages (`node scripts/test-remote.ts --build-server-packages linux-x64,alpine-x64`), and uploads them as `fetched-assets`, `ssh-reference-package` and `ssh-server-packages`. The last holds the packages and the dev manifest.
2. **`ssh`** runs four Playwright shards (`--shard=<n>/4`, `fail-fast: false`) under xvfb. Each shard downloads the three artifacts, so it fetches nothing and builds no server package, then runs `npm run test:remote -- --grep-invert @devcontainer --shard=<n>/4` with `DAMOCLES_E2E_PREBUILT=server-packages`, which builds the app and the images its own specs need; the `@devcontainer` specs run in their own job. Unless the run was cancelled, each shard uploads its report as `ssh-e2e-report-<n>`. `scripts/__tests__/release-targets.test.ts` fails when the shard list and the count passed to Playwright disagree, when a shard builds what `ssh-build` uploads, or when a report name is not per shard.
3. **`devcontainer`** runs on `ubuntu-24.04` after `ssh-build`: it installs Xvfb, openbox and rootless Podman (failing unless `podman info` reports rootless), downloads `fetched-assets` and `ssh-server-packages`, and runs `npm run test:remote -- --grep @devcontainer` with `DAMOCLES_E2E_PREBUILT=server-packages`, which builds the app and the sshd fixture images its specs need: dev containers on the runner's Docker, on Docker through an sshd fixture and on rootless Podman. Unless the run was cancelled, it uploads its report as `devcontainer-e2e-report`.

The `shellcheck` job checks these sh scripts as POSIX sh (`--shell=sh --severity=style`) with the `koalaman/shellcheck` v0.11.0 image pinned by digest, so a runner image update cannot change what a pull request is checked against: the stage and removal scripts (`stage1-posix.sh`, `remove-posix.sh`), the git credential relay (`git-credential-relay.sh`), the damocles command's `resources/bin/damocles`, a server package's `resources/server-bin/remote-cli/damocles` and `resources/server-bin/helpers/browser.sh`, and the Linux package hooks (`build/linux/after-install.sh`, `after-remove.sh`). Locally, `docker run --rm -v "$PWD:/mnt:ro" -w /mnt koalaman/shellcheck:v0.11.0 --shell=sh --severity=style src/desktop/main/remote/bootstrap/stage1-posix.sh src/desktop/main/remote/bootstrap/remove-posix.sh resources/git-credential/git-credential-relay.sh resources/bin/damocles resources/server-bin/remote-cli/damocles resources/server-bin/helpers/browser.sh build/linux/after-install.sh build/linux/after-remove.sh` runs the same check.

`.github/workflows/remote-e2e-nightly.yml` runs on a schedule and as a `workflow_call`. Its Windows job installs the `OpenSSH.Server` capability, authorizes a key in `administrators_authorized_keys` and runs `@windows-target` twice, with `DefaultShell` unset (cmd) and then set to Windows PowerShell; the second run sets `DAMOCLES_E2E_PREBUILT=app,server-packages` and reuses the first run's app and `win32-x64` package. Its macOS job loads `ssh.plist` with launchctl and runs `@darwin-target`. A run that names a target suite has one worker, because every target test connects as the runner's account, which has one daemon, and a fixture kills the daemon a failed test left once its app has closed. Both jobs upload their reports even after a failure. `release.yml`'s `remote-e2e` job calls the workflow with `fetched-assets: true` after `verify`, and `sign-windows`, `attest` and `release` need it.

`e2e/remote/support/reference-package.mjs --ref remote-protocol-ref --target linux-x64 --out <dir>` builds the reference server package: the server package of the tag `remote-protocol-ref`, the oldest protocol version a newer app must still attach to. It reads the tag with `git archive`, so the clone's index, working tree and refs stay untouched. When the tag's fetch script (`scripts/fetch-grammars.ts`, or `scripts/fetch-grammars.mjs` on a ref from before the scripts became TypeScript) pins the same `tree-sitter-wasms` version (`PKG`) as this tree's, it first copies in this tree's grammars that both scripts' `WASM_FILES` lists name, so the reference build downloads none of them. It versions the package `<version>-ref`, so it never shares a package name or install folder with the app under test. pr.yml's `ssh-build` job and release.yml's `reference-e2e` job build it and pass it to `daemon-upgrade.spec.ts` as `DAMOCLES_E2E_REFERENCE_PACKAGE`; `reference-e2e` runs that one spec, so it builds only the Ubuntu image and the Linux package, and signing, attest and release wait for it. The owner creates the tag and pushes it: `git tag remote-protocol-ref 8ada422f`, then `git push origin remote-protocol-ref`. The spec's first launch runs this tree's app under the reference version, which attaches with this tree's contracts, so while `PROTOCOL_PRE_RELEASE` is true a breaking change to a contract the reference daemon parses (such as a field its `coreAttach` parser requires) fails the spec, and the tag moves to the commit that makes the change. Before moving it, build the package with `--ref <that commit>` and run the spec against it. Once that commit is on `main`, the owner runs `git tag -f remote-protocol-ref <commit>` and `git push --force origin remote-protocol-ref`, where `<commit>` is the commit `main` holds (after a squash or rebase merge, `main`'s commit, never the pull request branch's, which `main` never contains), and the next commit names it in `REFERENCE_COMMIT` (`reference-package.mjs`), its test and this paragraph, since a commit cannot name its own hash. The reference at `8ada422f` ships terminal hosts, so the spec's adoption test runs against every reference. The spec checks the run `shutdownNow` cut short by how this tree's core replays it (the tool card shows Stopped), never by the entries the reference wrote: the reference's pi decides whether that abort writes an error entry, and so a turn-stopped record. Both jobs first run the script with `--ref remote-protocol-ref --check`, right after setting up Node, which fails in seconds and names that fix when the tag is missing.

## Browser integration nightly

`.github/workflows/browser-it-nightly.yml` runs `src/core/browser/__tests__/patchright-launch.integration.test.ts` every night at 03:47 UTC and when started by hand, with `DAMOCLES_PATCHRIGHT_IT=1`, the gate the file reads. That file launches the Google Chrome the runner image ships through Patchright, headless, so the job downloads no browser and needs no display or fetched assets, and it pins the Chrome behaviour the agent's browser rests on: the navigation guard's Fetch pauses, the service-worker bypass, the served grant hosts' checks and the preload setting (docs/invariants.md "Browser"). The runner image updates its Chrome on its own schedule, so the job logs the version it ran. It runs on `windows-latest`, where most apps register a URL scheme that a redirect could open, which is what the guard keeps the agent's pages from reaching; the guard itself is the same on every OS. It is a workflow of its own rather than a job of `remote-e2e-nightly.yml`, which `release.yml` calls and waits for, so a release does not wait on it. The job allows the 25-minute install budget plus the test step's 20 minutes; the file runs in about 40 seconds on a developer machine. `scripts/__tests__/release-targets.test.ts` fails when the step stops running that file with its gate on, when the workflow's token is not read-only, when an action is not pinned to a full commit SHA, when a checkout persists its credentials, or when a step reads a secret.

## Install verification

`verify-desktop-install` downloads installers from `package-desktop`, and `verify-desktop-install-windows` the Windows installer from `sign-windows`, onto fresh runners with no checkout and installs them as a user would. Each leg checks for a real OS window rather than driving the app, so it needs no `npm ci` and opens no debugging port.

| Leg | Runner | What it checks |
| --- | --- | --- |
| `deb` | `ubuntu-24.04` | `apt-get install` of the x64 deb; `resources/app-update.yml` names the GitHub feed and `resources/package-type` says `deb`, which is how electron-updater picks its installer; when AppArmor is active, the `damocles` profile is loaded; the app launches under `xvfb-run` with a hermetic `HOME` and shows a window (`xwininfo`); no Damocles process has `--no-sandbox` in its arguments; a renderer exists, runs under seccomp-bpf (`Seccomp: 2`) and in its own pid namespace, which only a sandboxed renderer does; when AppArmor is active it is also in its own user namespace, which proves the profile enabled Chromium's user namespace sandbox rather than the setuid fallback; the log has no sandbox failure. |
| `rpm` | `ubuntu-24.04`, in a `fedora:latest` container (the current Fedora release), installing with the `fedora-cisco-openh264` repo disabled: Cisco serves it from one host outside the Fedora mirrors, and in release run 39342461583 its download timed out; `noopenh264` from Fedora provides the same library | the rpm's scripts mention AppArmor; `dnf install` succeeds on Fedora, which has no AppArmor, so the scripts do not fail the install without it; the executable, `app.asar`, `app.asar.unpacked`, an `app-update.yml` naming the GitHub feed, a `package-type` of `rpm` and the AppArmor profile are installed; `dnf remove` leaves no `/opt/Damocles`. |
| `dmg` | `macos-latest` | mounts the dmg, copies `Damocles.app` to `/Applications`, verifies its ad hoc signature with `codesign` and that `Contents/Resources/app-update.yml` names the GitHub feed, launches it with `open`, and waits for a Damocles window through `CGWindowListCopyWindowInfo`, which reports window owners without accessibility or screen recording permission. |
| `nsis` | `windows-latest` | the x64 installer with `/S` installs per user (its uninstall entry is under HKCU and its install location under `%LOCALAPPDATA%`); `resources\app-update.yml` names the GitHub feed on channel `latest-x64`; `Damocles.exe` shows a main window; the silent uninstaller removes the app and leaves a marker file in `~/.damocles` in place. |

## Update tests

`desktop-update-test` (`linux-x64`, `mac-arm64`) and `desktop-update-test-windows` (`win-arm64`, on the signed installer) check the update path end to end with the driver `e2e/desktop/update/drive-update.mjs`:

- The job installs only the driver's own dependencies: `e2e/desktop/update/package.json` lists `playwright-core` alone, pinned in its lockfile. The repository's full `npm ci` takes 11 to 17 minutes on `windows-11-arm`.
- The N+1 build is the same tree as the release build, with the version overridden: `electron-builder ... --publish never -c.extraMetadata.version=<N+1> -c.directories.output=dist-desktop/next`, where N+1 is the package.json version without its prerelease part and with the patch number raised by one. Windows also passes its channel. It uploads as `update-feed-<target>` and is never attached to the release.
- The driver installs N, serves the N+1 directory on `127.0.0.1` only, and rewrites the installed test app's `resources/app-update.yml` to point at that feed. The production app reads no environment variable or flag for its feed, so only a test that can already write into the install directory can redirect it.
- `win-arm64` (`windows-11-arm`): N installs per user, downloads N+1 in the background, restarts through the "Restart Now" prompt, and the driver checks that the installed version is N+1 and that the app relaunched. The installer starts the relaunched app through its shortcut, outside the test's profile, so the driver looks for a new browser process of the install.
- `linux-x64` (`ubuntu-24.04`, under `xvfb-run -a`): the same flow with the deb. `app.relaunch()` keeps the app's arguments, so the driver finds the relaunched N+1's start line in the same log. `--grant-pkexec` adds a polkit rule so electron-updater's `pkexec` elevation needs no password, and removes it afterwards. The rule covers only `/bin/bash` for the runner user, and the driver refuses the flag unless `GITHUB_ACTIONS=true`.
- The driver refuses to run where Damocles is already installed (an HKCU uninstall entry on Windows, an installed `damocles` package on Linux). Each leg is a fresh runner, so this holds in CI; on your own machine, run it only where no Damocles is installed. When it finishes, pass or fail, it uninstalls what it installed: the silent per-user uninstaller on Windows, `apt-get remove damocles` on Linux. The macOS copy lives in the work directory and is never installed.
- `mac-arm64` (`macos-latest`): the app shows the new-version notice, its action opens `https://github.com/AizenvoltPrime/damocles/releases/tag/v<N+1>`, and the driver checks the log line that records the URL.

Windows x64 is not in CI: its N to N+1 update is the manual check in "Tagging a release".

## Provenance and checksums

Windows releases are code signed from the first release after the SignPath Foundation imports the release certificate (docs/desktop-signing.md), macOS builds are signed ad hoc and Linux packages are unsigned, and the `sha512` in each `latest*.yml` protects only the auto-update path. Two things let a user check a manual download:

- **Attestations.** The `attest` job runs `actions/attest-build-provenance` over the same `dist-artifacts/` globs that "Create GitHub Release" attaches, and `release-targets.test.ts` fails when the two lists differ. It is its own job because `id-token: write` lets any step in the job mint the OIDC token that signs attestations: `attest` downloads the artifacts and runs that one action, with no secret, no checkout and no package install. The build jobs run dependency install scripts and the `release` job runs vsce and ovsx, so neither gets the permission.
- **`SHA256SUMS`.** "Create GitHub Release" writes the SHA-256 of every attached file, by bare file name, and attaches `SHA256SUMS` too.

To verify a download, in the folder it was saved to:

```bash
sha256sum -c SHA256SUMS --ignore-missing
gh attestation verify <file> --repo AizenvoltPrime/damocles
```

`SHA256SUMS` itself carries no attestation: the attestation of each file is the provenance check, and the sums are the integrity check for users without the `gh` CLI. The release notes and the README repeat both commands.

## Marketplace publishing, `VSCE_PAT`

The publish step reads the secret into `env.VSCE_PAT` and is gated by `if: env.VSCE_PAT != ''`. When the secret is unset, VSIXes still attach to the GitHub Release and only the Marketplace push is skipped.

To enable Marketplace publishing:

1. Sign in to [Azure DevOps](https://dev.azure.com/) with the account tied to the `Aizenvolt` Marketplace publisher, or as an organization member who has access.
2. Open User Settings > Personal Access Tokens > New Token.
3. Configure the token:
   - Organization: All accessible organizations.
   - Expiration: 12 months or less. Set a calendar reminder to rotate before expiry.
   - Scopes: Custom defined > Marketplace > Manage. Do not grant `Code`, `Packaging`, or any other scope.
4. Copy the generated token value. It is shown only once.
5. In the GitHub repo, go to Settings > Secrets and variables > Actions > New repository secret and save it as `VSCE_PAT`.

## Open VSX publishing, `OVSX_PAT`

Open VSX is the open-source registry used by editors that cannot legally ship the proprietary Microsoft Marketplace integration, among them VSCodium, Cursor, Windsurf, Gitpod, and Eclipse Theia. Publishing to both registries keeps Damocles installable on all of them.

The publish step reads the secret into `env.OVSX_PAT` and is gated by `if: env.OVSX_PAT != ''`. When the secret is unset, the Open VSX push is skipped and the other steps run unchanged.

To enable Open VSX publishing:

1. Create or sign in to an account at [open-vsx.org](https://open-vsx.org/) using the same GitHub identity that owns the extension's source repository.
2. The first time you publish, create a matching namespace, `Aizenvolt`, following the [publishing docs](https://github.com/eclipse/openvsx/wiki/Publishing-Extensions#how-to-publish-an-extension). Namespace creation and claiming are one-time steps.
3. Open User Settings (avatar) > Tokens > Generate New Token. Give it a descriptive name such as `damocles-ci` and an expiry.
4. Copy the generated token value. It is shown only once.
5. In the GitHub repo, go to Settings > Secrets and variables > Actions > New repository secret and save it as `OVSX_PAT`.

`ovsx` reads the same `--target <platform>` field that `vsce` embeds in the VSIX manifest, so per-platform VSIXes produced by the matrix upload correctly without additional flags.

## Tagging a release

1. Bump `package.json` `version` to match the intended tag. The `verify` job's "Verify package.json version matches tag" step fails the run when they disagree.
2. Rename `CHANGELOG.md`'s `## [Unreleased]` heading to `## [x.y.z] - YYYY-MM-DD`, leaving no `[Unreleased]` heading. Between releases, new entries go under `## [Unreleased]` and `package.json` holds the last released version. The `release-notes` job's "Extract changelog section" step scans `CHANGELOG.md` for a line starting with `## ` that contains `[x.y.z]`, and takes every line after it up to the next `## ` heading as the GitHub Release body. A missing or empty section fails the job, so the dry run catches a missing entry before the tag is pushed. `package-desktop`'s package check (`verify-desktop-package.ts`) fails the same section earlier, before Windows is signed.
3. Commit the version bump and the changelog section together with the work they describe, using a conventional-commit subject that names the change. The workflow reads nothing from the commit; `gh release create` titles the Release with the tag name.
4. Run the dry run on this commit ("Dry run" below). Tag `origin` only after every job of the dry run passed, and tag the commit that run built.
5. Tag and push:

   ```bash
   git tag vx.y.z
   git push origin vx.y.z
   ```

6. Watch the workflow in Actions. If any job fails, follow "Release run failure". On success, check the [VS Marketplace listing](https://marketplace.visualstudio.com/items?itemName=Aizenvolt.damocles) and the [Open VSX listing](https://open-vsx.org/extension/Aizenvolt/damocles) serve per-platform VSIXes, and install at least one on Windows, macOS, and Linux to confirm activation.
7. Check the GitHub Release lists the seven VSIXes, the eight server packages, the five legs' installers, their blockmaps, five feed files (`latest-x64.yml`, `latest-arm64.yml`, `latest-mac.yml`, `latest-linux.yml`, `latest-linux-arm64.yml`) and `SHA256SUMS`, and that its notes end with the "Desktop app" caveats the "Extract changelog section" step appends. Spot-check one download as described in "Provenance and checksums".
8. Windows x64 update, by hand, because CI covers only arm64: with the previous release installed, start it, wait for the "Restart Now" prompt, restart, and check Settings > Apps shows the new version.

### Dry run

Every release runs the whole workflow on its release commit before the tag reaches `origin`, so a failing or flaky test fails a run that publishes nothing. The dry run is a manual run in this repository, not a fork: a signed manual run needs the `SIGNPATH_API_TOKEN` secret, and SignPath's origin verification accepts only this repository.

A manual run differs from a tag run in four places. `verify` skips its tag version check. `sign-windows` skips every SignPath step and builds the Windows installers from the unsigned apps, unless the run's `sign` input is on; then it signs with `test-signing`, the self-signed test certificate, which needs no approval (docs/desktop-signing.md "Test run"). Every signing spends SignPath's yearly artifact quota, so turn `sign` on only to test a change to the signing steps. `release-notes` checks every artifact and writes the release notes from `CHANGELOG.md`'s `## [Unreleased]` section while the changelog has one, else from the `package.json` version's section as a tag run does, so a dry run before the release commit checks the notes the next release will publish; `verify-desktop-package.ts` picks the same section. `attest` and `release` are skipped, so nothing is attested, released or published.

1. Push the release commit to a branch of `origin`, then start the run on it, from the Actions tab (Create Release from Tag > Run workflow) or with:

   ```bash
   gh workflow run release.yml --ref <branch>
   ```

   Add `-f sign=true` (or tick "sign" in the Actions tab) to sign with the test certificate.

2. Every job must pass, except `attest` and `release`, which show as skipped. A failed test, flaky or not, is fixed at its cause, the fix is committed, and the dry run repeats on the new commit.
3. The `release-notes` artifact holds the exact release notes the tag run will publish; the `desktop-*`, `vsix-*` and `server-*` artifacts hold the files it will attach, with Windows unsigned, or signed with the test certificate when `sign` was on.
4. Tag the commit the passing run built (`gh run view <run id> --json headSha`), not the branch head if it moved since.

## Release run failure

A pushed tag is never moved or re-pushed to other code ([git-tag, "On Re-tagging"](https://git-scm.com/docs/git-tag#_on_re_tagging)): anyone who fetched it keeps the old commit.

- A test failure, flaky or not, is fixed at its cause. "Re-run failed jobs" never answers a test failure, because a pass on the re-run ships the race that failed.
- "Re-run failed jobs" is only for a failure outside the tests: a lost runner, or a download or install that failed on the network.
- Before tagging `origin`, the fix lands and the dry run repeats on the new commit.
- When a real tag's run fails, fix the cause and release the next patch version. Its release commit takes over the unreleased version's `CHANGELOG.md` section and its compare link, so the failed version never appears as released.

## Publish failure recovery

Each publish step loops over `dist-artifacts/*.vsix` and calls a `publish_with_retry` shell function. That function retries a failing VSIX up to four times, sleeping 15, 30, and 45 seconds between attempts, and captures the command output to a log. If the log matches `already exists` or `already published` (`conflict` too, on Open VSX), the function prints "Skipping <vsix> - already published" and returns success, so a partial re-run does not fail on targets that already landed. After four failed attempts the function returns 1 and the step fails.

If one target publishes and a later one fails:

- The GitHub Release already has all VSIXes attached. There is nothing to re-upload there.
- Re-running the whole workflow re-runs `verify` and the full `package` matrix, and then fails at "Create GitHub Release", because `gh release create` does not overwrite a Release that already exists for the tag.
- The direct route is to fix the underlying cause, download the artifacts from the Release, and publish the missing targets from a local shell:

  ```bash
  npm ci --ignore-scripts
  node_modules/.bin/vsce publish --packagePath damocles-<target>-<version>.vsix --pat "$VSCE_PAT"
  node_modules/.bin/ovsx publish damocles-<target>-<version>.vsix -p "$OVSX_PAT"
  ```

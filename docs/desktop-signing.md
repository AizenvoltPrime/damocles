# Desktop code signing

This document is the procedure for signing the desktop app. It covers Windows signing, the obligations that come with it, and how an Apple Developer ID would be added for macOS later.

## Where things stand

| Platform | Today | Consequence for users |
| --- | --- | --- |
| Windows x64 and arm64 | Releases so far are unsigned. The signing pipeline is in place, and the next release is signed by SignPath Foundation once the Foundation imports the release certificate ("SignPath setup") | Unsigned releases: SmartScreen warns on the first run of the installer ("More info", then "Run anyway"), and electron-updater skips the publisher check because their `app-update.yml` has no `publisherName`. Signed releases accept only an update signed by SignPath Foundation. |
| macOS arm64 | Ad hoc signed (`mac.identity: "-"`), hardened runtime off, not notarized | Gatekeeper blocks each new version until the user chooses Open Anyway under System Settings > Privacy & Security. The app does not update itself; it shows a notice that opens the release page. Voice is hidden. |
| Linux x64 and arm64 | Unsigned `.deb` and `.rpm` release assets | None. Release assets downloaded from GitHub need no package signature; the packages are not served from an apt or dnf repository. |

## Windows: SignPath Foundation

SignPath Foundation signs open source projects for free with an HSM backed certificate. It signs only artifacts that a GitHub workflow submits through SignPath's GitHub integration, and a person approves each signing request in SignPath's web UI. Its application requires an artifact that is already released, which is why the first desktop release ships unsigned.

The trade off: SignPath Foundation, not the maintainer, is the publisher Windows shows. If the application is rejected, Windows keeps shipping unsigned. Auto update is unaffected by that outcome; only the SmartScreen warning stays.

### Before applying

1. Turn on two-factor authentication for the GitHub account that owns the repository (GitHub > Settings > Password and authentication).
2. Publish the first desktop release, unsigned, from a `v*` tag, so the application can point at a released artifact.
3. Put the "Code signing policy" section of the README in its final form, using the policy text and privacy statement below, and keep the release notes linking to it. SignPath checks that these are public before it approves.
4. Confirm the privacy statement is still true (see "Privacy statement" below): the app must make no automatic network connection other than the ones it names. Check pi's version check in particular: pi reads `PI_SKIP_VERSION_CHECK`, and the desktop end-to-end harness turns it off, so confirm that the pi session path Damocles uses never runs it, or turn it off in the app and say so in the statement. pi 1.10.0 has no install telemetry.

### Applying

Apply to the SignPath Foundation open source program at https://signpath.org with:

- the repository URL, https://github.com/AizenvoltPrime/damocles, and its MIT license;
- the URL of the first desktop release and its Windows installers;
- the project description from the README;
- the roles (below);
- the browser feature disclosure (below).

SignPath Foundation signs only software built from the project's own source code; upstream open source binaries may ship inside a signed package, unsigned ("Conditions for using the SignPath Foundation certificate", https://signpath.org/terms.html). So only `Damocles.exe`, which electron-builder writes from Electron's binary with Damocles' name, icon and version, `ssh-askpass.exe`, which the desktop build compiles from `resources/askpass/ssh-askpass.cs`, the Windows server packages' `bin/helpers/browser.exe`, which `scripts/browser-helper.ts` compiles from `resources/server-bin/helpers/browser.c`, and the installers are signed. The server packages' `node.exe` is the Node project's own, signed by it. Electron's DLLs, `elevate.exe`, `rg.exe` and the koffi and node-pty modules ship as their projects publish them.

### SignPath setup

The SignPath Foundation accepted the project. Its organization "Damocles [OSS]" (ID `567f8646-d332-4f0e-88a9-7f2a21e285d9`) holds:

- Project `damocles`, repository URL `https://github.com/AizenvoltPrime/damocles.git`, with the predefined trusted build system GitHub.com linked.
- The SignPath GitHub App (`https://github.com/apps/signpath`) installed on the account with access to this repository. SignPath's connector reads the workflow run and its artifacts through it; without it every signing request fails with "Failed to retrieve GitHub App token".
- Signing policy `release-signing`: certificate "Release certificate 2026" on SignPath's HSM, submitter the CI user "CI builds", one approval by AizenvoltPrime per request, trusted build system and origin verification required. A tag run makes three requests, each approved: `browser-helpers` (in `sign-browser-helper`), then `app-executables` and `installers` (in `sign-windows`). The Foundation orders and imports the certificate after it reviews a working test setup; until then the certificate is "CSR pending" and the policy invalid, and a tag run fails at the first signing request, before anything is published.
- Signing policy `test-signing`: the self-signed "Test certificate 2026", submitter "CI builds", no approval, trusted build system and origin verification required, so a test run passes the same origin checks a release does.
- Artifact configurations `app-executables`, `installers` and `browser-helpers` (below). A run whose `sign` is on fails at the first request whose configuration the project lacks.
- The CI user's API token, stored as the GitHub Actions secret `SIGNPATH_API_TOKEN`. The organization ID and the slugs are not secret and live in the workflow.

`win.signtoolOptions.publisherName` in `electron-builder.yml` is `SignPath Foundation`, the common name of the release certificate (see "Obligations").

### Why the Windows release path has to change

- SignPath signs only artifacts a workflow uploads and submits through its action, `signpath/github-action-submit-signing-request`.
- An NSIS installer's inner files cannot be signed after it is packed. The app binaries have to be signed before the installer is built.
- Signing a file after electron-builder has hashed it breaks every Windows update, because `latest-<arch>.yml` still carries the pre signing `sha512` and `size` (electron-builder issue 9538), and electron-updater rejects the download.

One electron-builder behavior shapes every step below: it writes `resources/app-update.yml`, the app's update feed, only in the after-pack step of a build that has an `nsis` target (app-builder-lib `PublishManager`, `onAfterPack`). A `--dir` build and a `--prepackaged` build never write it. An app without that file has no update feed and can never update itself.

### The signing job structure

1. **Each Windows leg of `package-desktop`** builds the `nsis` target, not `--dir`, so the after-pack step writes `resources/app-update.yml` (GitHub provider, `channel: latest-<arch>`, `publisherName: [SignPath Foundation]`) into the unpacked app. The fuses are flipped and the asar integrity hash is embedded in this step, before anything is signed. The leg checks the unpacked app, runs the packaged end-to-end suite against it, checks it is still clean, and uploads it as `unpacked-<target>`. The unsigned installer the build also writes is never uploaded.

2. **The `sign-windows` job** on `windows-latest` waits for `verify`, `package`, `package-desktop`, `e2e-desktop`, the remote suites (`remote-e2e`, `reference-e2e`), and the macOS and Linux install and update tests (`verify-desktop-install`, `desktop-update-test`), every job that does not test the signed files, so a run that fails a check never spends SignPath's yearly artifact quota. A failure in a later job reruns with `gh run rerun --failed`, which keeps the signed artifacts and does not sign again. The job installs with `npm ci --ignore-scripts` (it holds the SignPath token), downloads both unpacked apps into `unsigned/x64` and `unsigned/arm64`, uploads their two `Damocles.exe` files and their two SSH askpass trampolines (`resources/app.asar.unpacked/dist/askpass/ssh-askpass.exe`) as one artifact (`x64/Damocles.exe`, `x64/ssh-askpass.exe`, `arm64/Damocles.exe`, `arm64/ssh-askpass.exe`) and submits it with the `app-executables` configuration. Both requests pass the `package.json` version as the `version` parameter (on a tag, `verify` has checked it equals the tag). A tag push signs with `release-signing`, and a manual run with its `sign` input on signs with `test-signing`. A manual run with `sign` off, the default, skips every SignPath step: the apps stay unsigned, step 4 builds the installers from them, and the feeds electron-builder wrote already describe those installers, so the install and update tests still run on Windows without spending quota. The action waits up to 3600 seconds per request for the approval, and the job's limit is 150 minutes.

3. **It puts the signed executables into the apps and checks them.** The signed `Damocles.exe` and `ssh-askpass.exe` replace the unsigned ones in each app, which becomes `signed/<arch>`. `scripts/check-authenticode.ps1` fails unless all four executables, both apps' `Damocles.exe` and `ssh-askpass.exe`, carry a signature from one signer. On a tag it also requires that signer to be a trusted "SignPath Foundation" certificate.

4. **It builds both NSIS installers from the signed directories** with no certificate in the environment and `win.signAndEditExecutable` off, so electron-builder neither edits nor re-signs the signed binaries:

   ```bash
   npx electron-builder --win nsis --x64 --prepackaged signed/x64 --publish never -c.publish.channel=latest-x64 -c.win.signAndEditExecutable=false
   node scripts/verify-desktop-package.ts --platform win32 --arch x64 --app signed/x64 --installer-dir dist-desktop
   npx electron-builder --win nsis --arm64 --prepackaged signed/arm64 --publish never -c.publish.channel=latest-arm64 -c.win.signAndEditExecutable=false
   node scripts/verify-desktop-package.ts --platform win32 --arch arm64 --app signed/arm64 --installer-dir dist-desktop
   ```

   Each build runs with `DEBUG=electron-builder` and is followed by `scripts/verify-desktop-package.ts`, proving signing left the fuse wire, the tree and `app-update.yml` untouched and that the installer associates `.damocles-artifact` and `.damocles-design` files (its NSIS script in `builder-debug.yml`, which the next build replaces). The job first downloads `verify`'s `fetched-assets` artifact, because the check compares the apps' grammars and wake models with the repository's.

   `--prepackaged` does not write `app-update.yml`; the signed directory keeps the one step 1 wrote, because it is not a PE file.

5. **It submits both installers as one artifact** with the `installers` configuration.

6. **It rebuilds the update metadata from the signed installers**: `node scripts/signed-windows-feed.ts --rewrite dist-desktop x64 arm64` regenerates each `.blockmap` and writes the signed file's `sha512` and `size` into `latest-<arch>.yml`, in the `files` entry and the top level `sha512`, keeping every other field as electron-builder wrote it. It uses electron-builder's `buildBlockMap(file, "gzip", file + ".blockmap")` from `app-builder-lib/out/targets/blockmap/blockmap.js`, an internal module, so electron-builder stays pinned and the path is re-checked when it is bumped.

7. **It checks the result before anything downstream runs**: `check-authenticode.ps1` on both installers and all four executables, so the two requests' signer is one, `signed-windows-feed.ts --check`, which recomputes `sha512` and `size` of every file each feed names and rebuilds each blockmap to compare it byte for byte, and the release artifact check for `win-x64,win-arm64`. It uploads `desktop-win-x64` and `desktop-win-arm64`.

8. **Downstream jobs use only the signed files.** `verify-desktop-install-windows` (`nsis`) and `desktop-update-test-windows` (`win-arm64`) install the signed installer, with the same steps as their macOS and Linux counterparts, and `attest` and `release` attach and attest the signed installers, blockmaps and feeds; all four need `sign-windows`. The N+1 installer the update test serves stays unsigned, because it is never released, and `scripts/desktop-update-override.ts` drops `publisherName` from the test install's `app-update.yml`, so that test skips the publisher check; the signed N+1 to N+2 update in "Verifying a signed release" is what covers it.

The NSIS uninstaller stays unsigned. NSIS generates it inside the installer at install time, and a file created locally carries no download mark for SmartScreen to check.

### Artifact configurations

Both configurations take a required `version` parameter, which the workflow sets to the `package.json` version, and enforce it with the product name on every file they sign, so a request signs only a file built for that release (SignPath Foundation's metadata condition). electron-builder writes `ProductName` `Damocles` and `FileVersion` the version into both. `ProductVersion` is the same version in two notations: in `Damocles.exe` it is the four-part Windows form `x.y.z.0` (app-builder-lib `winPackager.js`, `getVersionInWeirdWindowsForm`), in the installer the version itself (`NsisTarget.js`, `computeVersionKey`). A prerelease version (`x.y.z-beta.1`) therefore fails `app-executables`; releases are plain versions.

`app-executables` signs the two `Damocles.exe` files and the two `ssh-askpass.exe` trampolines, which the desktop build compiles from `resources/askpass/ssh-askpass.cs` with the same product name and versions (docs/release.md "Desktop installers"). No other file reaches SignPath, so nothing else can be signed by the Foundation's certificate. The configuration lives in the SignPath project, not in this repository, so a change to the signed files needs the same change there, or the signing request fails.

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file-set product-name="Damocles" product-version="${version}.0" file-version="${version}">
      <include path="x64/Damocles.exe" />
      <include path="x64/ssh-askpass.exe" />
      <include path="arm64/Damocles.exe" />
      <include path="arm64/ssh-askpass.exe" />
      <for-each>
        <authenticode-sign />
      </for-each>
    </pe-file-set>
  </zip-file>
</artifact-configuration>
```

`installers` signs the two NSIS installers.

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file-set product-name="Damocles" product-version="${version}" file-version="${version}">
      <include path="Damocles-Setup-${version}-x64.exe" />
      <include path="Damocles-Setup-${version}-arm64.exe" />
      <for-each>
        <authenticode-sign />
      </for-each>
    </pe-file-set>
  </zip-file>
</artifact-configuration>
```

### The browser helper

A Windows server package's `BROWSER` is `bin/helpers/browser.exe`, never a `.cmd`, because cmd.exe would parse `&`, `^` and `%` in an address (docs/invariants.md "The damocles command"). It ships inside the package, and each package's SHA-256 is in `dist/desktop/server-manifest.json`, which `package-desktop` seals into `app.asar` before `sign-windows` signs anything, so the helper cannot be signed with the app executables. The `sign-browser-helper` job signs it first:

1. It waits for `verify` only and runs on `windows-latest` with `actions: read`. It installs nothing: `scripts/browser-helper.ts` imports only Node built-ins.
2. `node scripts/browser-helper.ts --out browser-helpers` builds `x64/browser.exe` and `arm64/browser.exe` with the pinned zig (docs/release.md "Server packages"), each with `ProductName` `Damocles`, `FileVersion` the version and `ProductVersion` its four-part form. The job uploads them as one artifact and submits it with the `browser-helpers` configuration and the `package.json` version, under the same signing policy as `sign-windows`.
3. `check-authenticode.ps1` checks both signed files, requiring the SignPath Foundation certificate on a tag, and the job uploads them as `signed-browser-helpers`.
4. Each Windows leg of `package-server` downloads its architecture's file and passes it to `build:server` and `verify-server-package.ts` as `--signed-browser-helper`. Both build the helper again and refuse the signed file unless it is that build with an Authenticode signature added (the certificate table at the end cut off, the CheckSum and the certificate directory zeroed, every other byte equal), so a signing request cannot put other code into a package.

A manual run with `sign` off skips every SignPath step of the job, and `package-server` packs the unsigned helper. A run that fails after `verify` has still spent this one request: the server packages' hashes leave no later point to sign the helper at.

`browser-helpers` signs the two helpers:

```xml
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <parameters>
    <parameter name="version" required="true" />
  </parameters>
  <zip-file>
    <pe-file-set product-name="Damocles" product-version="${version}.0" file-version="${version}">
      <include path="x64/browser.exe" />
      <include path="arm64/browser.exe" />
      <for-each>
        <authenticode-sign />
      </for-each>
    </pe-file-set>
  </zip-file>
</artifact-configuration>
```

The configuration lives in the SignPath project beside the other two, and a change to the helpers' paths or metadata needs the same change there before the next signing run, test runs included.

### Test run

Actions > "Create Release from Tag" > Run workflow with "sign" ticked (`gh workflow run release.yml --ref <branch> -f sign=true`) runs the whole workflow from a branch with `test-signing`: every build, test, signing and check job runs, and `attest` and `release` are skipped, so nothing is published. `verify` skips its tag version check. Download `desktop-win-x64` from the run and check `Get-AuthenticodeSignature .\Damocles-Setup-*.exe` names the test certificate (status `UnknownError`, because it chains to no trusted root). Once a run passes, tell the SignPath Foundation the setup is ready, with a link to the run; they review it and import the release certificate.

### Verifying a signed release

- `signtool verify /pa /v` passes on `Damocles.exe`, `resources\app.asar.unpacked\dist\askpass\ssh-askpass.exe`, both installers and `bin\helpers\browser.exe` of both Windows server packages, and names SignPath Foundation as the publisher.
- Every `latest-*.yml` entry matches its signed file (the check in step 7).
- An update from an unsigned N to a signed N+1 applies. The unsigned N has no `publisherName`, so it accepts the signed installer.
- An update from a signed N+1 to a signed N+2 applies, which proves electron-updater's publisher check passes.
- The obligations below are live on the repository page and the release pages.

## Obligations

- **Roles.** Declare the Authors, Reviewers and Approvers roles publicly in the README's "Code signing policy" section. One maintainer holds all three: AizenvoltPrime (Authors: commit rights; Reviewers: reviews every change before release; Approvers: approves each signing request in SignPath).
- **Code signing policy.** The README section states what is signed, by whom, and carries SignPath's attribution and the privacy statement. Keep this document's text and the README's identical; change both in one commit.
- **Metadata.** Every signed binary carries product name and version metadata, and both artifact configurations enforce them against the release version ("Artifact configurations"). electron-builder writes them into `Damocles.exe` and the installers from `productName` and `package.json` `version`, and `scripts/askpass-trampoline.ts` and `scripts/browser-helper.ts` write the same values into `ssh-askpass.exe` and `browser.exe`.
- **Own code only.** Only files built from this repository are signed ("Applying"). A new executable this repository builds joins `app-executables`, or `browser-helpers` when it ships in a server package; an upstream binary never does.
- **Publisher check.** `win.signtoolOptions.publisherName` in `electron-builder.yml` is set to the certificate's common name (electron-builder 26 has no top level `win.publisherName` key, and electron-updater accepts a common name or a full distinguished name), so electron-updater verifies the Authenticode publisher of every downloaded update before it runs it (`NsisUpdater` reads `publisherName` from the packaged `app-update.yml`).
- **Browser feature disclosure.** The application states the browser feature in the text below.
- **The DevTools port.** `damocles.browser.devToolsPort` defaults to `false`, so the browser opens no unauthenticated debugging endpoint unless the user turns it on.

### Code signing policy text (README)

> Windows releases are signed. Free code signing is provided by [SignPath.io](https://about.signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).
>
> Team roles: Authors, Reviewers and Approvers are all [AizenvoltPrime](https://github.com/AizenvoltPrime), the sole maintainer.
>
> Signed files: `Damocles.exe`, `ssh-askpass.exe` (the SSH password prompt helper, compiled from `resources/askpass/ssh-askpass.cs`), `browser.exe` (the Windows remote server's link helper, compiled from `resources/server-bin/helpers/browser.c`) and the Windows installers, each built by this repository's release workflow from a tagged commit. Each signing request is approved by hand. The open source components the app includes (Electron's libraries, ripgrep, koffi, node-pty) ship as their projects publish them and are not signed by this project.

### Privacy statement (README)

> Damocles collects no telemetry, crash reports or analytics. It sends your prompts and files to the model providers you configure, and connects to the MCP servers and voice services you turn on. The agent's web tools (`damocles.pi.webSearch.enabled`, on by default) send its searches to Exa (`mcp.exa.ai`) and may fetch pages through Jina Reader (`r.jina.ai`), and its browser (`damocles.browser.enabled`, on by default) loads the pages the agent opens. A provider sign-in (Sign in with Claude, ChatGPT, xAI, Kimi Code, Meta, OpenRouter or GitHub) contacts that provider's sign-in endpoints, such as `auth.x.ai` for xAI, `auth.kimi.com` for Kimi Code, and `auth.meta.com` and `api.meta.ai` for Meta; Sign in with GitHub contacts `github.com` (or your GitHub Enterprise domain) and GitHub Copilot's API, which also turns on the models your Copilot plan allows; Sign in with OpenRouter opens `openrouter.ai` and exchanges the approval for a key there. With a GitHub Copilot sign-in, Damocles reads whether GitHub bills the account by tokens (`copilot_internal/user` on `api.github.com` or your GitHub Enterprise host), with that sign-in's GitHub token, at startup, after a sign-in change, and when a turn starts or the prompt cache would be warmed at most once an hour (a minute after a failed check). With a Claude subscription sign-in, `/usage` also reads your account profile from Anthropic (`api.anthropic.com/api/oauth/profile`). With image generation turned on, `GenerateImage` sends the agent's image prompt to the chosen model's provider, OpenRouter or Radius, and to Radius also the chat's session id. With an OpenRouter key or sign-in set, at startup, when the key changes and after a sign-in, Damocles asks OpenRouter which models the key may use (`openrouter.ai/api/v1/models/user`) and downloads pi's OpenRouter model list from pi.dev (`pi.dev/api/models/providers/openrouter`). With a TypeSafe key or an OpenRouter key or sign-in set, the memory judges send memory text and your prompt to TypeSafe's Jev classifier, directly or through OpenRouter; with neither and an OpenAI API key, or when you choose it, to OpenAI's Decisions API (GPT-6 Luna); and when you choose another classifier, to its provider (OpenRouter, GitHub Copilot, OpenCode, Baseten or Radius). The desktop app also contacts GitHub (github.com and its release download servers) at startup, every 4 hours and after the computer wakes to check for a newer release, and on Windows and Linux to download it; Settings › About › Check for updates automatically turns those checks off, leaving only the checks you ask for. For remote development (see "[Remote development](remote-development.md)"), the desktop app connects over SSH, through your OpenSSH client, only to the hosts you connect to, and sends them what "[What reaches the target](remote-development.md#what-reaches-the-target)" lists; forwarded ports travel inside that connection. A host downloads the Damocles server package from this project's GitHub releases; when it cannot, and for a WSL distro or a dev container on this computer, the desktop app downloads the package from GitHub itself. Opening a dev container runs the Dev Containers CLI, which pulls the images and Features its configuration names. With GitHub or GitLab accounts in the desktop app (see "[Git hosting accounts](git-hosting.md)"), Damocles contacts only the servers you sign in to or add, and sends each token only to its own server; tokens are kept on this computer in `secrets.json`, encrypted with a key your operating system's keychain holds. To those servers it sends the sign-in and sign-out requests and the reads that follow a sign-in (your profile, the server's version, your GitHub organizations' access), the checks of which account can push to or read a repository whose remote is on that server, and a commit you expand or blame, to find the merge request that merged it. While their settings are on, it also reads the repository's CI status and job logs (`damocles.desktop.forge.ciStatus`) and branch protection rules (`damocles.desktop.forge.branchProtection`), and asks about commit authors to find their pictures (`damocles.desktop.forge.showAvatars`), which on GitLab sends their email addresses. Pictures hosted elsewhere, such as Gravatar, are fetched without a token. Clone from Your Repositories, Publish, Fork, a CI job's Retry or Cancel and the agent's GitHub and GitLab tools (`damocles.desktop.forge.agentTools`, whose writes follow your permission mode and rules) send what they act on. Git on a remote host gets an access token for one request at a time; refresh tokens and client secrets never leave this computer. The desktop app downloads a theme file, over https from the link's host, which the install card names, only when you install a theme from a link (one you paste in Settings › Appearance or a `damocles://theme/install` link you open) or the agent installs one through its web tools under your WebFetch rules; the download comes before you choose Install. The desktop app reads the community theme store's signed list from GitHub (`raw.githubusercontent.com`, the `AizenvoltPrime/damocles-themes` repository) when you open Browse in Settings › Appearance or choose Check for updates there, with the theme previews Browse shows; while a theme installed from the store is on this computer, it also reads that list beside the app's own update check: the automatic checks, under the same Check for updates automatically switch, and a check you start from Help or Settings › About. Installing or updating a store theme downloads its file from GitHub's release download servers. Settings › Appearance › Community store turns every store request off. It sends nothing else to any networked system unless you ask it to.

### Browser feature disclosure (application text)

The text sent with the application:

> Damocles has an optional browser feature, off by default (`damocles.browser.enabled` is `false`). When a developer turns it on, it drives the developer's own installed Chrome, on the developer's machine, against sites the developer chooses, for testing web apps and for web research. It uses Patchright, a Playwright fork, over the Chrome DevTools Protocol. It is not a hosted service and does not run without the developer. Its remote debugging port (`damocles.browser.devToolsPort`) is off by default.

Since the application, the browser feature is on by default (`damocles.browser.enabled` is `true`). It drives the developer's installed Chrome, Chromium or Edge with separate Damocles profiles (`~/.damocles/browser-profile`, and one per remote host under `~/.damocles/browser-profiles/`), not the developer's own browser profile. The browser starts only when the agent or the developer opens a page, and the agent may open pages on its own during a task. A remote chat's agent drives the browser on the developer's computer.

## macOS: adding an Apple Developer ID later

Adding a Developer ID is packaging configuration and CI only:

1. Join the Apple Developer Program (individual, 99 USD per year).
2. Create a Developer ID Application certificate and an App Store Connect API key for notarization. Store the certificate (`CSC_LINK`, `CSC_KEY_PASSWORD`) and the API key (`APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`) as GitHub secrets for the macOS leg.
3. In `electron-builder.yml`, replace `mac.identity: "-"` with the certificate identity, set `hardenedRuntime: true`, add an entitlements file with `com.apple.security.device.audio-input`, add `NSMicrophoneUsageDescription` through `mac.extendInfo`, and turn on notarization.
4. Switch the macOS updater from notice to self update: in `src/desktop/main/updater.ts`, give darwin the Windows and Linux path (`autoDownload`, the restart toast, `autoInstallOnAppQuit`). The zip target and `latest-mac.yml` already exist, so no format change is needed.
5. Show voice on macOS by lifting the capability gate in `src/desktop/local-services/capabilities.ts`.
6. Update the README, the release notes caveats and this document.

Existing ad hoc installs cannot update themselves to the first signed build, because Squirrel.Mac applies only an update whose signature matches the installed app. Those users download the first signed build once by hand.

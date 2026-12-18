# Development

This page covers building Damocles from source, the development commands, packaging the extension and the desktop app, and the extension's architecture.

## Building from source

1. Clone the repository.
2. Run `npm install` with Node.js 24.16 or later (`engines.node`; `.npmrc` sets `engine-strict`, so npm refuses an older Node).
3. Run `npm run build`.
4. Press F5 in VS Code to launch the Extension Development Host.

## Commands

```bash
# Install dependencies
npm install

# Build extension and webview
npm run build

# Watch mode for development
npm run dev

# Type check
npm run typecheck

# Run tests
npm test
```

`scripts/smoke-desktop/` drives the dev desktop app with a real model, one step at a time, for manual smoke tests; its README covers the setup.

The Vite builds (`build:webview`, `build:shell`, `watch:webview`) run Vite under `node --max-old-space-size=4096`. Rollup holds every module's syntax tree until the bundle is written, and both graphs, Monaco among them, need more than 2 GB of heap (`build:shell` failed at 2048 MB and passed at 2304 MB on 23 November 2026). Node's default heap limit scales with the machine's memory and is about 2 GB on the 7 GB macOS runners, so an unpinned build aborts there with "JavaScript heap out of memory".

## Packaging the extension

To create a distributable `.vsix` file:

```bash
npm run build && npm run package
```

This generates `damocles-<version>.vsix`, which can be installed via:

- **VS Code UI**: Extensions → `...` menu → "Install from VSIX..."
- **Command line**: `code --install-extension damocles-<version>.vsix`

## Packaging the desktop app

To build the desktop app installer for the current platform into `dist-desktop/`:

```bash
npm run dist
```

It never publishes. See [Releasing Damocles](release.md) for the release workflow and the other platforms, and [Desktop code signing](desktop-signing.md) for the signing procedure.

For a build with no GitHub release, `npm run dist:local` also builds all eight remote server packages (Docker for the Alpine ones) and copies them into the packaged app's server cache on this computer, so remote installs work whatever the version number: SSH hosts, and containers on them, get the package uploaded from that cache, and WSL distros and local containers copy it. Such a build installs a server only from that cache, so its installer run on another computer, or an app an earlier `npm run dist:local` made, installs on no host; run `npm run dist:local` on the computer that runs the app and install what it makes. A plain `npm run dist` packs whatever dev server manifest is in `dist/desktop/` and fills no cache, so its app installs on no host either, and the packaged app refuses an incomplete manifest.

## Journey specs

The sidebar's user journeys run end to end as `e2e/desktop/journey-s1-worktrees.spec.ts`, `journey-s2-by-date.spec.ts`, `journey-s4-narrow.spec.ts`, `journey-s5-folder-missing.spec.ts` and `e2e/remote/journey-s3-remote.spec.ts`, each in a 1280 px window and in the narrowest window at the largest text size. S2 has no Clear search button, so its user empties the searchbox and turns the tag chip off; S5's folder states come from fixtures: a folder moved while the app was closed, core's e2e hook pausing a move, and a folder on a volume this computer lacks. These items of a journey run in other specs:

| Journey | Item | Specs (`e2e/desktop/` unless the path names `e2e/remote/`) |
| --- | --- | --- |
| S1 | Starred tabs by key, tab menu and drag (the gap and the dragged chat opening) | `keyboard.spec.ts`, `chats-sidebar.spec.ts` |
| S1 | Editor tab reorder by drag (the gap the other tabs slide aside to open), key and menu, kept across a relaunch | `editor.spec.ts` |
| S1 | Worktree group reorder by menu and keys | `worktree-chat.spec.ts` |
| S1 | Files drag, move and copy, row menus, Cut, Copy and Paste | `files-transfer.spec.ts`, `files.spec.ts` |
| S1 | A row's Star, Rename, Tag and Delete | `chats-sidebar.spec.ts` |
| S1 | Chat header controls folding into More | `screenshots/slice4-chrome.screenshots.ts`, `screenshots/starred-header.screenshots.ts` |
| S1 | Artifacts panel, artifact and gallery tabs, chat delete with its artifacts | `screenshots/artifacts.screenshots.ts` |
| S1, S4 | Narrow-width folding | each journey's narrow run, `layout.spec.ts`, `screenshots/project-views.screenshots.ts` |
| S2 | Tag color picker | `chats-sidebar.spec.ts` |
| S2 | Tab menu (move, reset order, split, unsplit, hide) and the +N menu | `layout.spec.ts` |
| S3 | The CI jobs menu's Copy link and Add to Chat | `forge-ci.spec.ts` |
| S3 | The project menu by Shift+F10 | `keyboard.spec.ts` |
| S3 | Drag reorder of host groups and projects | `project-order.spec.ts`, `e2e/remote/several-folders.spec.ts` |
| S3 | The Artifacts panel's empty state | `screenshots/artifacts.screenshots.ts` |
| S3 | A dev container's cap folding its project away and back | `e2e/remote/devcontainer-local.spec.ts` |
| S4 | Details card along the arrows, Tab, Escape and the other ways it closes; its placement and Add to Chat | `graph.spec.ts` |
| S4 | Search results, Open in editor, replace preview, Replace All and Dismiss | `search.spec.ts`, `search-editor.spec.ts` |
| S4 | Fold and Unfold tools | `journey-s2-by-date.spec.ts`, `layout.spec.ts` |
| S5 | Stop moving… and the preflight behind Locate… | `project-locate.spec.ts` |

The starred tab groups and drafts design has its journeys in `e2e/desktop/journey-starred-groups.spec.ts` (S1 strip, S2 group editor, S3 menus) and `e2e/desktop/journey-drafts.spec.ts` (S4 drafts). Its widths are chat-pane widths, so each runs with the chat pane alone at 480 and 1280 px (the sidebar and editor hidden, the window's minimum lowered for the narrow pane) and in both windows above. S1 seeds its strip without the offline host's tab. S4 restores a draft whose MCP resource's server restarted, whose artifact is gone and whose CI job is past the attachment cap, and asserts core's refusal text; the composer's terminal and MCP resource chips keep their full labels ("Remove Terminal: npm test · 38 lines" where the design says "Remove npm test output", and "Remove auth-flow.md · docs-server"), and Retry is clicked with `force`, since Playwright clicks no `aria-disabled` control. These items run in other specs and unit tests:

| Journey | Item | Specs (`e2e/desktop/` unless the path names `e2e/remote/`) and unit tests (`*.test.ts`) |
| --- | --- | --- |
| S1 | Drag in a group, out of it, by its chip, onto a collapsed chip, and hold to group; Escape during a drag | `starred-groups.spec.ts`, `starred-tabs.test.ts` |
| S1 | The unstarred-open state | `screenshots/starred-header.screenshots.ts` |
| S1 | The dragged tab's look (the frozen drag frames), Ctrl+Shift+PageUp/PageDown across a group's edge | `starred-tabs.test.ts` |
| S1 | An offline host's tab dragged without opening | `starred-tabs.test.ts` |
| S2 | Rename and custom states, a click outside, arrow keys across the swatches | `star-group-editor.test.ts` |
| S3 | F2 on a chip, the Add to group submenu, the Unstar group confirm | `starred-groups.spec.ts` |
| S4 | Every part of a draft across a switch, an unload and a relaunch; the close confirm; queued messages at a quit | `chat-drafts.spec.ts`, `e2e/remote/remote-drafts.spec.ts` |
| S4 | The row's draft dot under its hover actions | `chat-row.test.ts` |
| S4 | The no-notice state, Dismiss, a refused Re-attach | `RestoreNotice.test.ts` |

## Architecture

- **Extension Host** (Node.js): runs the pi agent engine, tools, permissions, and all subsystems
- **Webview** (Vue 3 + Tailwind): chat interface
- **postMessage Bridge**: communication between extension and webview

The rules and failure modes behind each subsystem are in [Invariants](invariants.md).

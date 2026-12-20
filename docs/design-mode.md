# Design mode

This page covers design mode: how a design chat starts, what it may change, the checks a design passes, versions and their approval, the desktop preview tab, Open in browser, and comparing your running app with a design. The rules behind it are in [Invariants](invariants.md#design-mode).

Design mode is on by default. `damocles.design.enabled` turns it off, in Settings › Tools & integrations (Design mode) or the Design group of the Tools panel; it applies from user settings only. While it is off the agent has no design tools, StartDesign refuses, and an existing design chat refuses messages until you turn it back on.

## Starting a design

Ask the agent to design first. It calls StartDesign with a title and a brief, which opens a linked design chat titled "Design · {title}"; there is no button for it. In the desktop app the design chat is listed nested under its main chat. Calling StartDesign again reopens the same design chat and sends it the new brief.

The designer reads your app before it draws. Inventory records its components, screens, types, stores and actions, ExtractTokens its tokens, breakpoints and fonts, and ImportAsset copies a font or image into the design, from your project, another file on the chat's machine, or an https URL. It asks whether you want static mockups or an interactive prototype, then about every design choice your brief, the app and the current decisions leave open, and each answer becomes a numbered decision (D1, D2, ...); see [Decisions](#decisions).

## The design folder

Each design has a folder under `~/.damocles/designs/<chat id>/<name>/`, named by the chat it belongs to: the design StartDesign opens is `designs/<chat id>/design/`, and a fork's is `designs/<fork chat id>/design/`. The design's id is `<chat id>.<name>`. The designer writes only these files of its own folder:

- `design.md`, whose frontmatter names the app and the viewports (`primary`, `checked`, `journey`)
- `screens/<name>.html`, one file per screen
- `shared/<name>.css` and `shared/<name>.js`, styles and scripts several screens link (`../shared/<name>.css`), such as the app shell, so it is written once
- anything under `variants/`

RemoveDesignFile deletes a screen, a variant file or a shared file; for a screen it also deletes its journey files, its manifest entry and its check record. It never deletes `design.md`, `tokens.css` or another file Damocles writes. A rewind brings the files back.

Damocles writes the rest: `manifest.json`, `decisions.md`, `inventory.json`, `tokens.css`, `assets/`, `references/`, `feedback/` and each screen's journey files. No tool of any chat writes those files, in any mode. All of `~/.damocles/designs` is Damocles' own data for every tool but Write, Edit, GenerateImage and ImportAsset ([Control files](permissions.md#control-files)): the shell, an MCP tool and any other tool only read it, so designer files are written with Write and Edit under the design write rule, and a shell command that writes, copies, links or removes anything there is refused, in every mode, YOLO included, with a reason naming Write, Edit and GenerateImage, and RemoveDesignFile, which deletes screens, variants and shared files, for a designer file and ImportAsset and ExtractTokens for a file below `assets/`. Designer names compare without case only on Windows and macOS, as their file systems do, never hold a `.`, `..` or `\` segment, and may start with `.` (`screens/.draft.html`, `shared/.base.css`). Cross-chat state (the link to the main chat, finished versions and their approvals, briefs, check records) lives in `~/.damocles/designs/<chat id>/.state/<name>/`, which checkpoints never capture.

## What a design chat may do

A design chat's permissions are fixed and hold in every mode, YOLO included, before any hook:

- It stays in Default mode, with no plan mode.
- Edit and Write of its own designer files run under your permission rules, and any other write is blocked.
- A shell command runs only when it is proven read-only; any other is blocked, and the designer is told why.
- It gets only the browser tools that read.
- A pi extension's tool and an MCP tool not annotated read-only ask every time, and a deny rule denies them.
- GenerateImage asks.
- ImportAsset of a file, whether a project path or another file on the chat's machine, runs as a Read of that file would, so Read rules apply to it (`Read(secrets/**)` covers both `path` and `file`); it names another file as Read does (an absolute path, `~/` or `file://`), following a symbolic link as Read does and refusing a file with another hard link. A `path` is written as the project names it, relative to the working folder; one that the tool and the Read rules would read as different files (a space around it, a leading `@` or `~/`, a URL, a Unicode space, a `\` off Windows, a drive or any `:`) is refused. It writes only this design's own `assets/<name>`, as written and as it resolves, in the design folder's write lane, never through a link, never a file with another hard link and never in place of a file, reusing a file of the same name and bytes and numbering a name taken in any case, in the file system's own comparison or one Windows reads as a device. An `Assets/` folder a file system that ignores case takes for `assets/` is refused, since screens load and bundles carry only `assets/`. From a URL it runs as a WebFetch of that URL would, so `WebFetch(domain:example.com)` deny and ask rules apply to it, and only while Web search is on in Settings. Your ImportAsset rules apply too, and the stricter rule wins. All run without asking unless a rule says ask or deny. A URL must be https, every redirect included, and private and local network addresses are refused; a redirect to another host that a deny or ask `WebFetch(domain:…)` rule matches is not followed, and the designer is told its URL to import as a call of its own. The file's bytes must be the type its name says: a `.png` URL that serves a web page is refused, and a URL with no extension takes the type of its bytes. ImportAsset takes PNG, JPEG, GIF, WebP, AVIF, ICO, SVG, WOFF, WOFF2, TTF and OTF, at most 5 MiB, and saves a JPEG as `.jpg`. A design that uses an AVIF image needs the updated app on every device that views it; an earlier app does not serve AVIF. Outside a design chat the same tool copies into an artifact's `assets/` instead ([Artifacts](artifacts.md#writes)).
- In the desktop app OpenPreview opens or shows a page's preview tab, a screen or a variant such as `variants/accent/b.html`, on the device that shows the design chat.
- It delegates parallel work to subagents, never teams; a design chat has no team tools and no team guidance. A subagent that edits files writes the same designer files, and a read-only one (Explore, Plan) writes none. Its subagents verify with DesignCheck, and on the desktop with DesignScreenshot and PreviewJourney too, and one that can ask may ask you about choices inside their area. The question names the subagent. An option you choose is recorded as one of the design's decisions; words you type instead are kept on the design chat's record, and the designer records what you meant with RecordDecision, quoting you. The designer sees both with the subagent's result.

A design chat keeps its conversation: `/clear` there is refused, and New Session and Reload leave it alone.

## Checks

DesignCheck checks every screen and every shared file without a model call. A shared stylesheet meets the token, network and asset rules of a screen's `<style>`, and a shared script the script rules of a screen (no script in a static design, `motion.reduced-motion`); its issues name the file, such as `shared/base.css`. A page may load files of `assets/` and `shared/`, and `tokens.css` as a stylesheet, each relative to the page's own folder (`../shared/base.css` from a screen). Its errors block a version, and its warnings travel with it. Each rule's severity is fixed:

| Rule | Severity | Catches |
| --- | --- | --- |
| `ds.component-known`, `ds.variant-known`, `ds.bind-known` | error | A component, variant or binding the inventory lacks |
| `ds.decision-known`, `ds.new-cites-decision` | error | A cited decision that does not exist, or new UI (`data-ds-new`) that cites none |
| `tokens.color`, `tokens.spacing`, `tokens.radius` | error | A literal value where a token belongs |
| `tokens.unknown-var`, `tokens.redefined` | error | A `var()` of a token not in `tokens.css`, or a token set to a literal |
| `tokens.not-loaded` | error | A screen that uses a token while neither it nor a stylesheet it loads (`@import`s followed) loads `tokens.css`, so the token renders unset in the preview and every export |
| `screen.states`, `screen.size` | error | Malformed `data-ds-screen` or `data-ds-states`, too many screens, or a screen over 2 MiB |
| `design.frontmatter` | error | Missing or unresolved `design.md` frontmatter |
| `fidelity.static-no-scripts` | error | A `<script>`, an inline `on*` handler or a `shared/` script in a static design, or in one with no Fidelity decision, which is served and exported static |
| `links.no-javascript`, `net.no-external`, `assets.local-only` | error | A `javascript:` link, a network load, or an asset outside the design |
| `assets.exact-case` | warning | A load of a file of `assets/` or `shared/` spelled in another case than the folder spells it, which the preview finds on Windows and macOS and an export does not |
| `a11y.control-name` | error | A control with no accessible name |
| `layout.overflow` | error | An element wider than the viewport (desktop) |
| `ds.hidden-required` | warning | A bound field hidden at one checked width and shown at another (desktop) |
| `journey.required` | error | A screen of an interactive design with a control and no passing journey (desktop) |
| `decisions.conflict` | error | A decision from your answer that conflicts with another current decision, until a refining decision resolves it |
| `decisions.unchecked` | warning | A decision recorded while its conflict check could not run |
| `ds.decision-replaced` | warning | A screen that cites a replaced decision |
| `motion.reduced-motion` | warning | A script that animates (`requestAnimationFrame`, `setInterval`, `.animate()`) and does not itself check `prefers-reduced-motion` (a screen's inline scripts together, each linked script on its own, a `shared/` script once, on the script), or `@keyframes` while none of the screen's styles, linked ones included, checks it (WCAG 2.2.2, 2.3.3) |

A screen's journey and its width checks hold for its render inputs: the screen, `tokens.css`, every file it loads (through `src`, `srcset`, `poster`, `data`, a `<link>`, an SVG `<use>`, `<image>` or `<feImage>` `href` or `xlink:href`, a `url()`, a bare `image-set()` string, or an `@import`, followed through every stylesheet it reaches), and, when the screen runs any script (a `<script>` that is no data block, or an inline `on*` handler), every file under `shared/` and `assets/`, since a script can load any of them. So an edit of `shared/base.css` makes only the screens that load it run their journeys and width checks again, and an edit of `shared/app.js` those that run scripts. In the desktop app DesignCheck also renders each screen at the checked widths, `viewports.checked` in `design.md` or else 390 px and each breakpoint, and sweeps from 320 px to the widest breakpoint in 8 px steps for overflow. Width checks need the chat open in the Damocles app. A remote design chat with no app attached checks statically and says so.

LoadDesignSkill loads a design skill: `accessibility-states`, `empty-states`, `loading-skeleton` or `responsive-layout`. A loaded skill's hints join DesignCheck at the severity each hint declares, until a rewind goes back past the load.

## Decisions

Every design choice is a numbered decision (D1, D2, ...) with its source: your words in the chat, the text you typed into an answer, a change note, a steer you sent a subagent, a brief (whose message names its id), a markup pin, a kept tweak or a reference row. Damocles records each one in the design chat itself, so a rewind or a fork keeps exactly the decisions of its branch, and `decisions.md` lists the current decisions first, then the replaced ones.

- **Answers.** An AskUserQuestion answer that picks an option records a decision; one where you only typed your own text records none, and the designer records what you meant with RecordDecision, quoting you. This holds for a subagent's question too: what you typed or noted there is kept in the design chat, where the designer can quote it. Answering the same question again replaces the earlier decision; an answer to another question with the same short title does not, and is checked against it like any other decision. A question about an element of a reference image names that element, and the decision its answer records keeps it: `decisions.md` lists it as `Reference: R<n>#<element>`, and the decision's chip names it.
- **Changing your mind.** A new decision names what it replaces (`replaces`) and should restate what still holds, or names the decisions that stay valid beside it (`stillHolds`). A decision the designer records with the same title as a current one must name it.
- **Conflict check.** Before a decision is recorded, the background model checks it against the current decisions. RecordDecision is refused when the new decision contradicts or restates one it does not name. Your answer to a question is never refused: its conflict is flagged, DesignCheck reports it, and FinishDesign waits until the designer records a decision that resolves it. So two current decisions can conflict only while such a flag stands; once a later decision replaces either one, the flag shows as resolved.
- **No background model.** When the check cannot run, the decision is recorded unchecked and DesignCheck warns. FinishDesign checks it again; if it still cannot, the approval names the unchecked decisions, so you approve knowingly, and the version and the main chat's report record them.

The main chat's report lists the current decisions only, and tells it that a decision outranks its brief, since you made it later. When it reads `decisions.md`, it is told that the replaced decisions after the current ones no longer apply.

## Versions and approval

FinishDesign runs DesignCheck, and in the desktop app the width checks and the journey gate, and refuses on any error. When nothing changed since the latest version, it returns that version again without asking. Otherwise the design chat asks you, in every mode, YOLO included:

- **Approve and send to main chat** (Approve the version, for a design with no main chat) makes the next version, v1 first, and sends it to the main chat.
- **Request changes** sends your note back to the designer, who keeps working and finishes again.
- **Stop** ends the designer's turn with no version.

Each version keeps its files: the commit stores every file of the design folder but `manifest.json` and `decisions.md` in the state folder's `versions/objects/` and names each by its SHA-256 and size in `versions/v<n>.json` (`files`), so an older version can be exported after the folder changed. A version finished before Damocles kept version files has none.

A finished version reaches the main chat once as a "Design finished · v{n}" card, and the agent plans against it. An idle main chat starts a run in its current mode. A main chat that is closed gets the card when it opens, after a notification with Open chat.

A main chat can have several designs: its own, the one StartDesign opens, and each design imported into it. Each delivers its versions on its own, and a plan approval records the version of every one with a delivered version, showing one card per design. When a version of one design is newer than the one you approved the plan against for that design, the main chat stops after its current tool batch and asks: **Update the plan and re-approve** turns plan mode on so the agent submits the plan again, and **Finish v{n} first** lets it finish the approved version. A plan approved against your own design's v3 and an imported design's v2 pauses at the imported design's v3, never at your own v3.

## Export and import

Export design… (the design chat's sidebar row, its header's menu, the command palette, the app menu) opens one dialog with four formats: Bundle, HTML, PDF and Image. The version select applies to every format; the references checkbox is the bundle's only. HTML, PDF and Image take the ticked screens (all by default, at least one, up to 64) and "Include every state", offered only when a ticked screen declares a state; PDF and Image also take sizes, the version's breakpoints from 320 to 2560 px with its main size ticked. A version with no pages to offer, or whose main size is outside that range, exports as a bundle only, and the dialog says so. The summary counts the pages or images, a count past the limit (2,048 HTML pages, 1,024 PDF pages or images) says so and disables Export, and the running phase counts "Building pages n of N", then "Rendering n of N" for PDF and Image. Cancel ends every step and leaves no file.

The bundle is a `.damocles-design` file of one version (`src/core/design/design-bundle.ts`):

```
bundle.json                {kind: 'design', schemaVersion: 1, title, version, originalDesignId, exportedAt, appVersion}
decisions.json             the version's current decisions
files/**                   the version's files a design folder takes in
versions/v<n>.json         every version's record up to it
versions/objects/<sha256>  each of the version's files' raw bytes, once
```

- **Which versions.** A version that kept its files exports from them, whatever the folder holds now. The latest version finished before Damocles kept version files exports from the folder only while the folder still holds exactly its content; any other such version is offered disabled ("Finished before Damocles kept version files"), and so are an imported design's earlier versions, whose files the bundle did not carry. The dialog shows each version's size and the references and feedback that version holds, read from its record (from the folder for the latest version that predates version files); a version whose files pass the bundle's 256 MiB is refused before any is read.
- **What it carries.** `design.md`, `screens/`, `shared/`, `variants/`, `tokens.css`, `inventory.json` and `assets/`; `references/` and `feedback/` only with "Include reference images and markup feedback", offered only for a version that has some. Never `manifest.json`, `decisions.md`, the journey files or the state folder's check records: Damocles makes them again, and a screen's journey runs again in the importing design.
- **Nothing of the source chat.** Version records travel with no design, chat or call id, a reference's `R<n>.json` with its user message id emptied, journeys left out, and `originalDesignId` is an opaque hash of the design's id that names the design across its bundles, never the chat. The summary shows the export date and the Damocles version.
- **Import.** Prepare reads the bundle whole within the bundle bounds (docs/artifacts.md "Limits") and checks every entry: names that cannot leave the folder (no `\`), only the files above, spelled exactly so on every host (`Screens/a.html` is refused, as a designer on Linux could not edit it), no two a file system may read as one file (`variants/é.html` beside `variants/É.html`, or the same name composed and decomposed), no file that is also a folder on another's path, none that is or lies below a settings, hooks, MCP or pi file the permission gate names in any folder (`variants/.mcp.json`) or a `.git` folder, each object against its hash, every record whole, its names, decision choices and warning texts read as one line of visible text, `files` only on the exported version and naming only objects present, `files/` equal to them at their sizes, `decisions.json` equal to the exported version's decisions, `inventory.json` an inventory, a reference or feedback note a JSON object with no user message id, and a reference's note naming its own image (`references/R<n>.<png|jpg|gif|webp>`). The summary shows the decision count, the version history and "Creates a design chat under <chat>". Import design writes the new design `<chat>.<slug>-i<8 hex>` into the importing chat's folder: its state folder first, whose `link.json` marks it `imported {file, originalDesignId}` and names the chat as its main chat, then the design folder, the objects and every record under its own number. A folder already there, or a chat folder that resolves elsewhere, is refused; a failed write removes both folders. The importing chat gets the link and the bundle's version as an "imported" card with no run, which names the bundle file and calls the check the bundle's; the agent reads every title, decision and warning the bundle gave quoted, as the bundle author's text. The design chat, stored as a chat before it opens so it is kept across a restart before its first message, opens nested under it holding the bundle's decisions, those approved unchecked still unchecked, with no brief and no run. Its empty transcript names the design and its version and offers design prompts (`EmptyState.vue`), none while design mode is off. Its sidebar row counts the bundle's version as finished, so Export design… is offered at once. Its next approved version numbers past the bundle's and goes to the importing chat. A design chat and a chat with design mode off take no import, and a busy chat is asked to wait.
- **Standalone pages.** HTML, PDF and Image start from the same pages, which the chat's machine's core builds from the version's stored files (`src/core/design/design-pages.ts`, through the shared builder `src/core/page-folders/standalone-page.ts`): each screen, and each declared state when "Include every state" is ticked, as one self-contained page, its files inlined as data URLs as an artifact's standalone page inlines them (docs/artifacts.md "The standalone page"). The page's policy mirrors the version's own preview: no scripts for a static design, inline and `data:` scripts for an interactive one, never `unsafe-eval`, and no network, frames, workers or form posts. A state page carries `data-damocles-state` and hides the other states' blocks. Module scripts that import other files of the design run through an import map (docs/artifacts.md "The standalone page"). Pages carry no app theme. A page reads the version's files only as spelled, as a bundle carries them: a screen file not named `.html` exactly, or past 2 MiB, is not offered, a screen keeps its first 31 states besides `default`, and a load spelled in another case than its file stays as written (DesignCheck's `assets.exact-case` warns about it).
- **HTML.** A zip of `<slug>-v<n>/index.html`, which links every exported page, and `screens/<stem>.html` and `screens/<stem>.<state>.html`; links between exported screens work unzipped, and a link to a screen left out stays as written. One page saves as that `.html` file.
- **PDF.** One file, one page per screen × size × state, each the screen's width by its content height up to 16,384 px (at 0.75 pt a px), printed under screen media so a print rule does not apply. One bookmark per page names it "<screen> · <size>" or "<screen> (<state>) · <size>"; the document's title is "<design> v<n>" and its language the app's. The pages are merged on a worker thread (`src/desktop/pdf-merge-worker/`).
- **Image.** One PNG per screen × size × state, the size's width by the content height up to 16,384 px, in a zip as `<stem>[.<state>]-<width>.png`; one image saves as that `.png` file. A screen taller than 16,384 px is cut there, and the completion toast names the cut pages, for PDF too.
- **Limits.** The version's files read for the pages 256 MiB, the pages unpacked 256 MiB, the pages zip 100 MiB and one page 32 MiB; a page's PDF 64 MiB, the merged PDF 256 MiB; one PNG 128 MiB and the PNG zip 2 GiB. A limit passed mid-export ends the dialog in its failed phase, naming the limit.
- **Remote chats.** `design.versions`, `design.exportStart`, `design.importPrepare` and `design.importCommit` are under the `FEATURES` name `design.bundles`; the bundle moves in the artifact transfers' chunks. `design.exportPages`, its progress event and the screens and sizes `design.versions` adds are under `design.exportPages`: the host's core builds the pages and main renders PDF and Image on this computer. The progress event `{exportId, built, total, page}`, `page` the title of the screen just built, reaches every app attached to the host with the feature, and only the app that started the export follows it. A server without it offers only the bundle, with "Update the Damocles server on {host} to export HTML, PDF and Image."

## Rewind and fork

A design chat's checkpoints capture its design folder, not your project. Its rewind dialog offers:

- **Rewind**: continues the design in a new chat. The old chat becomes read-only, listed below the new one.
- **Files only**: puts the design files back. The conversation and decisions stay.
- **Fork from here**: a separate design in a new chat, from the files at that point, with no main chat.

A rewind in the main chat carries its own design's link to the new chat; an imported design stays with the chat it was imported into.

## Desktop preview tab

The desktop app opens a screen's preview as an editor tab of the design chat at the designer's first write of it, from Open preview on a card or in the design chat's header, and from Open preview in the menu of a screen's own editor tab, which shows the design chat first. The page runs sandboxed with the network off, and scripts run only in an interactive design. A designer edit reloads it, and so do new tokens, an imported asset and a removed file. A link to another screen moves the tab to that screen once its facts arrive, at the state last chosen there in this tab, and Back and Forward in the toolbar (Alt+Left and Alt+Right, or Cmd+[ and Cmd+] on macOS) walk the pages it showed. A link to a page the design does not have leaves the tab on its screen and shows that no page is there; Back returns. Markup marks belong to the screen they were drawn on: each screen of a tab keeps its own until it is sent.

- **Width**: presets for 390 px and each breakpoint, the primary width from `design.md` (1280 px when absent), Fit, a typed width from 320 to 2560 px, and a drag handle (arrow keys move 1 px, Shift+arrow 10 px).
- **State** shows each state the screen declares, and **Provenance** outlines each element and shows where it comes from on hover.
- **Screenshot** adds a capture of the live page to the design chat's composer, marked as a preview so it is not saved as a reference.
- **Markup** freezes the page at its width and state for pen, arrow, box and pin marks (Change or Note pins, at most 64 marks). Send to designer saves them as `feedback/F<n>` and sends them as your next message. While the designer works, they reach it at its next step as a message of their own, as a message you type does.
- **Tweaks** shows the controls the designer declared with DeclareTweaks. Each stop is one of your tokens, it restyles only the live preview, and Keep sends "Keep: {label} → {token}" to the designer, at its next step while it works, and the designer records it as a decision.
- **Browser** opens the screen in your own browser.

PreviewJourney runs a scripted journey on a screen at each journey width, finding elements by role, label, placeholder or text, exactly or with `exact: false` by a part of the text, as Playwright does, and saves it as `screens/<name>.journey.json` and a Playwright test, `screens/<name>.journey.spec.ts`. A press focuses its target and sends the key to the focused element; a target that takes no focus leaves the focus where it was, so the element focused before it, or the page when none is, receives the key, as Playwright's does. A scroll step brings an element into view, or wheels to its end the box the wheel scrolls there: the target's nearest scrolling ancestor (the target included), else the page, which loads what an infinite list loads there. Replay in preview on its card plays the steps in the open tab.

DesignScreenshot captures screens and variants for the designer, at each checked width or the widths it names, in any declared state, as JPEG images sized for the chat's model, as many as the model keeps from one result. Each capture waits for fonts, images and animations to finish and for the page to hold still, and says so when it never does (an endless animation, a carousel). The look is pinned to light with motion allowed, whatever your app's or your system's theme, unless the designer asks for dark, reduced motion, forced colors, contrast or reduced transparency. `fullPage` captures down the page in up to four frames, `selector` captures one element, and `steps` open a menu or dialog first, which stays open in the capture. An older Damocles app that shows the chat gives the plain top frame as PNG and the designer is told; options it lacks need the app updated.

## Reference images

An image you attach in a design chat becomes a reference, `references/R<n>`, at most 4 per message and 4 MiB each (PNG, JPEG, GIF or WebP). MapReference maps each element of a reference onto an inventory component, a token or a type field, or marks it as needing a decision or out of scope. The designer asks you about each element that needs a decision, one question per element, and your answer records its decision. A decision you make about an element in the chat instead is recorded with the element's row as its source.

## Open in browser

Open in browser serves a screen from a loopback server on this computer, at `http://127.0.0.1:<port>/d/<token>/<path>`, for as long as a chat of that design is open. In the desktop app it is the preview's Browser button and tab menu, and it serves SSH, WSL and container chats with no listener on the host. In VS Code it is on the chat's cards, and works in remote windows too.

## VS Code

The extension has design mode with the static checks only: no preview tab, Screenshot, markup, tweaks, journeys, width checks or DesignParity.

## Comparing your app with a design

DesignParity, in the main chat of the desktop app, opens your running app at an http or https address and compares it with a screen of the version the chat received, at the checked widths or up to 16 you name. For each width the Background model answers 12 fixed checks of layout, color, typography, content and components, and code computes the score and its status: verified at 12 of 12, needs review from 0.85, needs iteration from 0.6, else failed. It needs `damocles.browser.enabled`, a Background model that reads images (`damocles.background.model`), and no change to the screen since that version. It uses two images per width, so a model that keeps 12 images from one result compares at most 6 widths.

A subagent or team member of that chat can run DesignParity too, for example to verify an implementation it built. It compares against the design linked to the chat that started it, and refuses when that chat has no finished design. Its image limit is the agent's own model's, and the judge's cost is recorded under the chat that started it and counts toward that chat's budget. Agents of a design chat do not get DesignParity. A subagent that inherits the chat's prompt gets the design folders and how to read a finished design in words of its own, without the chat's steps of planning in plan mode or reopening the design with StartDesign, which no nested agent holds.

## Moving designs to the per-chat layout

Builds before the per-chat layout kept each design in `~/.damocles/designs/<design>/`, with its state in `designs/.state/<design>/`. The app reads only `designs/<chat id>/design/` and `designs/<chat id>/.state/design/`. `scripts/migrate-design-folders.mjs` moves existing designs once on each machine, and the release that changes the layout publishes it as a release asset. A design chat opened before its machine is migrated refuses messages and loses nothing; the script then migrates it.

### Order for each user

1. Install the release that changes the layout, and keep design chats closed. Until the machine is migrated, StartDesign in a chat that had a design refuses and names this migration, since a new design would take the folder the old one is moving to. An older app must never meet the new layout.
2. Migrate every SSH host, WSL distro and container where design chats ran, ending its server first, so its next connection starts the new server on migrated data.
3. Quit the app, and every VS Code window with Damocles, and migrate every computer with the desktop app. This also deletes that computer's stale mirror copies of remote chats.

A VS Code window with no chat open holds no lock the script sees, yet it keeps the session list cache open, so quit VS Code on every machine you migrate. If the cache is held anyway, the script stops at its deletion and says so; run `--apply` again after quitting.

### Running it

It needs Node 18 or later and no packages: `node migrate-design-folders.mjs`. Download `migrate-design-folders.mjs` and `SHA256SUMS` from the release's assets and check the script before you run it: `sha256sum -c SHA256SUMS --ignore-missing` in the download folder.

- With no flag it is a dry run: it changes nothing and lists every action, one line each (`design`, `skip`, `rewrite`, `write`, `mkdir`, `move`, `delete`), then a `summary` line.
- `--apply` migrates. It prints `backup <folder>` before it changes anything, and a second `--apply` prints `nothing to do`. If a run stops part way (a crash, a file held open), run `--apply` again: it finishes the same run from its journal. A file it still has to rewrite or delete that changed in the meantime, for example because the app ran, is copied to the backup's `rebacked/` folder, reported with a `backup again` line, and rewritten or deleted as it is now. A folder it still has to move whose target now exists stops the run: move that target out of the way, then run `--apply` again, or undo the run with `--restore`.
- `--restore <folder>` undoes a run exactly, from the folder `--apply` printed, also one that stopped part way; a file the run backed up again returns to the bytes it had then. It refuses, changing nothing, when a file the run touched changed since, or when something was added to a folder the run made.
- `--home <path>` names the user home that holds `.damocles`, and `--user-data <path>` the app's data folder. `--home` needs `--user-data` too. The default data folder is the desktop app's, as Electron places it: `%APPDATA%\damocles` on Windows (`~\AppData\Roaming\damocles` when `APPDATA` is unset), `$XDG_CONFIG_HOME/damocles` (an absolute `XDG_CONFIG_HOME` only, as the XDG spec reads it; else `~/.config/damocles`) on Linux, and `~/Library/Application Support/damocles` on macOS. The run prints the folder it uses after its mode. A development build uses `damocles-dev`, and an app started with `--user-data-dir` uses that folder; pass either with `--user-data`.

Exit codes: 0 done, 1 failed (stderr names why), 2 a usage error, 3 Damocles runs, 4 done, but a design was skipped or the scan after `--apply` printed a `left` line.

`--apply` and `--restore` refuse, printing a `refuse:` line for each reason, while any of these holds, checked at the start and again before each phase:

- a session lease in `~/.damocles/locks/sessions/` was touched in the last 20 seconds (VS Code or the desktop app has a chat loaded);
- the desktop app runs: on Linux and macOS its `SingletonLock` names a live process; on Windows its `lockfile` cannot be opened for writing (Chromium shares it for reading only, so a read-only open does not tell). Any other error on that file refuses too, since it cannot be judged;
- a server's `~/.damocles/server/run-*/daemon.lock.owner` names a live process on this machine. While its lock is fresh, the line prints the command that ends it, `kill <pid>`, or `taskkill /F /PID <pid>` on Windows, where a server has no window and `taskkill` without `/F` cannot end it. With a stale lock the process may be another program that reuses the number: check it before ending it, or delete the owner file. Ending the server is safe for terminals: they run in their own terminal host, which the next server adopts;
- a design state folder's lock or a moved checkpoint repo's lock is fresh.

### What it changes

- **Owners.** Each old design goes to the chat that owns it: the chat whose session id hashes to the id's last 8 hex digits and holds its own link to it (a fork: its role entry), else `link.json`'s main chat, else its design chat. A design with no owner, two designs with one owner, or a design whose target folder already exists is reported with `skip` and left where it is, in the old layout, for you to move by hand; the script never guesses.
- **Moves.** `designs/<old>` to `designs/<owner>/design`, `.state/<old>` to `<owner>/.state/design`, and the design folder's checkpoint repo to the id of its new path, whose `folder.json` then names the new folder. A move refuses when its target exists or the project relocation journal names the design folder.
- **Rewrites.** In session files, `link.json`, the version, brief and check records, `manifest.json` and `panels.json` (never another file of the design folder, such as a screen, a journey file or an imported file, which the design's content hash covers; the scan reports an old path in one): every old design id held as a `designId`, every old checkpoint repo id held as a `folderId`, every old folder or state path anywhere in a string (either separator, any case on Windows; only a whole path, followed by a separator, a quote, a space or the end, so a tool result such as "Successfully wrote 120 bytes to <path>" follows the move while a bare id in chat prose stays), and each plan approval's design version recorded as `{ "designId": "<old id>", "version": <version> }`, which becomes `{ "<chat id>.design": <version> }`. A plan approval's `null` design version stays, since the app reads it as no version. A line that does not parse stays byte for byte, and each file keeps its modified time, so the chat list keeps its order. A file that cannot be rewritten without changing other bytes (one that is not valid UTF-8, or a line needing a change that is not in the form `JSON.stringify` writes) stays as it is, and each design it names is reported with `skip <id>: <file> cannot be rewritten (<why>)` and left in the old layout; the rest migrate.
- **Deletes.** The session list cache, `~/.damocles/cache/session-meta/index.s*.db*`, when a session file changed, and each mirrored session file under `<user data>/remote/<host>/mirror/` that names an old design. The next connection copies a deleted mirror file in full.
- **Backup.** `~/.damocles/backups/migrate-design-folders-<time>/` (its folders owner-only on Linux and macOS) holds `backup.json` (every step, with each file's sha256 before and after), the phase journal `journal.jsonl`, copies of `designs/`, each changed session file, each moved checkpoint repo, `panels.json` and each deleted file, and in `rebacked/` each file a resumed run backed up again.
- **Scan.** After `--apply` it searches `~/.damocles` (the backups, git objects, each checkpoint repo's git index, chat worktrees, server packages, the voice runtime, browser profiles and MCP packages aside) and `panels.json` for old ids. A `left <file>: <id>` line names a place the app reads as an id: a name below `designs/` or the checkpoint repos, a checkpoint repo's `folder.json`, `panels.json`, or a design's JSON file (one that does not parse included) or a session entry with a string that is a whole old id or starts with an old path; it makes the exit code 4. A `mention <file>: <id>` line names any other hit, such as an id in chat prose, in `design.md`, in a brief's text naming its plan file, or a plan file named like its design; it is for review and changes nothing.

### Each machine

- **Windows.** Quit the app and VS Code. A rename that antivirus holds retries 5 times with backoff on `EPERM` and `EBUSY`, then stops naming the path; run `--apply` again once it is free.
- **WSL, Ubuntu and Debian.** Run it inside each distro, on that distro's home. `sudo apt-get install nodejs` gives Node 18 on Ubuntu 24.04 and Debian 12.
- **SSH hosts, WSL distros and containers that run a Damocles server.**
  1. Quit the app on every device that uses the host.
  2. End the host's server with the command the script prints.
  3. Copy the script over and run it with Node 18 or later, or with the server package's own Node: `~/.damocles/server/<version>-<target>/node/node` (`node\node.exe` on Windows hosts).
  4. Reconnect, which starts the server again.
- **No Node at all.** The desktop app runs scripts as Node: `ELECTRON_RUN_AS_NODE=1 /opt/Damocles/damocles migrate-design-folders.mjs` on Linux.

After both users confirm every machine ran it, a later change deletes the script.

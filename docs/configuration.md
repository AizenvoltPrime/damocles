# Configuration

This page lists the `damocles.*` settings and the UI languages.

Most `damocles.*` settings apply to the whole window; the ones a chat reads for itself can also be set per folder, as described in [Per-panel workspace folders](usage.md#per-panel-workspace-folders). Permission rules live in settings files described in [Permissions](permissions.md), hooks in `hooks.json` files described in [Hooks](hooks.md), and MCP servers in the files described in [MCP servers](mcp.md).

## Settings

The model settings of the team roles, Explore, Background work and the Memory judge show as text boxes in VS Code's Settings editor, since they take models you add as well as the catalog's. Each description links to its picker in Damocles' settings (**Damocles: Open Settings**), and settings.json suggests the catalog values.

| Setting | Description | Default |
| --- | --- | --- |
| `damocles.permissionMode` | How to handle tool permissions (`default`, `acceptEdits`, `plan`) | `default` |
| `damocles.dangerouslySkipPermissions` | Open new chat panels with YOLO mode (skip all permission prompts) enabled by default; each panel can still toggle it off | `false` |
| `damocles.ideContext.enabled` | Attach the active editor's opened file / selection as context; when off, new panels start with the IDE context chip disabled | `true` |
| `damocles.thinkingDisabled` | Workspace default for the thinking-disabled toggle (per-panel override in Settings › This chat); ignored on models that always think or use effort alone (OpenAI models, Fable 5.2, Opus 5.5, Sonnet 5.5, Step 5 Preview, MiniMax M4, MiniMax M3.1 Flash, Grok 4.7, K3, Kimi for Coding, Muse Spark 1.3, Muse Wonder 1.0, Muse Ember 1.1, and every GitHub Copilot model except Haiku 5.5), where Settings shows the switch disabled | `false` |
| `damocles.effortByModel` | Workspace default reasoning effort per model (for example `{"claude-opus-5-5": "max", "claude-sonnet-5-5": "high"}`); per-(panel, model) overrides in Settings › This chat; a model with no entry uses its catalog default where it has one (High on Opus 5.5 and Sonnet 5.5) | `{}` |
| `damocles.maxIndexedFiles` | Maximum files to index for @ mention autocomplete | `5000` |
| `damocles.checkpoints.retentionDays` | Delete a conversation's file checkpoint (undo/rewind) history after this many days of inactivity to reclaim disk; repos are always compacted regardless. `0` keeps history forever. User settings only | `30` |
| `damocles.checkpoints.maxFileSizeMB` | Leave files larger than this out of checkpoints (1-2048); the rewind view lists them and a rewind leaves them as they are | `25` |
| `damocles.checkpoints.baselineWaitSeconds` | How long a file-changing tool waits for the turn's first checkpoint (5-600); past it the tool runs and the turn is marked not rewindable | `30` |
| `damocles.subagents.maxConcurrent` | Maximum subagents a chat runs at once, foreground and background together (1-16); further spawns wait until one finishes. Team members are not counted | `4` |
| `damocles.browser.uploadFolderMaxEntries` | The most entries (files, folders and links) a `BrowserUpload` of one folder copies (1-100000). User settings only | `10000` |
| `damocles.browser.uploadFolderMaxSize` | The most a `BrowserUpload` of one folder copies, in MiB (1-10240). User settings only | `500` |
| `damocles.mcp.enabled` | Enable MCP servers from all eight sources (`.damocles/mcp.local.json`, `.mcp.json`, `~/.damocles/mcp.json`, Claude Code's local scope, `.pi/mcp.json`, `~/.pi/agent/mcp.json`, Claude Code / Desktop, `~/.codex/config.toml`); disable to hide all MCP tools without editing config | `true` |
| `damocles.mcp.toolExposure` | Per-tool MCP state, `{ "<server>": { "<tool>": "off" \| "deferred" \| "direct" } }`, set from the MCP panel; local over project over user, project and local only in a trusted folder | `{}` |
| `damocles.mcp.resourceExposure` | Per-server MCP resources state, `{ "<server>": "off" \| "deferred" \| "direct" }`, set from the MCP panel's Resources row; with no entry, Off for `exposeResources: false` or `exposure: "hidden"`, Always loaded for `exposure: "direct"`, otherwise On; local over project over user, project and local only in a trusted folder | `{}` |
| `damocles.pi.webSearch.enabled` | Enable native key-free web tools (WebSearch, WebFetch, CodeSearch, FeedRead, YouTubeTranscript); toggling takes effect next turn, no install or reload | `true` |
| `damocles.team.enabled` | Enable the collaborative multi-agent team system | `true` |
| `damocles.team.leadModel` / `damocles.team.implementorModel` / `damocles.team.reviewerModel` | Model for each team role: a catalog model id, or `<provider>/<model>` for a model added in Damocles ([Your own models](custom-models.md)); empty uses the active panel model | `""` |
| `damocles.team.leadEffort` / `damocles.team.implementorEffort` / `damocles.team.reviewerEffort` | Reasoning effort for each team role; empty or a level the model does not support uses the model default | `""` |
| `damocles.assetSourcePrecedence` | Breaks a tie between `.claude` and `.codex` when a skill, slash command or MCP server with the same name exists in both (`claude`, `codex`). `.damocles` always outranks both and is not affected by this setting. Applies to every project, open chats included. User settings only | `claude` |
| `damocles.modelPicker.providers` | Which providers the chat's model picker lists, `{ "<provider>": true \| false }`, set by **Show in model picker** in Settings › Models & accounts. A provider left unset is listed while it has a credential, and the chat's current model always is. User settings only | `{}` |
| `damocles.explore.model` | Model for the `Explore` subagent. `""` is Default, the small model of the chat's provider (Haiku 5.5, GPT-6 Luna, a key provider's own small model, or GitHub Copilot's Haiku 5.5 for a Copilot chat) at medium effort, or the chat's own model at the chat's effort when that small model is signed out, outside your plan or outside pi's `enabledModels`; otherwise a catalog model id, or `<provider>/<model>` for a model added in Damocles. A picked model whose provider is signed out, that is outside your plan, or that is outside pi's `enabledModels`, fails the spawn naming this setting and never falls back. User settings only | `""` |
| `damocles.explore.effort` | Reasoning effort for a picked Explore model; `""` runs at medium, which pi raises to the next level the model supports, else lowers to its highest. Ignored on Default. User settings only | `""` |
| `damocles.background.model` / `damocles.background.effort` | Model for background work: chat titles, memory extraction, profiles, query expansion, the quality audit and the desktop app's commit messages. `""` is Automatic, the first signed-in of Haiku 5.5, GPT-6 Luna, Step 5 Preview, DeepSeek V4.1 Flash, MiniMax M3.1 Flash, Grok 4.7, Kimi for Coding and Muse Ember 1.1, never a GitHub Copilot model; otherwise a catalog model id, or `<provider>/<model>` for a model added in Damocles. A picked model whose provider is signed out, or that is outside your plan, pauses that work and never falls back. The effort applies only to a picked model; `""` (Per job) runs each job at its own level. User settings only | `""` |
| `damocles.memory.judge` / `damocles.memory.judgeEffort` | What runs the memory merge and rerank judges. `""` is Automatic: the first available classifier of Jev on TypeSafe (`classifier:typesafe/jev-latest`), Jev on OpenRouter (`classifier:openrouter/~typesafe/jev-latest`) and GPT-6 Luna on the Decisions API (`classifier:openai/gpt-6-luna`, API key only), skipping one whose key was refused, then the first signed-in of Haiku 5.5, GPT-6 Luna, Step 5 Preview, DeepSeek V4.1 Flash, MiniMax M3.1 Flash, Grok 4.7, Kimi for Coding and Muse Ember 1.1. Any other classifier pi's catalog lists for TypeSafe, OpenRouter, OpenAI, GitHub Copilot, OpenCode Zen, OpenCode Go, Baseten or Radius can be chosen as `classifier:<provider>/<model>` (such as `classifier:opencode/jev-1.14`) but Automatic never picks it; the contradiction thresholds were calibrated on Jev and apply unchanged to it. A choice whose model the catalog no longer lists cannot run. The values before this release (`jev-typesafe`, `jev-openrouter`, `gpt-6-luna-classifier`, `decision-1-copilot`) are migrated once at startup. Otherwise a catalog model id, or `<provider>/<model>` for a model added in Damocles. A chosen classifier or model that cannot run leaves merges and reranks waiting and never falls back. The effort applies only to a chosen model; `""` (Per job) runs the judges as low as the model allows. User settings only | `""` |
| `damocles.voice.mode` | Voice input mode (`off`, `push-to-talk`, `wake-word`) | `off` |
| `damocles.voice.provider` | Push-to-talk speech-to-text provider (`openai-whisper`, `deepgram`, `google-cloud-stt`) | `openai-whisper` |
| `damocles.voice.language` | Language code for voice transcription (for example `en`, `el`, `de`) | `en` |
| `damocles.voice.wakeWord` | Jarvis: wake phrase of 1 to 4 English words of letters only; underscores read as spaces (machine-scope) | `hey jarvis` |
| `damocles.voice.wakeWordSensitivity` | Jarvis: detection threshold (0.1-0.95). Lower = more sensitive | `0.5` |
| `damocles.voice.tts.enabled` | Jarvis: speak the assistant's reply aloud (adds about 1.5 GB GPU) | `false` |
| `damocles.voice.tts.voice` | Jarvis: VibeVoice voice prefill | `en-Carter_man` |
| `damocles.voice.localGpu` | Jarvis: compute device (`auto`, `cuda`, `cpu`) | `auto` |
| `damocles.voice.endOfTurnSilenceMs` | Jarvis: silence (ms) that ends an utterance and triggers transcription | `800` |
| `damocles.voice.maxUtteranceMs` | Jarvis: hard cap (ms) on a single utterance | `30000` |
| `damocles.voice.autoSubmit` | Jarvis: auto-send the message when the local transcript finalizes | `true` |
| `damocles.voice.diagnostics` | Jarvis: verbose sidecar logs in the "Damocles Voice" output channel (no transcript content) | `false` |
| `damocles.voice.runtimePath` | Jarvis: Python of an existing venv holding the pinned voice stack, used instead of the bundled runtime; Windows x64, Linux x64 and macOS arm64 only (machine-scope) | `""` |
| `damocles.autoCompact.enabled` | Enable automatic context compaction (opt-in; applies to all providers including GPT) | `false` |
| `damocles.autoCompact.triggerPercent` | Compact once context usage crosses this % of the window (50-95) | `80` |
| `damocles.autoCompact.modelOverrides` | Per-model auto-compact budgets keyed by the model picker's value, for example `{"claude-opus-5-5": {"triggerPercent": 90, "keepRecentPercent": 20}}`. `triggerPercent` is 50-95, `keepRecentPercent` is 1-50 | `{}` |
| `damocles.cacheWarming` | Prompt cache warming: `off`, `streaming` (during a run), `idle` (also up to 30 minutes after). User settings only | `idle` |
| `damocles.notices.cacheMisses` | A transcript notice when a prompt-cache miss bills cached tokens again, with its cost. Per chat folder | `false` |
| `damocles.notices.cacheWarming` | A transcript notice, "Cache warmed", with what each cache-warming request cost; back-to-back warms share one notice. Per chat folder | `false` |
| `damocles.notices.compactionCosts` | The tokens and cost the summarizing call billed, on the compaction boundary card. Per chat folder | `false` |
| `damocles.notices.reasoningDrops` | A transcript notice when Anthropic or OpenAI drops earlier reasoning from a request, with the reasons. Per chat folder | `true` |
| `damocles.memory.enabled` | Enable persistent memory system | `true` |
| `damocles.memory.pinnedTokenBudget` | Token budget for pinned memories | `500` |
| `damocles.memory.injection.fullEntryLimit` | Max newly relevant memories shown in full per prompt | `4` |
| `damocles.memory.injection.compactEntryLimit` | Max further relevant memories shown as one-line summaries per prompt | `8` |
| `damocles.memory.catalogTokenBudget` | Token budget per prompt for the memories that pass the relevance gate | `2000` |
| `damocles.memory.autoExtract.enabled` | Auto-extract durable memories from conversations during consolidation | `true` |
| `damocles.memory.autoExtract.idleSeconds` | Seconds of inactivity before an idle consolidation pass runs | `180` |
| `damocles.memory.rerank.enabled` | Rerank `search_memories` BM25 candidates with the Memory judge. User settings only | `true` |
| `damocles.memory.rerank.candidatePool` | BM25 candidates to over-fetch before reranking | `30` |
| `damocles.memory.rerank.injectMode` | Injection ranking: `off` (lexical only) or `blocking` (rerank the gated memories, 4 s cap). User settings only; set by Settings › Tools & integrations › Rank memories with the judge | `off` |
| `damocles.imageGeneration.enabled` | Offer the `GenerateImage` tool, which spends on the OpenRouter or Radius key or sign-in of the chosen model's provider. User settings only | `false` |
| `damocles.imageGeneration.model` | Image model for `GenerateImage` as `<provider>/<id>` (`openrouter` or `radius`), picked in Settings. A bare OpenRouter id becomes `openrouter/<id>` at startup, one way: an older version reads the new value as an unknown model | `""` |
| `damocles.memory.profile.enabled` | Maintain and inject an auto-generated user profile; when off, neither consolidation nor the quality audit makes a profile model call | `true` |
| `damocles.memory.profile.tokenBudget` | Max tokens of profile injected, once per context | `600` |
| `damocles.memory.dedup.threshold` | Similarity above which a new memory is merged as a near-duplicate at consolidation | `0.8` |
| `damocles.pinnedHeaderHidden` | Hide the pinned user-message sticky header; a floating chip restores it (global scope, persists across workspaces) | `false` |

### Search settings each host reads

The chat's @ file list, and in the desktop app Quick Open and Search, list a project with these search switches, which each host reads from its own settings and nowhere else (the @ list reads the follow switch only in a trusted project):

| Switch | VS Code extension | Desktop app | Default |
| --- | --- | --- | --- |
| Use `.gitignore`, `.ignore` and `.rgignore` files | `search.useIgnoreFiles` | `damocles.desktop.search.useIgnoreFiles` | `true` |
| Use your global gitignore file | `search.useGlobalIgnoreFiles` | `damocles.desktop.search.useGlobalIgnoreFiles` | `true` |
| Use ignore files in the folders above the project | `search.useParentIgnoreFiles` | `damocles.desktop.search.useParentIgnoreFiles` | `true` |
| Follow symbolic links and junctions | `search.followSymlinks` | `damocles.desktop.search.followSymlinks` | `true` |

The extension reads VS Code's own settings, as VS Code's search does. The desktop app reads its `damocles.desktop.search.*` keys, shown under Settings › Files and search › Search. A `search.useIgnoreFiles`, `search.useGlobalIgnoreFiles` or `search.useParentIgnoreFiles` in the desktop user settings file moves to its `damocles.desktop.search.` key at the app's next start, unless that key is already set, and is then removed; such a key in a project's settings file does nothing. On desktop, Quick Open and Search follow links only while `damocles.desktop.search.followSymlinks` is on, and the @ list on either host only while the follow switch is on and the project is trusted; none of them follows a link onto a network share or WSL path on Windows, and the agent's Grep and Glob never follow links.

Settings mentioned elsewhere in these docs that this table does not list include `damocles.compass.enabled`, `damocles.browser.enabled`, `damocles.browser.devToolsPort`, `damocles.design.enabled`, `damocles.tools.disabled`, `damocles.mcp.disabledServers`, `damocles.mcp.disabledProjectServers`, `damocles.openai.preferApiKey`, `damocles.<provider>.preferApiKey`, `damocles.maxBudgetUsd` and the desktop app's `damocles.desktop.*` settings; each is described on the page that mentions it.

The desktop app's themes add two user-only settings: `damocles.desktop.themes.dark` and `damocles.desktop.themes.light`, the theme whose dark or light look shows (`damocles`, the built-in theme, when unset; `damocles-system`, System colors, which follows this computer's colors; or a theme id under `~/.damocles/themes/themes/`). Settings › Appearance and Reset Theme to Default write them, and a new install's first launch sets both to `damocles-system`; a missing or broken theme shows the Damocles look. See docs/themes.md.

`damocles.desktop.themes.agentTools` (user-only, default on) gives a main chat the agent's theme tools, on this computer and in a chat on a remote host whose turn came from this computer, and `damocles.desktop.themes.applyMode` (user-only, `preview` by default, or `onTheFly`) decides how their changes reach the window: a card to answer first, or at once with a 15 second Keep or Revert banner. The tools never change either setting. See docs/tools.md.

`damocles.desktop.themes.showWallpapers` (default on) shows the shown look's wallpapers; Toggle Wallpapers (Ctrl+Alt+Shift+W, Cmd+Alt+Shift+W on macOS) writes it, and the agent's ThemeSet may turn it off, never on. `damocles.desktop.themes.wallpaperContrast` (user-only, `raiseDim` by default, or `warn`; no off) decides how text stays readable over a wallpaper: dimmed until plain text (the text and muted colors, and the status strip's label and cost colors) reads at 4.5:1, or a warning in the theme editor. See docs/themes.md "Wallpapers". `damocles.desktop.themes.characterMotion` (user-only, `always` by default, `hover` or `active`) decides when a theme's project characters move: always, only under the pointer, or only the selected project's; reduce motion and a Windows contrast theme hold them still. See docs/themes.md "Characters".

`damocles.desktop.themes.store` (user-only, default on) is Settings › Appearance › Community store: Browse lists the community theme store's signed list from GitHub, and while a store theme is installed the list is also checked beside the app's own update check. Off, Damocles makes no store request at all; a theme from a file or a link still installs. See docs/themes.md "When Damocles fetches the list".

`damocles.desktop.artifacts.enabled` (user-only, default on) is Settings › Tools & integrations › Artifacts and the Artifacts group of the Tools panel. On, a desktop chat, local or on a remote host, may write artifact pages under `~/.damocles/artifacts` on its machine, which open in tabs beside it, and its prompt lists them. Off: the artifact tabs close, the prompt loses both artifacts sections, and no write tool may write under `~/.damocles/artifacts`. The VS Code extension has no artifacts and no such setting. See docs/artifacts.md.

`damocles.desktop.textSize` (user-only, 11 to 20, default 13) is the desktop app's text size in pixels, from Settings › Appearance › Text size. Every renderer's rem scale follows it, so spacing and layout grow with the text. No theme sets it: a theme changes fonts, line spacing, corners, density and the chat column, never the size of text.

## Localization

The UI is in English and Greek.

| Language | Code |
| -------- | ---- |
| English  | `en` |
| Greek    | `el` |

The extension automatically uses VS Code's display language until you pick one in Settings › Application › Language, which applies at once. To change VS Code's display language, use the **Configure Display Language** command (`Ctrl+Shift+P` → "Configure Display Language").

The desktop app follows the operating system's language unless `damocles.desktop.language` (the same Settings row) names one, which applies after Restart now and covers the menus and Chromium's own text.

## Requirements

System requirements are listed in the README under [Requirements](../README.md#requirements).

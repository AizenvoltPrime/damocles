import { join } from 'node:path';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from '../../__mocks__/source-tree';
import { SCM_CALL_LOCALIZED_TEXT, WORKTREE_CALL_LOCALIZED_TEXT } from '../../desktop/core-protocol/call-results';
import { SCM_CALLS, WORKTREE_CALLS } from '../../desktop/core-protocol/scm-calls';
import { WEBVIEW_LOCALIZED_TEXT } from '../../shared/localized-paths';

/**
 * Core never renders user-facing text (docs/invariants.md "Engine and message contract", "Localized text"): what a view or a
 * host shows reaches it as `LocalizedText`, which each renders in its own language. This guard reads the types, not the
 * code: a field named for user text in a webview message, in a request or event core sends main, in core's answer to a
 * request of main's, or in a mirror core publishes fails when typed `string`, unless ALLOWED names it as data that is no
 * one's to translate. It cannot see a `LocalizedText` built from a string core rendered. It also holds the tables of where
 * that text sits, by which each receiver parses it before rendering (localized-paths.ts), to the types.
 */

const USER_TEXT_FIELDS = new Set(['message', 'error', 'detail', 'title', 'label', 'description', 'reason', 'text', 'note']);

const CONTRACTS = [
  { file: 'src/shared/types/messages.ts', type: 'ExtensionToWebviewMessage' },
  { file: 'src/desktop/core-protocol/messages.ts', type: 'CoreRequests', params: true },
  { file: 'src/desktop/core-protocol/messages.ts', type: 'MainRequests', results: true },
  { file: 'src/desktop/core-protocol/messages.ts', type: 'CoreEvents' },
  { file: 'src/desktop/core-protocol/messages.ts', type: 'CoreMirrorTopics' },
] as const;

// The results main parses with SCM_CALL_LOCALIZED_TEXT and WORKTREE_CALL_LOCALIZED_TEXT, by each method's return type.
const CALL_RESULTS = [
  { file: 'src/core/scm/scm-service.ts', type: 'ScmService', methods: SCM_CALLS, table: SCM_CALL_LOCALIZED_TEXT },
  { file: 'src/desktop/core-protocol/scm-calls.ts', type: 'WorktreeCalls', methods: WORKTREE_CALLS, table: WORKTREE_CALL_LOCALIZED_TEXT },
] as const;

// Nested types are walked this deep (the deepest path of a contract ends at 13); a path cut off here fails the guard.
const MAX_DEPTH = 16;

// Why a field stays `string`: its words are no one's to translate, so every language shows them as written.
const MODEL = "the model's, a subagent's or a tool's own words, which the model reads in English";
const USER = "the user's own text, given back as written";
const THIRD_PARTY = 'text another program wrote: an MCP server, a pi extension, a provider, a model catalog, a web page, a GitHub or GitLab server, git or the file system';
const NAME = 'a name or title of a file, folder, model, session or memory, or a description the user wrote for an agent, command or skill';
const COMPASS = "Compass's index data, which its tools give the model in English too";
const CODE = 'a code or raw error text the view words itself or shows beside its own words';

const ALLOWED: Readonly<Record<string, string>> = {
  // git prints it on stderr, in a terminal and to the agent whose shell ran git, which reads it in English
  'MainRequests.forge.gitCredential.result.answer[kind="refused"].message': MODEL,
  // a GitHub or GitLab tool's result and its write's card for a remote chat: the model's text and the server's, which the
  // remote chat's card shows as data
  'MainRequests.user.forge.tool.result.text': MODEL,
  'MainRequests.user.forge.describe.result.answer.text': MODEL,
  'MainRequests.user.forge.describe.result.detail.content.text': MODEL,
  'MainRequests.user.forge.describe.result.detail.facts[].detail': THIRD_PARTY,
  // a GitHub or GitLab tool result's card for a remote chat: a merge request's or issue's title and a job log's rows as the
  // server serves them, which ForgeToolCard shows as data beside its own words
  'MainRequests.user.forge.describe.result.answer.details.change.title': THIRD_PARTY,
  'MainRequests.user.forge.describe.result.answer.details.changes[].title': THIRD_PARTY,
  'MainRequests.user.forge.describe.result.answer.details.issue.title': THIRD_PARTY,
  'MainRequests.user.forge.describe.result.answer.details.issues[].title': THIRD_PARTY,
  'MainRequests.user.forge.describe.result.answer.details.rows[].spans[].text': THIRD_PARTY,
  'MainRequests.user.forge.tool.result.details.change.title': THIRD_PARTY,
  'MainRequests.user.forge.tool.result.details.changes[].title': THIRD_PARTY,
  'MainRequests.user.forge.tool.result.details.issue.title': THIRD_PARTY,
  'MainRequests.user.forge.tool.result.details.issues[].title': THIRD_PARTY,
  'MainRequests.user.forge.tool.result.details.rows[].spans[].text': THIRD_PARTY,
  // a page's tool call's result: the GitHub or GitLab tool's text or the MCP server's, which the page gets as data
  'MainRequests.artifacts.toolCall.result.text': THIRD_PARTY,
  // a CI job's log as the server serves it, which the job log tab shows as written
  'MainRequests.forge.ci.jobLog.result[status="ready"].text': THIRD_PARTY,
  // a repository's description as its server lists it
  'MainRequests.forge.clone.search.result.rows[].description': THIRD_PARTY,
  'CoreEvents.forge.ci.changed.log[status="ready"].text': THIRD_PARTY,
  // a theme file's own texts: its description as its author wrote it, a chat's title as an agent change's author, and the
  // license text a font file carries
  'ExtensionToWebviewMessage[type="requestThemeChange"].theme.description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeScreenshot"].draft.theme.description': THIRD_PARTY,
  'MainRequests.themes.history.result.entries[].actor[kind="agent"].title': NAME,
  'MainRequests.themes.importFont.result.asset.license.text': THIRD_PARTY,
  'MainRequests.themes.importImage.result.asset.license.text': THIRD_PARTY,
  'MainRequests.themes.importSprite.result.asset.license.text': THIRD_PARTY,
  // the parts of a theme's custom CSS the sanitizer dropped, as its author wrote them, which the card shows as code
  'ExtensionToWebviewMessage[type="requestThemeChange"].droppedCss[].text': THIRD_PARTY,
  // what a theme file to install holds, from outside this computer: its description, its CSS the sanitizer would drop, a bundled
  // font's own license text
  'ExtensionToWebviewMessage[type="requestThemeInstall"].preview.about.description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeInstall"].preview.css[].dropped[].text': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeInstall"].preview.fonts[].license.text': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeInstall"].preview.theme.description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="themeInstallUpdated"].preview.about.description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="themeInstallUpdated"].preview.css[].dropped[].text': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="themeInstallUpdated"].preview.fonts[].license.text': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="themeInstallUpdated"].preview.theme.description': THIRD_PARTY,
  'CoreEvents.themes.install.updated.preview.about.description': THIRD_PARTY,
  'CoreEvents.themes.install.updated.preview.css[].dropped[].text': THIRD_PARTY,
  'CoreEvents.themes.install.updated.preview.fonts[].license.text': THIRD_PARTY,
  'CoreEvents.themes.install.updated.preview.theme.description': THIRD_PARTY,
  'MainRequests.themes.install.prepare.result.preview.about.description': THIRD_PARTY,
  'MainRequests.themes.install.prepare.result.preview.css[].dropped[].text': THIRD_PARTY,
  'MainRequests.themes.install.prepare.result.preview.fonts[].license.text': THIRD_PARTY,
  'MainRequests.themes.install.prepare.result.preview.theme.description': THIRD_PARTY,
  'MainRequests.themes.install.commit.result.preview.about.description': THIRD_PARTY,
  'MainRequests.themes.install.commit.result.preview.css[].dropped[].text': THIRD_PARTY,
  'MainRequests.themes.install.commit.result.preview.fonts[].license.text': THIRD_PARTY,
  'MainRequests.themes.install.commit.result.preview.theme.description': THIRD_PARTY,
  // a community store entry's texts and a store install's, which the store's signed list or its theme file carries, and the
  // reason the list gave for removing an installed theme, which its origin keeps
  'MainRequests.themes.store.install.result.preview.about.description': THIRD_PARTY,
  'MainRequests.themes.store.install.result.preview.css[].dropped[].text': THIRD_PARTY,
  'MainRequests.themes.store.install.result.preview.fonts[].license.text': THIRD_PARTY,
  'MainRequests.themes.store.install.result.preview.theme.description': THIRD_PARTY,
  'MainRequests.themes.store.install.result.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.store.list.result.entries[].description': THIRD_PARTY,
  'CoreEvents.themes.store.updated.view.entries[].description': THIRD_PARTY,
  'CoreEvents.themes.install.updated.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.install.prepare.result.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.install.commit.result.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeChange"].theme.origin.removedFromStore.reason': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeScreenshot"].draft.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestThemeInstall"].preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="themeInstallUpdated"].preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="change"].card.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="change"].details.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="done"].details.theme.origin.removedFromStore.reason': THIRD_PARTY,
  // a remote chat's theme tools through the relay: the chat's title as the change's author, the tool result and card text the
  // model reads, and the theme's and its CSS's own texts
  'CoreRequests.user.theme.stage.params.chat.title': NAME,
  'MainRequests.themes.relay.commit.result.laterChange.actor[kind="agent"].title': NAME,
  'MainRequests.themes.relay.read.result.content[][type="text"].text': MODEL,
  'MainRequests.themes.relay.stage.result[kind="change"].card.droppedCss[].text': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="change"].card.theme.description': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="change"].details.droppedCss[].text': THIRD_PARTY,
  // the note the user typed with Change…, which goes back to the agent
  'MainRequests.themes.relay.stage.result[kind="change"].details.note': USER,
  'MainRequests.themes.relay.stage.result[kind="done"].details.note': USER,
  'MainRequests.themes.relay.stage.result[kind="change"].details.laterChange.actor[kind="agent"].title': NAME,
  'MainRequests.themes.relay.stage.result[kind="change"].details.theme.description': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="change"].summary.text': MODEL,
  'MainRequests.themes.relay.stage.result[kind="done"].content[][type="text"].text': MODEL,
  // an artifact's title in the chat's note of an access answer: the page's own <title>
  'ExtensionToWebviewMessage[type="artifactAccess"].note.title': NAME,
  // a remote chat's ThemeSet install through the relay: the chat's title as the install's author, and the same preview of the
  // theme file from outside this computer that a local install shows
  'CoreRequests.user.theme.installCommit.params.chat.title': NAME,
  'MainRequests.themes.relay.installPrepare.result.preview.about.description': THIRD_PARTY,
  'MainRequests.themes.relay.installPrepare.result.preview.css[].dropped[].text': THIRD_PARTY,
  'MainRequests.themes.relay.installPrepare.result.preview.fonts[].license.text': THIRD_PARTY,
  'MainRequests.themes.relay.installPrepare.result.preview.theme.description': THIRD_PARTY,
  'MainRequests.themes.relay.installPrepare.result.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.relay.installCommit.result.preview.about.description': THIRD_PARTY,
  'MainRequests.themes.relay.installCommit.result.preview.css[].dropped[].text': THIRD_PARTY,
  'MainRequests.themes.relay.installCommit.result.preview.fonts[].license.text': THIRD_PARTY,
  'MainRequests.themes.relay.installCommit.result.preview.theme.description': THIRD_PARTY,
  'MainRequests.themes.relay.installCommit.result.preview.theme.origin.removedFromStore.reason': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="done"].details.droppedCss[].text': THIRD_PARTY,
  'MainRequests.themes.relay.stage.result[kind="done"].details.laterChange.actor[kind="agent"].title': NAME,
  'MainRequests.themes.relay.stage.result[kind="done"].details.theme.description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="assistant"].data.message.content[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="assistantReplay"].contentBlocks[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="assistantReplay"].tools[].agentLaunch.description': MODEL,
  // an error message keeps its English block for the model beside `error`, which the view renders
  'ExtensionToWebviewMessage[type="assistantReplay"].tools[].agentMessages[].contentBlocks[][type="text"].text': MODEL,
  // the card is worded by its reason; this is the provider's own error
  'ExtensionToWebviewMessage[type="authFailure"].message': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="availableModels"].models[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="backgroundTaskStarted"].task.description': MODEL,
  'ExtensionToWebviewMessage[type="browserElementPicked"].element.consoleMessages[].text': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="btwComplete"].text': MODEL,
  'ExtensionToWebviewMessage[type="btwStreaming"].text': MODEL,
  'ExtensionToWebviewMessage[type="compassGraphData"].data.communities[].description': COMPASS,
  'ExtensionToWebviewMessage[type="compassStatusUpdate"].status.error': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="compassValidationResult"].data.issues[].description': COMPASS,
  'ExtensionToWebviewMessage[type="composerAppend"].text': USER,
  'ExtensionToWebviewMessage[type="consolidationProgress"].event.meta.reason': CODE,
  'ExtensionToWebviewMessage[type="consolidationResult"].result.failure.detail': CODE,
  'ExtensionToWebviewMessage[type="consolidationRunning"].runSoFar.failure.detail': CODE,
  'ExtensionToWebviewMessage[type="contextInjectionLoaded"].memoryData.added[].title': NAME,
  'ExtensionToWebviewMessage[type="contextInjectionLoaded"].memoryData.carried[].title': NAME,
  'ExtensionToWebviewMessage[type="contextInjectionLoaded"].memoryData.compass.text': MODEL,
  'ExtensionToWebviewMessage[type="contextInjectionLoaded"].memoryData.notices[].title': NAME,
  'ExtensionToWebviewMessage[type="contextInjectionLoaded"].memoryData.profile.text': MODEL,
  'ExtensionToWebviewMessage[type="customAgents"].agents[].description': NAME,
  'ExtensionToWebviewMessage[type="customSlashCommands"].commands[].description': NAME,
  'ExtensionToWebviewMessage[type="customSlashCommands"].commands[].withheld.detail': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="editorShowDiff"].modified.body[kind="unreadable"].error': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="editorShowDiff"].original.body[kind="unreadable"].error': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="extensionUiRequest"].items[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="extensionUiRequest"].items[].detail': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="extensionUiRequest"].items[].label': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="extensionUiRequest"].message': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="extensionUiRequest"].title': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="interruptRecovery"].contentBlocks[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="interruptRecovery"].parts[].content[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="mcpConfigUpdate"].servers[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpConfigUpdate"].servers[].editableConfig.description': USER,
  'ExtensionToWebviewMessage[type="mcpConfigUpdate"].servers[].tools[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResourceChildren"].children[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResourceChildren"].children[].title': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResourceTemplates"].templates[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResourceTemplates"].templates[].title': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResources"].resources[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpResources"].resources[].title': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpServerStatus"].servers[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="mcpServerStatus"].servers[].editableConfig.description': USER,
  'ExtensionToWebviewMessage[type="mcpServerStatus"].servers[].tools[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="memoriesUpdate"].memories[].title': NAME,
  'ExtensionToWebviewMessage[type="userMemoriesUpdate"].memories[].title': NAME,
  'ExtensionToWebviewMessage[type="userMemoryCreated"].memory.title': NAME,
  'ExtensionToWebviewMessage[type="userMemoryHistory"].entries[].title': NAME,
  'ExtensionToWebviewMessage[type="userRelatedMemories"].entries[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryAuditState"].state.proposals[].reason': MODEL,
  'ExtensionToWebviewMessage[type="memoryAuditState"].state.proposals[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryCreated"].memory.title': NAME,
  'ExtensionToWebviewMessage[type="memoryHistory"].entries[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryInjectionUpdate"].data.added[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryInjectionUpdate"].data.carried[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryInjectionUpdate"].data.compass.text': MODEL,
  'ExtensionToWebviewMessage[type="memoryInjectionUpdate"].data.notices[].title': NAME,
  'ExtensionToWebviewMessage[type="memoryInjectionUpdate"].data.profile.text': MODEL,
  'ExtensionToWebviewMessage[type="memoryUpdated"].memory.title': NAME,
  'ExtensionToWebviewMessage[type="messageQueued"].message.content[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="moreObservationsLoaded"].observations[].title': NAME,
  'ExtensionToWebviewMessage[type="partial"].data.content[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="prefillInput"].text': USER,
  // models.json as the raw editor opens it
  'ExtensionToWebviewMessage[type="userModelsText"].text': USER,
  'ExtensionToWebviewMessage[type="promptReturned"].content[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="promptReturned"].parts[].content[][type="text"].text': USER,
  // a forge write's comment or merge request text as the model wrote it and the server receives it
  'ExtensionToWebviewMessage[type="requestPermission"].content.text': MODEL,
  // a server's host, or a merge request, job or issue title the server holds
  'ExtensionToWebviewMessage[type="requestPermission"].facts[].detail': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="designBrief"].brief.text': MODEL,
  // DesignCheck's finding, written for the model like a linter's message; the view names the rule by its id beside it
  'ExtensionToWebviewMessage[type="designResult"].result.check.warnings[].message': CODE,
  'ExtensionToWebviewMessage[type="designResult"].result.decisions[].title': MODEL,
  'ExtensionToWebviewMessage[type="designResult"].result.changes[][kind="decisionAdded"].title': MODEL,
  'ExtensionToWebviewMessage[type="requestDesignVersionDecision"].changes[][kind="decisionAdded"].title': MODEL,
  'ExtensionToWebviewMessage[type="requestDesignApproval"].changes[][kind="decisionAdded"].title': MODEL,
  'ExtensionToWebviewMessage[type="requestDesignApproval"].decisions[].title': MODEL,
  'ExtensionToWebviewMessage[type="requestDesignApproval"].warnings[].message': CODE,
  // a markup pin's comment, which the user typed in the preview
  'ExtensionToWebviewMessage[type="userMessage"].designMarkup.markup.marks[][type="pin"].text': USER,
  'ExtensionToWebviewMessage[type="userReplay"].designMarkup.markup.marks[][type="pin"].text': USER,
  'ExtensionToWebviewMessage[type="queueBatchProcessed"].designMarkup.markup.marks[][type="pin"].text': USER,
  'ExtensionToWebviewMessage[type="designResult"].result.title': MODEL,
  'ExtensionToWebviewMessage[type="designState"].design.decisions[].title': MODEL,
  // the decision conflict check's own words, naming both values; the view words the flag around it
  'ExtensionToWebviewMessage[type="designState"].design.decisions[].conflicts[].reason': MODEL,
  'ExtensionToWebviewMessage[type="rewindHistory"].prompts[].designDecisionsAfter[].conflicts[].reason': MODEL,
  'ExtensionToWebviewMessage[type="designState"].design.title': MODEL,
  'ExtensionToWebviewMessage[type="designState"].link.title': MODEL,
  'ExtensionToWebviewMessage[type="rewindHistory"].prompts[].designDecisionsAfter[].title': MODEL,
  'ExtensionToWebviewMessage[type="requestPlanApproval"].designLink.title': MODEL,
  // The same DesignCheck findings the design result card shows, on the plan approval strip
  'ExtensionToWebviewMessage[type="requestPlanApproval"].designLink.warnings[].message': CODE,
  // one card per linked design, the same fields as designLink
  'ExtensionToWebviewMessage[type="requestPlanApproval"].designLinks[].title': MODEL,
  'ExtensionToWebviewMessage[type="requestPlanApproval"].designLinks[].warnings[].message': CODE,
  // an artifact's or a design's title: the page's own <title>, the design's or a bundle's
  'ExtensionToWebviewMessage[type="artifactCheck"].note.pages[].title': NAME,
  'ExtensionToWebviewMessage[type="artifactList"].list.rows[].title': NAME,
  'ExtensionToWebviewMessage[type="assistantReplay"].tools[].metadata.artifact.title': NAME,
  'ExtensionToWebviewMessage[type="teamAgentToolMetadata"].metadata.artifact.title': NAME,
  'ExtensionToWebviewMessage[type="terminalAttachmentsUpdate"].attachments[][kind="artifact"].title': NAME,
  'ExtensionToWebviewMessage[type="terminalAttachmentsUpdate"].refused[].attachment[kind="artifact"].title': NAME,
  'ExtensionToWebviewMessage[type="toolMetadata"].metadata.artifact.title': NAME,
  'ExtensionToWebviewMessage[type="userMessage"].terminalAttachments[][kind="artifact"].title': NAME,
  'ExtensionToWebviewMessage[type="userReplay"].terminalAttachments[][kind="artifact"].title': NAME,
  'MainRequests.artifacts.info.result.title': NAME,
  'MainRequests.artifacts.list.result.rows[].title': NAME,
  'MainRequests.bundles.importCommit.result.title': NAME,
  'MainRequests.bundles.importPrepare.result[kind="artifact"].title': NAME,
  'MainRequests.design.importCommit.result.title': NAME,
  'MainRequests.design.importPrepare.result[kind="design"].title': NAME,
  'MainRequests.design.versions.result.title': NAME,
  'ExtensionToWebviewMessage[type="queueBatchProcessed"].contentBlocks[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="relatedMemories"].entries[].title': NAME,
  'ExtensionToWebviewMessage[type="requestElicitation"].message': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="requestForm"].form.description': MODEL,
  'ExtensionToWebviewMessage[type="requestForm"].form.fields[].label': MODEL,
  'ExtensionToWebviewMessage[type="requestForm"].form.fields[].options[].label': MODEL,
  'ExtensionToWebviewMessage[type="requestForm"].form.title': MODEL,
  'ExtensionToWebviewMessage[type="requestQuestion"].questions[].options[].description': MODEL,
  'ExtensionToWebviewMessage[type="requestQuestion"].questions[].options[].label': MODEL,
  'ExtensionToWebviewMessage[type="rewindHistory"].prompts[].notRewindable.params.error': THIRD_PARTY,
  // the Memory panel words its verdict from rerankClassifierScore
  'ExtensionToWebviewMessage[type="searchResults"].results[].reason': MODEL,
  'ExtensionToWebviewMessage[type="searchResults"].results[].title': NAME,
  // a running hook's program or script file name, from the user's hooks.json
  'ExtensionToWebviewMessage[type="sessionStateChanged"].windDown.hooks[].label': NAME,
  'ExtensionToWebviewMessage[type="statusUpdate"].windDown.hooks[].label': NAME,
  'ExtensionToWebviewMessage[type="steerTargets"].agents[][kind="subagent"].description': MODEL,
  'ExtensionToWebviewMessage[type="storedSessions"].sessions[].workspaceFolder.label': NAME,
  'ExtensionToWebviewMessage[type="subagentMessagesUpdate"].messages[].contentBlocks[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="subagentStart"].description': MODEL,
  'ExtensionToWebviewMessage[type="subagentSteered"].description': MODEL,
  'ExtensionToWebviewMessage[type="subagentSteered"].message': USER,
  'ExtensionToWebviewMessage[type="supportedCommands"].commands[].description': NAME,
  'ExtensionToWebviewMessage[type="taskProgress"].description': MODEL,
  'ExtensionToWebviewMessage[type="taskStarted"].description': MODEL,
  'ExtensionToWebviewMessage[type="teamAgentAssistant"].content[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="teamAgentDataLoaded"].messages[].content[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="teamAgentDataLoaded"].streaming.text': MODEL,
  'ExtensionToWebviewMessage[type="teamAgentStatusUpdate"].description': MODEL,
  'ExtensionToWebviewMessage[type="teamAgentStreamDelta"].text': MODEL,
  'ExtensionToWebviewMessage[type="teamStarted"].team.agents[].description': MODEL,
  'ExtensionToWebviewMessage[type="teamStarted"].team.title': MODEL,
  // the tool result the model read
  'ExtensionToWebviewMessage[type="toolFailed"].error': MODEL,
  'ExtensionToWebviewMessage[type="toolStatus"].data.tools[].description': MODEL,
  'ExtensionToWebviewMessage[type="toolStatus"].data.tools[].label': NAME,
  'ExtensionToWebviewMessage[type="toolStreaming"].contentBlocks[][type="text"].text': MODEL,
  'ExtensionToWebviewMessage[type="transcriptionResult"].text': USER,
  'ExtensionToWebviewMessage[type="usageStats"].report.byModel[].label': NAME,
  'ExtensionToWebviewMessage[type="usageStats"].report.bySource[].detail': CODE,
  'ExtensionToWebviewMessage[type="usageStats"].report.filterOptions.models[].label': NAME,
  'ExtensionToWebviewMessage[type="usageStats"].report.topSessions[].title': NAME,
  'ExtensionToWebviewMessage[type="userMessage"].contentBlocks[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="userReplay"].contentBlocks[][type="text"].text': USER,
  'ExtensionToWebviewMessage[type="userReplay"].steerTarget.description': MODEL,
  'ExtensionToWebviewMessage[type="voiceModelUpgradeAvailable"].upgrades[].description': THIRD_PARTY,
  'ExtensionToWebviewMessage[type="voiceTranscriptFinal"].text': USER,
  'ExtensionToWebviewMessage[type="workspaceFolderUpdate"].folders[].label': NAME,
  'ExtensionToWebviewMessage[type="worktreeState"].heldPrompt.text': USER,
  // git's or ssh's own prompt, which main shows beside its own words
  'CoreRequests.askpass.prompt.params.text': THIRD_PARTY,
  'CoreRequests.clipboard.writeText.params.text': USER,
  'CoreRequests.user.voice.speak.params.text': MODEL,
  // a browser tool's result for the remote chat's model, which the model reads in English
  'MainRequests.user.browser.tool.result.content[][type="text"].text': MODEL,
  // a global memory's title, written by the user or the model, which crosses as data between the two cores
  'CoreRequests.user.memory.apply.params.entries[].write.title': NAME,
  'MainRequests.user.memory.resolve.result[].memory.title': NAME,
  'MainRequests.user.memory.search.result[].title': NAME,
  'MainRequests.user.memory.profile.result.pinned[].title': NAME,
  'MainRequests.user.memory.profile.result.preferences[].title': NAME,
  'MainRequests.user.memory.list.result.rows[].title': NAME,
  // a personal MCP server's own words, relayed for the remote chat's model
  'MainRequests.user.mcp.servers.result[].description': THIRD_PARTY,
  'MainRequests.user.mcp.servers.result[].tools[].description': THIRD_PARTY,
  'MainRequests.user.mcp.servers.result[].tools[].title': THIRD_PARTY,
  // a design screen's <title>, which the designer wrote; the preview tab shows it as the tab's name
  'MainRequests.design.info.result.title': NAME,
  // a design screen's <title> as a version's stored file has it; the export dialog lists it as the screen's name
  'MainRequests.design.versions.result.screens[].title': NAME,
  // a tweak control's label, which the designer wrote in DeclareTweaks; the Tweaks column shows it as written
  'MainRequests.design.info.result.tweaks.controls[].label': MODEL,
  // design.info's answer, with a missing page told apart
  'MainRequests.design.previewAnswer.result.title': NAME,
  'MainRequests.design.previewAnswer.result.tweaks.controls[].label': MODEL,
  // a journey step's target: an accessible name or text the designer wrote into the design, matched in the page, never shown as UI text
  'CoreRequests.design.journey.params.steps[].target.label': MODEL,
  'CoreRequests.design.journey.params.steps[].target.text': MODEL,
  'CoreRequests.design.replayJourney.params.steps[].target.label': MODEL,
  'CoreRequests.design.replayJourney.params.steps[].target.text': MODEL,
  'CoreRequests.design.render.params.steps[].target.label': MODEL,
  'CoreRequests.design.render.params.steps[].target.text': MODEL,
  'CoreEvents.chat.worktreeState.event.state.heldPrompt.text': USER,
  'CoreMirrorTopics.chats.entry.folder.label': NAME,
  'CoreMirrorTopics.folderTargets.targets[].label': NAME,
  // a draft's attachments as the user attached them: the artifact's title and the terminal, commit or CI output
  'CoreMirrorTopics.chatAttachments.pending[][kind="artifact"].title': NAME,
  'CoreMirrorTopics.chatAttachments.pending[][kind="ci"].text': THIRD_PARTY,
  'CoreMirrorTopics.chatAttachments.pending[][kind="commit"].text': THIRD_PARTY,
  'CoreMirrorTopics.chatAttachments.pending[][kind="terminal"].text': THIRD_PARTY,
  'CoreMirrorTopics.chatAttachments.refused[][kind="artifact"].title': NAME,
  'CoreMirrorTopics.chatAttachments.refused[][kind="ci"].text': THIRD_PARTY,
  'CoreMirrorTopics.chatAttachments.refused[][kind="commit"].text': THIRD_PARTY,
  'CoreMirrorTopics.chatAttachments.refused[][kind="terminal"].text': THIRD_PARTY,
};

interface Root {
  readonly name: string;
  readonly type: ts.Type;
  readonly params: boolean;
  readonly results: boolean;
}

function program(): { checker: ts.TypeChecker; roots: Root[]; calls: Array<{ readonly name: string; readonly type: ts.Type; readonly methods: readonly string[]; readonly table: Readonly<Record<string, readonly string[] | undefined>> }> } {
  const config = ts.getParsedCommandLineOfConfigFile(join(REPO_ROOT, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    },
  });
  const files = [...new Set([...CONTRACTS, ...CALL_RESULTS].map((contract) => join(REPO_ROOT, contract.file)))];
  const built = ts.createProgram(files, { ...config!.options, noEmit: true });
  const checker = built.getTypeChecker();
  const declared = (contract: { readonly file: string; readonly type: string }): ts.Type => {
    const source = built.getSourceFile(join(REPO_ROOT, contract.file));
    const symbol = source && checker.getSymbolAtLocation(source)?.exports?.get(contract.type as ts.__String);
    if (!symbol) throw new Error(`${contract.file} exports no ${contract.type}`);
    return checker.getDeclaredTypeOfSymbol(symbol);
  };
  return {
    checker,
    roots: CONTRACTS.map((contract) => ({ name: contract.type, type: declared(contract), params: 'params' in contract, results: 'results' in contract })),
    calls: CALL_RESULTS.map((contract) => ({ name: contract.type, type: declared(contract), methods: contract.methods, table: contract.table })),
  };
}

interface Found {
  // user-text fields typed `string`
  readonly strings: Set<string>;
  // LocalizedText fields
  readonly localized: Set<string>;
  // LocalizedText in a union with another type, which no parser could tell apart
  readonly mixed: Set<string>;
  // paths the walk cut off at MAX_DEPTH
  readonly truncated: Set<string>;
}

/** Walks `type` from `path`, recording into `found`. */
function walker(checker: ts.TypeChecker, found: Found): (type: ts.Type, path: string) => void {
  const isPlainString = (type: ts.Type): boolean =>
    (type.flags & ts.TypeFlags.String) !== 0 || (type.isUnion() && type.types.some((member) => (member.flags & ts.TypeFlags.String) !== 0));
  const isLocalizedText = (type: ts.Type): boolean => (type.aliasSymbol ?? type.getSymbol())?.getName() === 'LocalizedText';
  const tagOf = (type: ts.Type): string | undefined => {
    for (const name of ['type', 'kind', 'phase', 'status']) {
      const property = checker.getPropertyOfType(type, name);
      const value = property && checker.getTypeOfSymbol(property);
      if (value?.isStringLiteral()) return `[${name}="${value.value}"]`;
    }
    return undefined;
  };
  const walk = (type: ts.Type, path: string, depth: number, stack: readonly ts.Type[]): void => {
    if (stack.includes(type)) return;
    if (depth > MAX_DEPTH) {
      found.truncated.add(path);
      return;
    }
    const inner = [...stack, type];
    if (type.isUnion()) {
      if (type.types.some(isLocalizedText) && type.types.some((member) => !isLocalizedText(member) && !(member.flags & (ts.TypeFlags.Undefined | ts.TypeFlags.Null)))) found.mixed.add(path);
      for (const member of type.types) walk(member, `${path}${tagOf(member) ?? ''}`, depth + 1, inner);
      return;
    }
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      for (const arg of checker.getTypeArguments(type as ts.TypeReference)) walk(arg, `${path}[]`, depth + 1, inner);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object) && !type.isIntersection()) return;
    if (type.getCallSignatures().length > 0) return;
    if (isLocalizedText(type)) {
      found.localized.add(path);
      return;
    }
    const symbol = type.aliasSymbol ?? type.getSymbol();
    const library = symbol?.getDeclarations()?.some((declaration) => declaration.getSourceFile().hasNoDefaultLib || declaration.getSourceFile().fileName.includes('/node_modules/'));
    if (library) return;
    for (const property of checker.getPropertiesOfType(type)) {
      const value = checker.getTypeOfSymbol(property);
      const at = `${path}.${property.name}`;
      if (USER_TEXT_FIELDS.has(property.name) && isPlainString(value)) found.strings.add(at);
      walk(value, at, depth + 1, inner);
    }
  };
  return (type, path) => walk(type, path, 0, []);
}

const emptyFound = (): Found => ({ strings: new Set(), localized: new Set(), mixed: new Set(), truncated: new Set() });

function walkRoot(checker: ts.TypeChecker, root: Root, found: Found): void {
  const walk = walker(checker, found);
  if (!root.params && !root.results) {
    walk(root.type, root.name);
    return;
  }
  const field = root.params ? 'params' : 'result';
  for (const method of checker.getPropertiesOfType(root.type)) {
    const part = checker.getPropertyOfType(checker.getTypeOfSymbol(method), field);
    if (part) walk(checker.getTypeOfSymbol(part), `${root.name}.${method.name}.${field}`);
  }
}

/** Each method's LocalizedText paths in what its promise resolves with, relative to the result. */
function callResultText(checker: ts.TypeChecker, call: { readonly name: string; readonly type: ts.Type; readonly methods: readonly string[] }, found: Found): Record<string, string[]> {
  const table: Record<string, string[]> = {};
  for (const method of call.methods) {
    const property = checker.getPropertyOfType(call.type, method);
    if (!property) throw new Error(`${call.name} has no method ${method}`);
    const own = emptyFound();
    for (const signature of checker.getTypeOfSymbol(property).getCallSignatures()) {
      const returned = signature.getReturnType();
      walker(checker, own)(checker.getAwaitedType(returned) ?? returned, '');
    }
    for (const path of own.mixed) found.mixed.add(`${call.name}.${method}()${path}`);
    for (const path of own.truncated) found.truncated.add(`${call.name}.${method}()${path}`);
    if (own.localized.size > 0) table[method] = [...own.localized].sort();
  }
  return table;
}

const WEBVIEW_PATH = /^ExtensionToWebviewMessage\[type="([^"]+)"\](.*)$/;

describe('core sends user-facing text as LocalizedText', () => {
  const { checker, roots, calls } = program();
  const found = emptyFound();
  for (const root of roots) walkRoot(checker, root, found);
  const callTables = calls.map((call) => ({ call, derived: callResultText(checker, call, found) }));
  const strings = [...found.strings].sort();

  it('types every user-text field core sends a view or main LocalizedText, or allows it with a reason', () => {
    expect(strings.filter((path) => !Object.hasOwn(ALLOWED, path))).toEqual([]);
  });

  it('allows only fields that are still typed string', () => {
    expect(Object.keys(ALLOWED).filter((path) => !strings.includes(path))).toEqual([]);
  });

  it('walks every contract to its end', () => {
    expect([...found.truncated]).toEqual([]);
  });

  it('never puts LocalizedText in a union a parser could not tell apart', () => {
    expect([...found.mixed]).toEqual([]);
  });

  it('parses in every page each webview message\'s LocalizedText, where the types put it', () => {
    const derived: Record<string, string[]> = {};
    for (const path of found.localized) {
      const match = WEBVIEW_PATH.exec(path);
      if (match) (derived[match[1]!] ??= []).push(match[2]!);
    }
    const table = Object.fromEntries(Object.entries(WEBVIEW_LOCALIZED_TEXT).map(([type, paths]) => [type, [...paths].sort()]));
    expect(table).toEqual(Object.fromEntries(Object.entries(derived).map(([type, paths]) => [type, paths.sort()])));
  });

  it('parses in main the LocalizedText of each scm.call and worktrees.call result, where the types put it', () => {
    for (const { call, derived } of callTables) {
      const table = Object.fromEntries(Object.entries(call.table).map(([method, paths]) => [method, [...(paths ?? [])].sort()]));
      expect({ [call.name]: table }).toEqual({ [call.name]: derived });
    }
  });
});

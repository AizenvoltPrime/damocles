// Artifact pages: self-contained pages a chat writes under ~/.damocles/artifacts, shown in tabs beside it (docs/artifacts.md).
export { artifactGuidanceSection, artifactListSection, MAX_PROMPT_ARTIFACTS, MAX_PROMPT_TITLE_CHARS, type ArtifactPromptRow } from './artifact-guidance';
export { createArtifactMeta, MAX_META_BYTES, pageTitleOf, readArtifactMeta, updateArtifactMeta, withArtifactLock, type ArtifactMeta, type ArtifactMetaRead, type ArtifactProject } from './artifact-meta';
export {
  agentArtifactFileOf, artifactFolderOf, ASSETS_DIR, chatArtifactsFolderOf, INDEX_FILE, isAgentArtifactRelative, isInArtifactsFolder,
  MAX_ARTIFACTS_PER_CHAT, META_FILE, STATE_FILE, THUMBNAIL_FILE,
} from './artifact-paths';
export { flushArtifactStates } from './artifact-state';
export { chatDeletedArtifacts, deleteArtifactFolder } from './artifact-delete';
export { ARTIFACT_ATTACHED_ENTRY, ARTIFACTS_FORKED_ENTRY, artifactAttachedOf, artifactsForkedOf, touchedArtifactIds, type ArtifactAttachedData, type ArtifactsForkedData } from './artifact-entries';
export { copyArtifactsToFork, type ForkCopies } from './artifact-fork';
export { artifactListChanged, chatArtifacts, listArtifacts, onArtifactListChanged, type ArtifactChat, type ArtifactListQuery } from './artifact-list';
export { ARTIFACT_TURN_ENTRY, artifactToolMetaOnBranch, artifactTurnOf, artifactTurnsOnBranch, type ArtifactTurnData, type ArtifactTurnRow, type ArtifactTurnTool } from './artifact-turns';
export { ARTIFACT_CHANGE_DEBOUNCE_MS, ArtifactWatches, type ArtifactChange, type ArtifactWatchesDeps } from './artifact-watch';
export { artifactWriteBlock, type ArtifactGateScope, type ArtifactRefusal, type ArtifactScope } from './artifact-write-rule';
export { ARTIFACT_CHECK_ENTRY, artifactCheckDraft, artifactCheckMessage, artifactCheckNoteOf, artifactCheckText, fixPromptText, importedFixText, type ArtifactCheckDeps } from './artifact-check';
export { ARTIFACT_ACCESS_ENTRY, artifactAccessEntryData, artifactAccessMessage, artifactAccessNoteOf } from './artifact-access';
export { cutUtf8, importedSendText, openPageFile, pageModelCall, pageSendText, pageSystemPrompt, sendToChat, type PageModelCall, type PageModelDeps, type PageOpenFileDeps, type PageSendDeps, type PageTarget } from './page-actions';
export { pageToolCall, type PageToolDeps, type PageToolRequest } from './page-tools';
export { SessionArtifacts, type ArtifactAttachmentRead, type ArtifactCheckCandidates, type ArtifactExportRequest, type ArtifactPromptInputs, type PreparedArtifactImport, type SessionArtifactsDeps } from './session-artifacts';

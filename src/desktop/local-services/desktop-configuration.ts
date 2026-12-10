// scripts/generate-settings-schema.ts imports this file through Node's type stripping: erasable TypeScript and no imports.
// Desktop-only settings, merged into the desktop settings store's contributed set; they never enter package.json.

export const THEME_SETTING = 'damocles.desktop.theme';
// Must match PREFERRED_LOOK_SETTINGS in src/core/themes/index.ts, whose picks write them.
export const THEMES_DARK_SETTING = 'damocles.desktop.themes.dark';
export const THEMES_LIGHT_SETTING = 'damocles.desktop.themes.light';
// equals TOOL_GROUP_SETTINGS.theme in shared/types/tools.ts
export const THEMES_AGENT_TOOLS_SETTING = 'damocles.desktop.themes.agentTools';
// equals TOOL_GROUP_SETTINGS.artifacts in shared/types/tools.ts
export const ARTIFACTS_ENABLED_SETTING = 'damocles.desktop.artifacts.enabled';
// equals THEMES_APPLY_MODE_SETTING in core/pi-session/tools/theme-tools.ts, and THEME_APPLY_MODES in shared/themes/agent.ts
export const THEMES_APPLY_MODE_SETTING = 'damocles.desktop.themes.applyMode';
export const THEMES_APPLY_MODES = ['preview', 'onTheFly'] as const;
// equals SHOW_WALLPAPERS_SETTING in core/themes/index.ts, whose agent change may only turn it off
export const SHOW_WALLPAPERS_SETTING = 'damocles.desktop.themes.showWallpapers';
export const WALLPAPER_CONTRAST_SETTING = 'damocles.desktop.themes.wallpaperContrast';
export const WALLPAPER_CONTRAST_MODES = ['raiseDim', 'warn'] as const;
// Must match CHARACTER_MOTIONS in src/shared/themes/characters.ts; this file imports nothing.
export const CHARACTER_MOTION_SETTING = 'damocles.desktop.themes.characterMotion';
export const CHARACTER_MOTIONS = ['always', 'hover', 'active'] as const;
// Must match THEMES_STORE_SETTING in src/core/themes/store/install.ts.
export const THEMES_STORE_SETTING = 'damocles.desktop.themes.store';
export const REDUCE_MOTION_SETTING = 'damocles.desktop.reduceMotion';
export const FILE_ICON_THEME_SETTING = 'damocles.desktop.fileIconTheme';
// Must match TEXT_SIZE_RANGE in src/shared/themes/style.ts; this file imports nothing.
export const TEXT_SIZE_SETTING = 'damocles.desktop.textSize';
export const LANGUAGE_SETTING = 'damocles.desktop.language';
export const RESTORE_LAYOUT_SETTING = 'damocles.desktop.restoreLayout';
export const NOTIFICATIONS_SETTING = 'damocles.desktop.notifications.enabled';
export const NOTIFICATION_SOUND_SETTING = 'damocles.desktop.notifications.sound';
export const UPDATE_CHECK_AUTOMATICALLY_SETTING = 'damocles.desktop.update.checkAutomatically';
export const EDITOR_FONT_SIZE_SETTING = 'damocles.desktop.editor.fontSize';
export const EDITOR_TAB_SIZE_SETTING = 'damocles.desktop.editor.tabSize';
export const EDITOR_DETECT_INDENTATION_SETTING = 'damocles.desktop.editor.detectIndentation';
export const EDITOR_WORD_WRAP_SETTING = 'damocles.desktop.editor.wordWrap';
export const EDITOR_MINIMAP_SETTING = 'damocles.desktop.editor.minimap';
export const EDITOR_RENDER_WHITESPACE_SETTING = 'damocles.desktop.editor.renderWhitespace';
export const EDITOR_AUTO_SAVE_SETTING = 'damocles.desktop.editor.autoSave';
export const EDITOR_FORMAT_ON_SAVE_SETTING = 'damocles.desktop.editor.formatOnSave';
export const TERMINAL_DEFAULT_PROFILE_SETTING = 'damocles.desktop.terminal.defaultProfile';
export const TERMINAL_FONT_SIZE_SETTING = 'damocles.desktop.terminal.fontSize';
export const TERMINAL_SCROLLBACK_SETTING = 'damocles.desktop.terminal.scrollback';
export const TERMINAL_CURSOR_STYLE_SETTING = 'damocles.desktop.terminal.cursorStyle';
export const TERMINAL_FONT_FAMILY_SETTING = 'damocles.desktop.terminal.fontFamily';
export const TERMINAL_LINE_HEIGHT_SETTING = 'damocles.desktop.terminal.lineHeight';
export const TERMINAL_CURSOR_BLINKING_SETTING = 'damocles.desktop.terminal.cursorBlinking';
export const TERMINAL_MAC_OPTION_IS_META_SETTING = 'damocles.desktop.terminal.macOptionIsMeta';
export const TERMINAL_MULTI_LINE_PASTE_WARNING_SETTING = 'damocles.desktop.terminal.multiLinePasteWarning';
export const TERMINAL_SHELL_INTEGRATION_SETTING = 'damocles.desktop.terminal.shellIntegration.enabled';
export const TERMINAL_DECORATIONS_SETTING = 'damocles.desktop.terminal.shellIntegration.decorationsEnabled';
export const TERMINAL_CONFIRM_ON_KILL_SETTING = 'damocles.desktop.terminal.confirmOnKill';
export const TERMINAL_PROFILES_SETTING = 'damocles.desktop.terminal.profiles';
export const REMOTE_TERMINAL_IDLE_DAYS_SETTING = 'damocles.desktop.remote.terminalIdleDays';
export const REMOTE_CLOSE_WITH_RUNNING_AGENTS_SETTING = 'damocles.desktop.remote.closeWithRunningAgents';
export const REMOTE_AUTO_FORWARD_PORTS_SETTING = 'damocles.desktop.remote.autoForwardPorts';
export const REMOTE_AUTO_FORWARD_PORTS_FALLBACK_SETTING = 'damocles.desktop.remote.autoForwardPortsFallback';
export const REMOTE_CONTAINER_ENGINE_SETTING = 'damocles.desktop.remote.containerEngine';
// Written only as '' or an absolute path to a file: main's writeDesktopSetting checks it with sshClientPathRefusal.
export const REMOTE_SSH_PATH_SETTING = 'damocles.desktop.remote.sshPath';
// equals MCP_REMOTE_AVAILABLE_SETTING in shared/types/mcp.ts, which core reads (this file takes no imports)
export const MCP_REMOTE_AVAILABLE_SETTING = 'damocles.desktop.mcp.remoteAvailable';
// equals FORGE_SHOW_AVATARS_SETTING in core/forge/types.ts, which core reads (this file takes no imports)
export const FORGE_SHOW_AVATARS_SETTING = 'damocles.desktop.forge.showAvatars';
// equals TOOL_GROUP_SETTINGS.forge in shared/types/tools.ts
export const FORGE_AGENT_TOOLS_SETTING = 'damocles.desktop.forge.agentTools';
// equals FORGE_AGENT_READ_ANY_REPOSITORY_SETTING in core/forge/types.ts
export const FORGE_AGENT_READ_ANY_REPOSITORY_SETTING = 'damocles.desktop.forge.agentReadAnyRepository';
// equals FORGE_CI_STATUS_SETTING in core/forge/types.ts, which core reads
export const FORGE_CI_STATUS_SETTING = 'damocles.desktop.forge.ciStatus';
// equals FORGE_BRANCH_PROTECTION_SETTING in core/forge/types.ts, which core reads
export const FORGE_BRANCH_PROTECTION_SETTING = 'damocles.desktop.forge.branchProtection';
// equals FORGE_CLONE_PROTOCOL_SETTING in core/forge/types.ts, which core reads
export const FORGE_CLONE_PROTOCOL_SETTING = 'damocles.desktop.forge.cloneProtocol';
export const FILES_EXCLUDE_SETTING = 'damocles.desktop.files.exclude';
export const FILES_CONFIRM_DRAG_AND_DROP_SETTING = 'damocles.desktop.files.confirmDragAndDrop';
export const FILES_CONFIRM_PASTE_NATIVE_SETTING = 'damocles.desktop.files.confirmPasteNative';
export const SEARCH_EXCLUDE_SETTING = 'damocles.desktop.search.exclude';
export const SEARCH_MODE_SETTING = 'damocles.desktop.search.mode';
export const SEARCH_SMART_CASE_SETTING = 'damocles.desktop.search.smartCase';
export const SEARCH_ON_TYPE_SETTING = 'damocles.desktop.search.searchOnType';
export const SEARCH_ON_TYPE_DEBOUNCE_SETTING = 'damocles.desktop.search.searchOnTypeDebouncePeriod';
export const SEARCH_SORT_ORDER_SETTING = 'damocles.desktop.search.sortOrder';
export const SEARCH_COLLAPSE_RESULTS_SETTING = 'damocles.desktop.search.collapseResults';
export const SEARCH_SHOW_LINE_NUMBERS_SETTING = 'damocles.desktop.search.showLineNumbers';
export const SEARCH_SEED_ON_FOCUS_SETTING = 'damocles.desktop.search.seedOnFocus';
export const SEARCH_SEED_WITH_NEAREST_WORD_SETTING = 'damocles.desktop.search.seedWithNearestWord';
export const SEARCH_USE_REPLACE_PREVIEW_SETTING = 'damocles.desktop.search.useReplacePreview';
export const SEARCH_FOLLOW_SYMLINKS_SETTING = 'damocles.desktop.search.followSymlinks';
export const SEARCH_USE_IGNORE_FILES_SETTING = 'damocles.desktop.search.useIgnoreFiles';
export const SEARCH_USE_GLOBAL_IGNORE_FILES_SETTING = 'damocles.desktop.search.useGlobalIgnoreFiles';
export const SEARCH_USE_PARENT_IGNORE_FILES_SETTING = 'damocles.desktop.search.useParentIgnoreFiles';
export const SEARCH_DEFAULT_VIEW_MODE_SETTING = 'damocles.desktop.search.defaultViewMode';
export const SEARCH_ACTIONS_POSITION_SETTING = 'damocles.desktop.search.actionsPosition';
export const SEARCH_MAX_RESULTS_SETTING = 'damocles.desktop.search.maxResults';
export const SEARCH_EDITOR_DOUBLE_CLICK_SETTING = 'damocles.desktop.searchEditor.doubleClickBehaviour';
export const SEARCH_EDITOR_REUSE_PRIOR_SETTING = 'damocles.desktop.searchEditor.reusePriorSearchConfiguration';
export const SEARCH_EDITOR_CONTEXT_LINES_SETTING = 'damocles.desktop.searchEditor.defaultNumberOfContextLines';
export const SEARCH_EDITOR_FOCUS_RESULTS_SETTING = 'damocles.desktop.searchEditor.focusResultsOnSearch';
export const GIT_UNTRACKED_CHANGES_SETTING = 'damocles.desktop.git.untrackedChanges';
export const GIT_REPOSITORY_SCAN_MAX_DEPTH_SETTING = 'damocles.desktop.git.repositoryScanMaxDepth';
export const GIT_OPEN_REPOSITORY_IN_PARENT_FOLDERS_SETTING = 'damocles.desktop.git.openRepositoryInParentFolders';
export const GIT_INPUT_VALIDATION_SETTING = 'damocles.desktop.git.inputValidation';
export const GIT_INPUT_VALIDATION_SUBJECT_LENGTH_SETTING = 'damocles.desktop.git.inputValidationSubjectLength';
export const GIT_INPUT_VALIDATION_LENGTH_SETTING = 'damocles.desktop.git.inputValidationLength';
export const GIT_ALLOW_NO_VERIFY_COMMIT_SETTING = 'damocles.desktop.git.allowNoVerifyCommit';
export const GIT_CONFIRM_NO_VERIFY_COMMIT_SETTING = 'damocles.desktop.git.confirmNoVerifyCommit';
export const GIT_CONFIRM_EMPTY_COMMITS_SETTING = 'damocles.desktop.git.confirmEmptyCommits';
export const GIT_ENABLE_SMART_COMMIT_SETTING = 'damocles.desktop.git.enableSmartCommit';
export const GIT_SUGGEST_SMART_COMMIT_SETTING = 'damocles.desktop.git.suggestSmartCommit';
export const GIT_SMART_COMMIT_CHANGES_SETTING = 'damocles.desktop.git.smartCommitChanges';
export const GIT_POST_COMMIT_COMMAND_SETTING = 'damocles.desktop.git.postCommitCommand';
export const GIT_BRANCH_PROTECTION_SETTING = 'damocles.desktop.git.branchProtection';
export const GIT_BRANCH_PROTECTION_PROMPT_SETTING = 'damocles.desktop.git.branchProtectionPrompt';
export const GIT_PROMPT_TO_SAVE_FILES_BEFORE_COMMIT_SETTING = 'damocles.desktop.git.promptToSaveFilesBeforeCommit';
export const GIT_ALWAYS_SIGN_OFF_SETTING = 'damocles.desktop.git.alwaysSignOff';
export const GIT_ENABLE_COMMIT_SIGNING_SETTING = 'damocles.desktop.git.enableCommitSigning';
export const GIT_BRANCH_PREFIX_SETTING = 'damocles.desktop.git.branchPrefix';
export const GIT_AUTOFETCH_SETTING = 'damocles.desktop.git.autofetch';
export const GIT_AUTOFETCH_PERIOD_SETTING = 'damocles.desktop.git.autofetchPeriod';
export const GIT_ALLOW_FORCE_PUSH_SETTING = 'damocles.desktop.git.allowForcePush';
export const GIT_REBASE_WHEN_SYNC_SETTING = 'damocles.desktop.git.rebaseWhenSync';
export const GIT_FOLLOW_TAGS_WHEN_SYNC_SETTING = 'damocles.desktop.git.followTagsWhenSync';
export const GIT_AUTO_STASH_SETTING = 'damocles.desktop.git.autoStash';
export const GIT_PRUNE_ON_FETCH_SETTING = 'damocles.desktop.git.pruneOnFetch';
export const GIT_CONFIRM_SYNC_SETTING = 'damocles.desktop.git.confirmSync';
export const GIT_DEFAULT_CLONE_DIRECTORY_SETTING = 'damocles.desktop.git.defaultCloneDirectory';
export const GIT_OPEN_AFTER_CLONE_SETTING = 'damocles.desktop.git.openAfterClone';
export const GIT_PULL_BEFORE_CHECKOUT_SETTING = 'damocles.desktop.git.pullBeforeCheckout';
export const GIT_PROMPT_TO_SAVE_FILES_BEFORE_STASH_SETTING = 'damocles.desktop.git.promptToSaveFilesBeforeStash';
export const GIT_BLAME_EDITOR_DECORATION_SETTING = 'damocles.desktop.git.blame.editorDecoration.enabled';
export const SIDEBAR_ALWAYS_SHOW_HEADER_ACTIONS_SETTING = 'damocles.desktop.sidebar.alwaysShowHeaderActions';
export const PROJECTS_VIEW_SETTING = 'damocles.desktop.projects.view';
export const PROJECTS_VIEWS = ['flat', 'grouped'] as const;
export const CHATS_TAG_COLORS_SETTING = 'damocles.desktop.chats.tagColors';
// Must match TAG_TONES in src/shared/tag-colors.ts; this file imports nothing.
export const CHATS_TAG_TONES = ['accent', 'success', 'warning', 'danger', 'info', 'design', 'muted'] as const;

export const EDITOR_WORD_WRAPS = ['off', 'on'] as const;
export const EDITOR_RENDER_WHITESPACES = ['none', 'boundary', 'selection', 'trailing', 'all'] as const;
export const EDITOR_AUTO_SAVES = ['off', 'afterDelay', 'onFocusChange'] as const;
export const TERMINAL_CURSOR_STYLES = ['block', 'underline', 'bar'] as const;
export const CLOSE_WITH_RUNNING_AGENTS = ['ask', 'keep', 'stop'] as const;
export const CONTAINER_ENGINES = ['docker', 'podman'] as const;
// VS Code's terminal.integrated.enableMultiLinePasteWarning values.
export const TERMINAL_MULTI_LINE_PASTE_WARNINGS = ['auto', 'always', 'never'] as const;
export type TerminalMultiLinePasteWarning = (typeof TERMINAL_MULTI_LINE_PASTE_WARNINGS)[number];
export const TERMINAL_CONFIRM_ON_KILL_VALUES = ['running', 'always', 'never'] as const;
export type TerminalConfirmOnKill = (typeof TERMINAL_CONFIRM_ON_KILL_VALUES)[number];
// VS Code's search.* and search.searchEditor.* enums (search.common.contribution.ts, search.contribution.ts, searchEditor.contribution.ts).
export const SEARCH_MODES = ['view', 'reuseEditor', 'newEditor'] as const;
export const SEARCH_SORT_ORDERS = ['default', 'fileNames', 'type', 'modified', 'countDescending', 'countAscending'] as const;
export const SEARCH_COLLAPSE_RESULTS = ['auto', 'alwaysCollapse', 'alwaysExpand'] as const;
export const SEARCH_DEFAULT_VIEW_MODES = ['tree', 'list'] as const;
export const SEARCH_ACTIONS_POSITIONS = ['auto', 'right'] as const;
export const SEARCH_EDITOR_DOUBLE_CLICK = ['selectWord', 'goToLocation', 'openLocationToSide'] as const;
// VS Code's git.untrackedChanges and git.openRepositoryInParentFolders values.
export const GIT_UNTRACKED_CHANGES = ['mixed', 'separate', 'hidden'] as const;
export const GIT_OPEN_REPOSITORY_IN_PARENT_FOLDERS = ['always', 'never', 'prompt'] as const;
// VS Code's git.smartCommitChanges, git.postCommitCommand, git.branchProtectionPrompt and git.promptToSaveFilesBeforeCommit values.
export const GIT_SMART_COMMIT_CHANGES = ['all', 'tracked'] as const;
export const GIT_POST_COMMIT_COMMANDS = ['none', 'push', 'sync'] as const;
export const GIT_BRANCH_PROTECTION_PROMPTS = ['alwaysCommit', 'alwaysCommitToNewBranch', 'alwaysPrompt'] as const;
export const GIT_PROMPT_TO_SAVE_FILES_BEFORE_COMMIT = ['always', 'staged', 'never'] as const;
// VS Code's git.promptToSaveFilesBeforeStash values.
export const GIT_PROMPT_TO_SAVE_FILES_BEFORE_STASH = ['always', 'staged', 'never'] as const;
// VS Code's git.openAfterClone values that apply to a project list: no new window and no "when no folder is open".
export const GIT_OPEN_AFTER_CLONE = ['always', 'prompt'] as const;
// Must stay equal to MAX_SEARCH_RESULTS and MAX_CONTEXT_LINES in src/shared/text-search.ts.
export const SEARCH_MAX_RESULTS = 20000;
export const SEARCH_EDITOR_MAX_CONTEXT_LINES = 100;
export type TerminalCursorStyle = (typeof TERMINAL_CURSOR_STYLES)[number];
// Change Icon...'s lucide icons; a terminal shows its custom icon instead of its profile's.
export const TERMINAL_CUSTOM_ICONS = [
  'terminal',
  'square-terminal',
  'code',
  'bug',
  'rocket',
  'server',
  'database',
  'cloud',
  'container',
  'package',
  'git-branch',
  'globe',
  'cpu',
  'monitor',
  'flask-conical',
  'activity',
  'gauge',
  'zap',
  'flame',
  'sparkles',
  'star',
  'heart',
  'wrench',
  'bot',
] as const;
// Change Color...'s hues, in --d-ansi-0..7 order: a color's index names its token.
export const TERMINAL_COLORS = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white'] as const;
// VS Code's files.exclude default (files.contribution.ts).
export const DEFAULT_FILES_EXCLUDE: Readonly<Record<string, boolean>> = {
  '**/.git': true,
  '**/.svn': true,
  '**/.hg': true,
  '**/.jj': true,
  '**/.DS_Store': true,
  '**/Thumbs.db': true,
};
// VS Code's search.exclude default (search.common.contribution.ts).
export const DEFAULT_SEARCH_EXCLUDE: Readonly<Record<string, boolean>> = {
  '**/node_modules': true,
  '**/bower_components': true,
  '**/*.code-search': true,
};

export const THEME_PREFERENCES = ['system', 'dark', 'light'] as const;
export type ThemePreference = (typeof THEME_PREFERENCES)[number];

export const FILE_ICON_THEMES = ['material', 'minimal'] as const;
export type FileIconTheme = (typeof FILE_ICON_THEMES)[number];

export function parseFileIconTheme(value: unknown): FileIconTheme {
  return (FILE_ICON_THEMES as readonly unknown[]).includes(value) ? (value as FileIconTheme) : 'material';
}

export const DESKTOP_LANGUAGES = ['system', 'en', 'el'] as const;
export type DesktopLanguageSetting = (typeof DESKTOP_LANGUAGES)[number];

// The one check every reader of damocles.desktop.language uses, the --lang switch included; anything else reads as system.
export function parseDesktopLanguage(value: unknown): DesktopLanguageSetting {
  return (DESKTOP_LANGUAGES as readonly unknown[]).includes(value) ? (value as DesktopLanguageSetting) : 'system';
}

export interface DesktopSettingProperty {
  readonly type: string;
  readonly default: unknown;
  readonly scope: 'application';
  readonly description: string;
  readonly enum?: readonly string[];
  readonly enumDescriptions?: readonly string[];
  readonly minimum?: number;
  readonly maximum?: number;
  // an object setting: each value's schema
  readonly additionalProperties?: DesktopSettingValueSchema;
  // an array setting: each item's schema
  readonly items?: DesktopSettingValueSchema;
}

// The JSON Schema an object setting's values follow, which scripts/generate-settings-schema.ts copies into the settings schema.
export interface DesktopSettingValueSchema {
  readonly type?: string | readonly string[];
  readonly anyOf?: readonly DesktopSettingValueSchema[];
  readonly properties?: Readonly<Record<string, DesktopSettingValueSchema>>;
  readonly required?: readonly string[];
  readonly additionalProperties?: false;
  readonly items?: DesktopSettingValueSchema;
  readonly enum?: readonly string[];
  readonly enumDescriptions?: readonly string[];
  readonly pattern?: string;
  readonly description?: string;
}

export const DESKTOP_CONFIGURATION: Readonly<Record<string, DesktopSettingProperty>> = {
  [THEME_SETTING]: {
    type: 'string',
    enum: THEME_PREFERENCES,
    enumDescriptions: ['Follow the operating system.', 'Damocles Dark.', 'Damocles Light.'],
    default: 'system',
    scope: 'application',
    description: 'Color theme of the desktop app.',
  },
  [THEMES_DARK_SETTING]: {
    type: 'string',
    default: 'damocles',
    scope: 'application',
    description: "The theme whose dark look shows when the desktop app is dark: damocles, damocles-system (System colors, which follows this computer's colors and is what a new install and Reset Theme to Default set), or the id of a theme in ~/.damocles/themes/themes. Unset, or naming a missing or broken theme, it shows the Damocles look.",
  },
  [THEMES_LIGHT_SETTING]: {
    type: 'string',
    default: 'damocles',
    scope: 'application',
    description: "The theme whose light look shows when the desktop app is light: damocles, damocles-system (System colors, which follows this computer's colors and is what a new install and Reset Theme to Default set), or the id of a theme in ~/.damocles/themes/themes. Unset, or naming a missing or broken theme, it shows the Damocles look.",
  },
  [THEMES_AGENT_TOOLS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "The agent's theme tools: reading the desktop app's themes and proposing theme changes and schedules. The agent loads them when it needs them; a change reaches the window only through a card you answer or the keep-changes banner.",
  },
  [ARTIFACTS_ENABLED_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "Artifact pages: the agent writes a page into ~/.damocles/artifacts when a page shows something better than text, and it opens in a tab beside the chat with the network off. Off: artifact tabs close, the agent is not told about artifacts, and no write tool may write under ~/.damocles/artifacts.",
  },
  [THEMES_APPLY_MODE_SETTING]: {
    type: 'string',
    enum: THEMES_APPLY_MODES,
    enumDescriptions: [
      "Preview first: the agent's theme change waits on a card with Apply, Discard and Change.",
      'Apply on the fly: the change shows at once with a 15 second banner to keep or revert it. In plan mode the card shows instead.',
    ],
    default: 'preview',
    scope: 'application',
    description: "How the agent's theme changes reach the window. Yours alone: the agent cannot change it.",
  },
  [SHOW_WALLPAPERS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "Show the wallpapers of the shown theme behind the window's panels. Ctrl+Alt+Shift+W (Cmd+Alt+Shift+W on macOS) turns them off or on from anywhere. The agent may turn them off, never on. Wallpapers stay off under Windows contrast themes, without GPU compositing and in safe start.",
  },
  [WALLPAPER_CONTRAST_SETTING]: {
    type: 'string',
    enum: WALLPAPER_CONTRAST_MODES,
    enumDescriptions: [
      'Raise dim: a wallpaper is dimmed further until plain text over it reads at 4.5:1.',
      'Warn only: the wallpaper keeps its dim and the theme editor says where text reads below 4.5:1.',
    ],
    default: 'raiseDim',
    scope: 'application',
    description: 'How text stays readable over wallpapers. Yours alone: the agent cannot change it.',
  },
  [CHARACTER_MOTION_SETTING]: {
    type: 'string',
    enum: CHARACTER_MOTIONS,
    enumDescriptions: [
      'Always: every project character moves with its state.',
      'On hover: a character moves while the pointer is over it or its row.',
      "Selected project: only the selected project's character moves.",
    ],
    default: 'always',
    scope: 'application',
    description: "When a theme's project characters move. Reduce motion and Windows contrast themes hold every character on its first frame. Yours alone: the agent cannot change it.",
  },
  [THEMES_STORE_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "The community theme store: the Browse tab of Settings › Appearance lists its signed list from GitHub, and while a store theme is installed the list is checked beside the app's own update check: the automatic checks, under \"Check for updates automatically\", and Help › Check for Updates… and About's check. Off: Damocles never fetches the store list.",
  },
  [TEXT_SIZE_SETTING]: {
    type: 'integer',
    default: 13,
    minimum: 11,
    maximum: 20,
    scope: 'application',
    description: 'Text size of the desktop app, in pixels. Spacing and layout scale with it. Yours alone: a theme changes fonts, spacing and corners, never the size of text.',
  },
  [REDUCE_MOTION_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Stop non-essential animation in the desktop app. The operating system\'s reduced-motion preference applies as well.',
  },
  [FILE_ICON_THEME_SETTING]: {
    type: 'string',
    enum: FILE_ICON_THEMES,
    enumDescriptions: [
      'Material Icon Theme: a distinct colored icon for each file type and well-known folder, with light theme variants.',
      'A few monochrome icons in the color theme\'s colors.',
    ],
    default: 'material',
    scope: 'application',
    description: 'File and folder icons throughout the desktop app.',
  },
  [LANGUAGE_SETTING]: {
    type: 'string',
    enum: DESKTOP_LANGUAGES,
    enumDescriptions: ['Follow the operating system.', 'English.', 'Greek.'],
    default: 'system',
    scope: 'application',
    description: 'Display language of the desktop app. A change applies after a restart.',
  },
  [RESTORE_LAYOUT_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Reopen the window layout and the chats that were open when the app last quit. When off, the app starts with the default layout and a new chat.',
  },
  [NOTIFICATIONS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Show pop-ups when a chat needs you (an approval, a plan, a question, a team review, a finished, paused or limited chat) at the bottom-right of the screen, above other apps. When off, they still collect in the notification center.',
  },
  [NOTIFICATION_SOUND_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Play a short sound with each desktop pop-up.',
  },
  [UPDATE_CHECK_AUTOMATICALLY_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Check GitHub for a new release at startup, every 4 hours and after the computer wakes. When off, Damocles contacts GitHub only when you choose Check for Updates.',
  },
  [EDITOR_FONT_SIZE_SETTING]: {
    type: 'integer',
    default: 13,
    minimum: 6,
    maximum: 100,
    scope: 'application',
    description: 'Font size of the desktop editor, in pixels.',
  },
  [EDITOR_TAB_SIZE_SETTING]: {
    type: 'integer',
    default: 4,
    minimum: 1,
    maximum: 16,
    scope: 'application',
    description: 'The number of spaces a tab is equal to in the desktop editor. Detect indentation overrides it per file.',
  },
  [EDITOR_DETECT_INDENTATION_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Detect the tab size and whether a file indents with tabs or spaces from its content.',
  },
  [EDITOR_WORD_WRAP_SETTING]: {
    type: 'string',
    enum: EDITOR_WORD_WRAPS,
    enumDescriptions: ['Lines never wrap.', 'Lines wrap at the editor width.'],
    default: 'off',
    scope: 'application',
    description: 'How the desktop editor wraps long lines.',
  },
  [EDITOR_MINIMAP_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Show the minimap beside the desktop editor.',
  },
  [EDITOR_RENDER_WHITESPACE_SETTING]: {
    type: 'string',
    enum: EDITOR_RENDER_WHITESPACES,
    enumDescriptions: [
      'Never show whitespace characters.',
      'Show whitespace except single spaces between words.',
      'Show whitespace in selected text only.',
      'Show trailing whitespace only.',
      'Show every whitespace character.',
    ],
    default: 'selection',
    scope: 'application',
    description: 'How the desktop editor shows whitespace characters.',
  },
  [EDITOR_AUTO_SAVE_SETTING]: {
    type: 'string',
    enum: EDITOR_AUTO_SAVES,
    enumDescriptions: ['Files save only when you save them.', 'A changed file saves one second after the last edit.', 'A changed file saves when the editor loses focus.'],
    default: 'off',
    scope: 'application',
    description: 'When the desktop editor saves changed files by itself.',
  },
  [EDITOR_FORMAT_ON_SAVE_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Format a file when you save it, and when auto save runs on focus change. A trusted project\'s own Prettier 2 or 3 formats it; without Prettier, TypeScript, JavaScript and JSON use the built-in formatter. Nothing formats in an untrusted folder.',
  },
  [TERMINAL_DEFAULT_PROFILE_SETTING]: {
    type: 'string',
    default: '',
    scope: 'application',
    description: 'The id of the shell a new terminal on this computer starts when none is chosen, such as pwsh, cmd, git-bash, wsl:Ubuntu, zsh or bash. Empty, or a shell that is not installed, starts the first one detected. A remote host keeps its own default, which Select Default Profile... sets.',
  },
  [TERMINAL_FONT_SIZE_SETTING]: {
    type: 'integer',
    default: 13,
    minimum: 6,
    maximum: 32,
    scope: 'application',
    description: 'Font size of the desktop terminal, in pixels.',
  },
  [TERMINAL_SCROLLBACK_SETTING]: {
    type: 'integer',
    default: 1000,
    minimum: 0,
    maximum: 100000,
    scope: 'application',
    description: 'The number of lines the desktop terminal keeps above the screen.',
  },
  [REMOTE_TERMINAL_IDLE_DAYS_SETTING]: {
    type: 'integer',
    default: 30,
    minimum: 0,
    maximum: 3650,
    scope: 'application',
    description: 'A terminal on a remote host that no device has reattached for this many days ends on its own. 0 means never.',
  },
  [REMOTE_AUTO_FORWARD_PORTS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'When a program on a remote host starts listening, or a terminal there prints a local address, its port is forwarded to this computer. Off: detected ports are listed in Ports, and nothing is forwarded until you choose Forward.',
  },
  [MCP_REMOTE_AVAILABLE_SETTING]: {
    type: 'array',
    items: { type: 'string' },
    default: [],
    scope: 'application',
    description: 'The personal MCP servers (from ~/.damocles/mcp.json and the Claude Code, Codex and pi user files) that chats on remote hosts may use. They run on this computer; a remote host gets their names and tool and resource schemas, never their environment or headers.',
  },
  [FORGE_SHOW_AVATARS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Show GitHub and GitLab account pictures. Off: Damocles shows the account initial and fetches no picture, so no picture host (such as Gravatar) learns of it.',
  },
  [FORGE_AGENT_TOOLS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "The agent's GitHub and GitLab tools: CI pipelines and job logs, merge and pull requests, and issues of the chat's project, through your signed-in account. The agent loads them when it needs them, and only while an account exists. Writes ask you first, except in YOLO mode.",
  },
  [FORGE_CI_STATUS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "Show the CI chip by the branch in Source Control, its job list and the pipeline status in commit details, read through your GitHub or GitLab account. Off: Damocles reads no CI and polls nothing.",
  },
  [FORGE_BRANCH_PROTECTION_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: "Ask before a commit to a branch your GitHub or GitLab server protects, as the Protected branches setting does, and offer to push to a new branch when the server refuses a push to one. Damocles reads the server's rules through your signed-in account in the background and never makes a commit wait for them. Off: only Protected branches asks, and a refused push is not checked against the server's rules.",
  },
  [FORGE_CLONE_PROTOCOL_SETTING]: {
    type: 'string',
    enum: ['https', 'ssh'],
    enumDescriptions: ['Clone and publish over https with the account the repository was listed under or published as.', 'Clone and publish over ssh with your own ssh keys.'],
    default: 'https',
    scope: 'application',
    description: 'How Clone from Your Repositories and Publish reach the server: the address they give the new remote.',
  },
  [FORGE_AGENT_READ_ANY_REPOSITORY_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: "Let the agent's GitHub and GitLab read tools name any repository your account can see on the project's server. Off: they read only the project's own repositories. Writes always stay on the project's repositories.",
  },
  [REMOTE_AUTO_FORWARD_PORTS_FALLBACK_SETTING]: {
    type: 'integer',
    default: 20,
    minimum: 0,
    maximum: 65535,
    scope: 'application',
    description: 'After this many ports were forwarded automatically on one host, that host forwards only the ports its terminals and agent shells print. 0 means never.',
  },
  [REMOTE_CONTAINER_ENGINE_SETTING]: {
    type: 'string',
    enum: CONTAINER_ENGINES,
    enumDescriptions: ['Docker builds and runs dev containers.', 'Podman builds and runs dev containers, given to the devcontainer CLI as its --docker-path.'],
    default: 'docker',
    scope: 'application',
    description: 'The container engine a new dev container or attached container uses, on this computer or on the SSH host it runs on. A saved container keeps the engine it was made with.',
  },
  [REMOTE_SSH_PATH_SETTING]: {
    type: 'string',
    default: '',
    scope: 'application',
    description: "The SSH client Damocles runs to reach SSH hosts, as an absolute path to its ssh program; ssh-keygen and ssh-add come from the same folder. Empty: on Windows the first OpenSSH for Windows client on PATH or in System32\\OpenSSH, since an MSYS or Cygwin ssh such as Git Bash's cannot use the Windows ssh-agent; elsewhere the first ssh on PATH.",
  },
  [REMOTE_CLOSE_WITH_RUNNING_AGENTS_SETTING]: {
    type: 'string',
    enum: CLOSE_WITH_RUNNING_AGENTS,
    enumDescriptions: [
      'Ask whether the agents keep running on their hosts.',
      'The agents keep running on their hosts, and Damocles closes without asking.',
      'The agents stop, and Damocles closes without asking.',
    ],
    default: 'ask',
    scope: 'application',
    description: 'What happens to agents running on remote hosts when Damocles closes.',
  },
  [TERMINAL_CURSOR_STYLE_SETTING]: {
    type: 'string',
    enum: TERMINAL_CURSOR_STYLES,
    enumDescriptions: ['A block cursor.', 'An underline cursor.', 'A vertical bar cursor.'],
    default: 'block',
    scope: 'application',
    description: 'The shape of the desktop terminal cursor.',
  },
  [TERMINAL_FONT_FAMILY_SETTING]: {
    type: 'string',
    default: '',
    scope: 'application',
    description: 'The font family of the desktop terminal, as a CSS font-family list. Empty uses the app\'s monospace font.',
  },
  [TERMINAL_LINE_HEIGHT_SETTING]: {
    type: 'number',
    default: 1.2,
    minimum: 1,
    maximum: 2,
    scope: 'application',
    description: 'The line height of the desktop terminal, multiplied by its font size.',
  },
  [TERMINAL_CURSOR_BLINKING_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Whether the desktop terminal cursor blinks.',
  },
  [TERMINAL_MAC_OPTION_IS_META_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'On macOS, treat the Option key as the Meta key in the desktop terminal.',
  },
  [TERMINAL_MULTI_LINE_PASTE_WARNING_SETTING]: {
    type: 'string',
    enum: TERMINAL_MULTI_LINE_PASTE_WARNINGS,
    enumDescriptions: [
      'Ask before pasting more than one line, except when the shell has bracketed paste mode on or the only line break is a final one, which is dropped.',
      'Always ask before pasting text that contains a line break.',
      'Never ask.',
    ],
    default: 'auto',
    scope: 'application',
    description: 'Whether to ask before pasting several lines into the desktop terminal.',
  },
  [TERMINAL_SHELL_INTEGRATION_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Start PowerShell, bash, Git Bash, zsh and fish with Damocles\' shell integration script, which reports each command, its exit code and the working directory. Applies to terminals started afterwards.',
  },
  [TERMINAL_DECORATIONS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Show a mark beside each command in the desktop terminal with its exit code, when shell integration is active.',
  },
  [TERMINAL_CONFIRM_ON_KILL_SETTING]: {
    type: 'string',
    enum: TERMINAL_CONFIRM_ON_KILL_VALUES,
    enumDescriptions: [
      'Ask before killing a terminal that runs a command.',
      'Ask before killing any terminal whose shell is still running.',
      'Never ask.',
    ],
    default: 'running',
    scope: 'application',
    description: 'Whether to ask before killing desktop terminals: Kill, Kill All, closing a terminal\'s editor tab (Close, Close others, Close to the right, Close all), closing the window, removing a project and quitting.',
  },
  // Validated by terminal/user-profiles.ts, never by isDesktopSettingValue, so prefs:set cannot write it.
  [TERMINAL_PROFILES_SETTING]: {
    type: 'object',
    additionalProperties: {
      anyOf: [
        {
          type: 'object',
          properties: {
            path: {
              anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
              description: 'The executable of the shell: an absolute path, or a file name found on PATH. With a list, the first one that exists is used.',
            },
            args: { type: 'array', items: { type: 'string' }, description: 'Arguments passed to the shell, one per entry.' },
            icon: { type: 'string', enum: TERMINAL_CUSTOM_ICONS, description: 'The icon terminals of this profile show.' },
            color: { type: 'string', enum: TERMINAL_COLORS, description: 'The color of the icon terminals of this profile show.' },
          },
          required: ['path'],
          additionalProperties: false,
        },
        { type: 'null', description: 'Hides the detected profile of this name.' },
      ],
    },
    default: {},
    scope: 'application',
    description: 'Terminal profiles by name, read from the user settings file only. An entry adds a profile or replaces the detected one of the same name; null hides a detected profile. Settings › Terminal lists every entry Damocles refused and why.',
  },
  [FILES_EXCLUDE_SETTING]: {
    type: 'object',
    additionalProperties: { type: 'boolean' },
    default: DEFAULT_FILES_EXCLUDE,
    scope: 'application',
    description: 'Glob patterns of files and folders the Files section hides; Quick Open and Search skip them too. A pattern set to false is shown.',
  },
  [FILES_CONFIRM_DRAG_AND_DROP_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether Files asks to confirm moving a file or folder by drag and drop.',
  },
  [FILES_CONFIRM_PASTE_NATIVE_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether Files asks to confirm pasting files copied in the operating system\'s file manager.',
  },
  [SEARCH_EXCLUDE_SETTING]: {
    type: 'object',
    additionalProperties: { type: 'boolean' },
    default: DEFAULT_SEARCH_EXCLUDE,
    scope: 'application',
    description: 'Glob patterns of files and folders Search and Quick Open skip, on top of the Files exclude patterns. The Search toggle "Use Exclude Settings and Ignore Files" turns them off for one search. A pattern set to false is searched.',
  },
  [SEARCH_MODE_SETTING]: {
    type: 'string',
    enum: SEARCH_MODES,
    enumDescriptions: ['Search in the Search view.', 'Search in an existing search editor if present, otherwise in a new search editor.', 'Search in a new search editor.'],
    default: 'view',
    scope: 'application',
    description: 'Controls where new Find in Files and Find in Folder operations occur: either in the Search view, or in a search editor.',
  },
  [SEARCH_SMART_CASE_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Search case-insensitively if the pattern is all lowercase, otherwise, search case-sensitively.',
  },
  [SEARCH_ON_TYPE_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Search all files as you type.',
  },
  [SEARCH_ON_TYPE_DEBOUNCE_SETTING]: {
    type: 'integer',
    default: 300,
    minimum: 0,
    maximum: 10000,
    scope: 'application',
    description: 'When search on type is on, the time in milliseconds between a character being typed and the search starting.',
  },
  [SEARCH_SORT_ORDER_SETTING]: {
    type: 'string',
    enum: SEARCH_SORT_ORDERS,
    enumDescriptions: [
      'Results are sorted by folder and file names, in alphabetical order.',
      'Results are sorted by file names ignoring folder order, in alphabetical order.',
      'Results are sorted by file extensions, in alphabetical order.',
      'Results are sorted by file last modified date, in descending order.',
      'Results are sorted by count per file, in descending order.',
      'Results are sorted by count per file, in ascending order.',
    ],
    default: 'default',
    scope: 'application',
    description: 'Controls sorting order of search results.',
  },
  [SEARCH_COLLAPSE_RESULTS_SETTING]: {
    type: 'string',
    enum: SEARCH_COLLAPSE_RESULTS,
    enumDescriptions: ['Files with less than 10 results are expanded. Others are collapsed.', 'Every file is collapsed.', 'Every file is expanded.'],
    default: 'alwaysExpand',
    scope: 'application',
    description: 'Controls whether the search results will be collapsed or expanded.',
  },
  [SEARCH_SHOW_LINE_NUMBERS_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls whether to show line numbers for search results.',
  },
  [SEARCH_SEED_ON_FOCUS_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Update the search query to the editor\'s selected text when focusing the Search view.',
  },
  [SEARCH_SEED_WITH_NEAREST_WORD_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Enable seeding search from the word nearest the cursor when the active editor has no selection.',
  },
  [SEARCH_USE_REPLACE_PREVIEW_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to open Replace Preview when selecting or replacing a match.',
  },
  [SEARCH_FOLLOW_SYMLINKS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to follow symlinks while searching.',
  },
  [SEARCH_USE_IGNORE_FILES_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to use `.gitignore`, `.ignore` and `.rgignore` files when searching for files.',
  },
  [SEARCH_USE_GLOBAL_IGNORE_FILES_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to use your global gitignore file (for example, from `$HOME/.config/git/ignore`) when searching for files. Requires `damocles.desktop.search.useIgnoreFiles` to be enabled.',
  },
  [SEARCH_USE_PARENT_IGNORE_FILES_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to use `.gitignore`, `.ignore` and `.rgignore` files in parent directories when searching for files. Requires `damocles.desktop.search.useIgnoreFiles` to be enabled.',
  },
  [SEARCH_DEFAULT_VIEW_MODE_SETTING]: {
    type: 'string',
    enum: SEARCH_DEFAULT_VIEW_MODES,
    enumDescriptions: ['Shows search results as a tree.', 'Shows search results as a list.'],
    default: 'list',
    scope: 'application',
    description: 'Controls the default search result view mode.',
  },
  [SEARCH_ACTIONS_POSITION_SETTING]: {
    type: 'string',
    enum: SEARCH_ACTIONS_POSITIONS,
    enumDescriptions: [
      'Position the actions to the right when the Search view is narrow, and immediately after the content when the Search view is wide.',
      'Always position the actions to the right.',
    ],
    default: 'right',
    scope: 'application',
    description: 'Controls the positioning of the actions on rows in the Search view.',
  },
  [SEARCH_MAX_RESULTS_SETTING]: {
    type: 'integer',
    default: SEARCH_MAX_RESULTS,
    minimum: 1,
    maximum: SEARCH_MAX_RESULTS,
    scope: 'application',
    description: 'Controls the maximum number of search results, at most 20000.',
  },
  [SEARCH_EDITOR_DOUBLE_CLICK_SETTING]: {
    type: 'string',
    enum: SEARCH_EDITOR_DOUBLE_CLICK,
    enumDescriptions: [
      'Double-clicking selects the word under the cursor.',
      'Double-clicking opens the result in the editor.',
      'Double-clicking opens the result in the editor pane, showing the pane if it is hidden.',
    ],
    default: 'goToLocation',
    scope: 'application',
    description: 'Configure effect of double-clicking a result in a search editor.',
  },
  [SEARCH_EDITOR_REUSE_PRIOR_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'When enabled, new Search Editors will reuse the includes, excludes, and flags of the previously opened Search Editor.',
  },
  [SEARCH_EDITOR_CONTEXT_LINES_SETTING]: {
    type: 'integer',
    default: 1,
    minimum: 0,
    maximum: SEARCH_EDITOR_MAX_CONTEXT_LINES,
    scope: 'application',
    description: 'The default number of surrounding context lines to use when creating new Search Editors.',
  },
  [SEARCH_EDITOR_FOCUS_RESULTS_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'When a search is triggered, focus the Search Editor results instead of the Search Editor input.',
  },
  [GIT_UNTRACKED_CHANGES_SETTING]: {
    type: 'string',
    enum: GIT_UNTRACKED_CHANGES,
    enumDescriptions: ['All changes, tracked and untracked, appear together and behave equally.', 'Untracked changes appear separately in the Source Control view. They are also excluded from several actions.', 'Untracked changes are hidden and excluded from several actions.'],
    default: 'mixed',
    scope: 'application',
    description: 'Controls how untracked changes behave.',
  },
  [GIT_REPOSITORY_SCAN_MAX_DEPTH_SETTING]: {
    type: 'integer',
    default: 1,
    minimum: -1,
    maximum: 100,
    scope: 'application',
    description: 'Controls the depth used when scanning project folders for Git repositories. Can be set to -1 for no limit.',
  },
  [GIT_OPEN_REPOSITORY_IN_PARENT_FOLDERS_SETTING]: {
    type: 'string',
    enum: GIT_OPEN_REPOSITORY_IN_PARENT_FOLDERS,
    enumDescriptions: ['Always open a repository in parent folders of projects.', 'Never open a repository in parent folders of projects.', 'Prompt before opening a repository in parent folders of projects.'],
    default: 'prompt',
    scope: 'application',
    description: 'Control whether a repository in parent folders of projects should be opened.',
  },
  [GIT_INPUT_VALIDATION_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls whether to show commit message input validation diagnostics.',
  },
  [GIT_INPUT_VALIDATION_SUBJECT_LENGTH_SETTING]: {
    type: 'integer',
    default: 50,
    minimum: 1,
    maximum: 1000,
    scope: 'application',
    description: 'Controls the commit message subject length threshold for showing a warning.',
  },
  [GIT_INPUT_VALIDATION_LENGTH_SETTING]: {
    type: 'integer',
    default: 72,
    minimum: 1,
    maximum: 1000,
    scope: 'application',
    description: 'Controls the commit message length threshold for showing a warning.',
  },
  [GIT_ALLOW_NO_VERIFY_COMMIT_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls whether commits without running pre-commit and commit-msg hooks are allowed.',
  },
  [GIT_CONFIRM_NO_VERIFY_COMMIT_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to ask for confirmation before committing without verification.',
  },
  [GIT_CONFIRM_EMPTY_COMMITS_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Always confirm the creation of empty commits for the \'Git: Commit Empty\' command.',
  },
  [GIT_ENABLE_SMART_COMMIT_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Commit all changes when there are no staged changes.',
  },
  [GIT_SUGGEST_SMART_COMMIT_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Suggests to enable smart commit (commit all changes when there are no staged changes).',
  },
  [GIT_SMART_COMMIT_CHANGES_SETTING]: {
    type: 'string',
    enum: GIT_SMART_COMMIT_CHANGES,
    enumDescriptions: ['Automatically stage all changes.', 'Automatically stage tracked changes only.'],
    default: 'all',
    scope: 'application',
    description: 'Control which changes are automatically staged by Smart Commit.',
  },
  [GIT_POST_COMMIT_COMMAND_SETTING]: {
    type: 'string',
    enum: GIT_POST_COMMIT_COMMANDS,
    enumDescriptions: ['Don\'t run any command after a commit.', 'Run \'git push\' after a successful commit.', 'Run \'git pull\' and \'git push\' after a successful commit.'],
    default: 'none',
    scope: 'application',
    description: 'Run a git command after a successful commit.',
  },
  [GIT_BRANCH_PROTECTION_SETTING]: {
    type: 'array',
    items: { type: 'string' },
    default: [],
    scope: 'application',
    description: 'List of protected branches, as glob patterns. By default, a prompt is shown before changes are committed to a protected branch. The prompt can be controlled using the protected branch prompt setting.',
  },
  [GIT_BRANCH_PROTECTION_PROMPT_SETTING]: {
    type: 'string',
    enum: GIT_BRANCH_PROTECTION_PROMPTS,
    enumDescriptions: ['Always commit changes to the protected branch.', 'Always commit changes to a new branch.', 'Always prompt before changes are committed to a protected branch.'],
    default: 'alwaysPrompt',
    scope: 'application',
    description: 'Controls whether a prompt is being shown before changes are committed to a protected branch.',
  },
  [GIT_PROMPT_TO_SAVE_FILES_BEFORE_COMMIT_SETTING]: {
    type: 'string',
    enum: GIT_PROMPT_TO_SAVE_FILES_BEFORE_COMMIT,
    enumDescriptions: ['Check for any unsaved files.', 'Check only for unsaved staged files.', 'Disable this check.'],
    default: 'always',
    scope: 'application',
    description: 'Controls whether Git should check for unsaved files before committing.',
  },
  [GIT_ALWAYS_SIGN_OFF_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls the signoff flag for all commits.',
  },
  [GIT_ENABLE_COMMIT_SIGNING_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Enables commit signing with GPG, X.509, or SSH.',
  },
  [GIT_BRANCH_PREFIX_SETTING]: {
    type: 'string',
    default: '',
    scope: 'application',
    description: 'Prefix used when creating a new branch.',
  },
  [GIT_AUTOFETCH_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'When enabled, commits are automatically fetched from the default remote of the selected project\'s repositories.',
  },
  [GIT_AUTOFETCH_PERIOD_SETTING]: {
    type: 'integer',
    default: 180,
    minimum: 1,
    maximum: 86400,
    scope: 'application',
    description: 'Duration in seconds between each automatic git fetch, when autofetch is enabled.',
  },
  [GIT_ALLOW_FORCE_PUSH_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls whether force push (with lease) is enabled.',
  },
  [GIT_REBASE_WHEN_SYNC_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Force Git to use rebase when running the sync command.',
  },
  [GIT_FOLLOW_TAGS_WHEN_SYNC_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Push all annotated tags when running the sync command.',
  },
  [GIT_AUTO_STASH_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Stash any changes before pulling and restore them after successful pull.',
  },
  [GIT_PRUNE_ON_FETCH_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Prune when fetching.',
  },
  [GIT_CONFIRM_SYNC_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Confirm before synchronizing Git repositories.',
  },
  [GIT_DEFAULT_CLONE_DIRECTORY_SETTING]: {
    type: 'string',
    default: '',
    scope: 'application',
    description: 'The default location to clone a Git repository, where Clone opens its folder picker. When empty, the picker opens at the home folder.',
  },
  [GIT_OPEN_AFTER_CLONE_SETTING]: {
    type: 'string',
    enum: GIT_OPEN_AFTER_CLONE,
    enumDescriptions: ['Always add the clone as a project.', 'Always prompt for action.'],
    default: 'prompt',
    scope: 'application',
    description: 'Controls whether to add a repository as a project automatically after cloning.',
  },
  [GIT_PULL_BEFORE_CHECKOUT_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls whether a branch that does not have outgoing commits is fast-forwarded before it is checked out.',
  },
  [GIT_PROMPT_TO_SAVE_FILES_BEFORE_STASH_SETTING]: {
    type: 'string',
    enum: GIT_PROMPT_TO_SAVE_FILES_BEFORE_STASH,
    enumDescriptions: ['Check for any unsaved files.', 'Check only for unsaved staged files.', 'Disable this check.'],
    default: 'always',
    scope: 'application',
    description: 'Controls whether Git should check for unsaved files before stashing changes.',
  },
  // On by default, unlike VS Code, whose status bar shows blame; the desktop shell has none (D64).
  [GIT_BLAME_EDITOR_DECORATION_SETTING]: {
    type: 'boolean',
    default: true,
    scope: 'application',
    description: 'Controls whether to show blame information in the editor using editor decorations.',
  },
  [SIDEBAR_ALWAYS_SHOW_HEADER_ACTIONS_SETTING]: {
    type: 'boolean',
    default: false,
    scope: 'application',
    description: 'Controls the visibility of tool actions. A tool\'s actions may either be always visible, or only visible when its pane is focused or hovered over.',
  },
  [PROJECTS_VIEW_SETTING]: {
    type: 'string',
    enum: PROJECTS_VIEWS,
    enumDescriptions: ['Local and remote projects in one list.', 'One foldable group per host, This computer for local projects.'],
    default: 'grouped',
    scope: 'application',
    description: 'Controls how the project rail lists projects: in one list, or grouped by host.',
  },
  // Validated by main/tag-colors.ts, never by isDesktopSettingValue, so prefs:set cannot write it; the tag picker writes it.
  [CHATS_TAG_COLORS_SETTING]: {
    type: 'object',
    additionalProperties: {
      anyOf: [
        {
          type: 'string',
          enum: CHATS_TAG_TONES,
          enumDescriptions: ['Blue.', 'Green.', 'Amber.', 'Red.', 'Indigo.', 'Purple.', 'Gray.'],
          description: 'A palette color, which keeps its hue in every theme.',
        },
        { type: 'string', pattern: '^#[0-9a-f]{6}(?:0[1-9a-f]|[1-9a-f][0-9a-f])$', description: 'A custom color as #rrggbbaa in lowercase, above zero opacity.' },
      ],
    },
    default: {},
    scope: 'application',
    description: 'The color of each chat tag, by tag name, as the tag picker saves it. A tag without a valid entry gets a color from its name.',
  },
};

// Patterns of an object setting from a settings write; a glob is at most this long and there are at most this many.
const MAX_OBJECT_SETTING_KEYS = 500;
const MAX_OBJECT_SETTING_KEY_LENGTH = 1000;
// Characters of a string setting without an enum, such as a font family or a profile id.
const MAX_STRING_SETTING_LENGTH = 1000;
// Items of an array setting from a settings write, each a string of at most MAX_STRING_SETTING_LENGTH.
const MAX_ARRAY_SETTING_ITEMS = 500;

/** Whether `value` fits the declared type, range and enum of the desktop setting `key`; false for a key that is not declared. */
export function isDesktopSettingValue(key: string, value: unknown): boolean {
  if (!Object.hasOwn(DESKTOP_CONFIGURATION, key)) return false;
  const property = DESKTOP_CONFIGURATION[key]!;
  if (property.type === 'boolean') return typeof value === 'boolean';
  if (property.type === 'integer' || property.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value) || (property.type === 'integer' && !Number.isInteger(value))) return false;
    return value >= (property.minimum ?? -Infinity) && value <= (property.maximum ?? Infinity);
  }
  if (property.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const entries = Object.entries(value);
    const valueType = property.additionalProperties?.type;
    if (typeof valueType !== 'string') return false;
    return entries.length <= MAX_OBJECT_SETTING_KEYS && entries.every(([glob, flag]) => glob.length > 0 && glob.length <= MAX_OBJECT_SETTING_KEY_LENGTH && typeof flag === valueType);
  }
  if (property.type === 'array') {
    if (!Array.isArray(value) || value.length > MAX_ARRAY_SETTING_ITEMS || property.items?.type !== 'string') return false;
    return value.every((item) => typeof item === 'string' && item.length <= MAX_STRING_SETTING_LENGTH);
  }
  if (property.type !== 'string' || typeof value !== 'string') return false;
  return property.enum === undefined ? value.length <= MAX_STRING_SETTING_LENGTH : property.enum.includes(value);
}

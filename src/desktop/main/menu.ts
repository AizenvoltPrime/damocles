import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from 'electron';
import type { OpenFolder } from '../../platform/workspace-folders';
import type { ChatCommand } from '../../shared/types/messages';
import type { PdfCommand } from '../../shared/file-viewer-api';
import type { EditorCommand, EditorTabKind, NewChatInWorktreeRequest, SearchEditorCommand, SearchViewCommand, ShellState, WorktreeFinishAction, WorktreeFinishState } from '../preload/shell-channels';
import type { TerminalAction, TerminalStatus } from '../preload/terminal-channels';
import {
  acceleratorLabel,
  CLOSE_EDITOR_ACCELERATOR,
  EDITOR_MENU_ACCELERATORS,
  MOVE_TAB_LEFT_ACCELERATOR,
  MOVE_TAB_RIGHT_ACCELERATOR,
  splitTerminalAccelerator,
  FOCUS_NEXT_SEARCH_RESULT_ACCELERATOR,
  NEW_CHAT_ACCELERATOR,
  NEW_TERMINAL_ACCELERATOR,
  newChatInWorktreeAccelerator,
  OPEN_SETTINGS_ACCELERATOR,
  QUICK_OPEN_ACCELERATOR,
  SEARCH_AGAIN_ACCELERATOR,
  TOGGLE_QUERY_DETAILS_ACCELERATOR,
  TOGGLE_SIDEBAR_ACCELERATOR,
  TOGGLE_TERMINAL_ACCELERATOR,
} from './commands';
import { CHAT_FEATURE_IDS, commandTitle, desktopCommands, EDITOR_GIT_MENU_GROUPS, GIT_MENU_GROUPS, isEnabled, isHidden, keyFires, MENU_IDS, openChatForProjectId, resolveLabel, SEARCH_EDITOR_COMMAND_IDS, terminalPassKeys, type Command } from './commands';
import type { DesktopLocalizationService } from '../local-services/localization-service';
import type { ScmCommitVariant } from '../preload/scm-channels';
import type { ScmActiveFileOp, ScmMenuState, ScmPaletteRequest } from './scm/scm-host';
import type { ActiveEditorDocument } from './editor-pane';
import type { TerminalPassKeyTarget } from './terminal/terminal-service';

export {
  CLOSE_EDITOR_ACCELERATOR,
  MENU_IDS,
  NEW_CHAT_ACCELERATOR,
  NEW_TERMINAL_ACCELERATOR,
  OPEN_SETTINGS_ACCELERATOR,
  openChatForProjectId,
  QUICK_OPEN_ACCELERATOR,
  TOGGLE_SIDEBAR_ACCELERATOR,
  TOGGLE_TERMINAL_ACCELERATOR,
} from './commands';

/** The shortcuts the shell labels, as the platform writes them. */
export function shellShortcutLabels(platform: NodeJS.Platform = process.platform): ShellState['shortcuts'] {
  const search = {
    searchAgain: acceleratorLabel(SEARCH_AGAIN_ACCELERATOR, platform),
    toggleQueryDetails: acceleratorLabel(TOGGLE_QUERY_DETAILS_ACCELERATOR, platform),
    focusNextSearchResult: acceleratorLabel(FOCUS_NEXT_SEARCH_RESULT_ACCELERATOR, platform),
  };
  const editorMenu = Object.fromEntries(Object.entries(EDITOR_MENU_ACCELERATORS).map(([item, accelerator]) => [item, acceleratorLabel(accelerator, platform)])) as ShellState['shortcuts']['editorMenu'];
  const splitTerminal = acceleratorLabel(splitTerminalAccelerator(platform), platform);
  return {
    newChat: acceleratorLabel(NEW_CHAT_ACCELERATOR, platform),
    newChatInWorktree: acceleratorLabel(newChatInWorktreeAccelerator(platform), platform),
    toggleSidebar: acceleratorLabel(TOGGLE_SIDEBAR_ACCELERATOR, platform),
    settings: acceleratorLabel(OPEN_SETTINGS_ACCELERATOR, platform),
    quickOpen: acceleratorLabel(QUICK_OPEN_ACCELERATOR, platform),
    toggleTerminal: acceleratorLabel(TOGGLE_TERMINAL_ACCELERATOR, platform),
    newTerminal: acceleratorLabel(NEW_TERMINAL_ACCELERATOR, platform),
    splitTerminal,
    closeEditor: acceleratorLabel(CLOSE_EDITOR_ACCELERATOR, platform),
    moveTabLeft: acceleratorLabel(MOVE_TAB_LEFT_ACCELERATOR, platform),
    moveTabRight: acceleratorLabel(MOVE_TAB_RIGHT_ACCELERATOR, platform),
    ...search,
    editorMenu,
  };
}

// The part holding keyboard focus, F6's stops: the shell's sidebar and editor (its page tabs' views included), the selected chat
// the terminal (while it shows a terminal) and the desktop popups' window.
export type FocusPart = 'sidebar' | 'editor' | 'terminal' | 'chat' | 'toasts' | 'keepChanges';

// What the context-bound items act on: a selected chat, the browser feature, a page tab as the active editor tab and the
// part holding keyboard focus (undefined while the window has none, or the title bar has it), and whether the update
// state takes a check (packaged, and not checking, downloading or holding an update). The commands' context (AD11).
export interface MenuState {
  readonly chat: boolean;
  // the selected chat runs in a core; false for an offline transcript, whose core view refuses every request
  readonly liveChat: boolean;
  // damocles.desktop.artifacts.enabled
  readonly artifacts: boolean;
  // the editor pane has an active tab
  readonly editor: boolean;
  readonly browser: boolean;
  readonly page: boolean;
  readonly focus: FocusPart | undefined;
  readonly updateCheck: boolean;
  // a terminal can start (TerminalService.canCreate)
  readonly terminalCreate: boolean;
  // the command target's status (TerminalService.commandTarget, VS Code's activeInstance); undefined without a terminal
  readonly terminal: TerminalStatus | undefined;
  // the command target is in the editor, where the panel's group commands do not apply
  readonly terminalEditor: boolean;
  // the command target is a task terminal, which stays in the panel and alone in its group
  readonly terminalTask: boolean;
  // the command target's group has more than one pane (VS Code's splitTerminalActive)
  readonly terminalSplit: boolean;
  // the command target's group has room and another panel terminal is outside it (Join Terminals...)
  readonly terminalJoin: boolean;
  // an xterm's own input has keyboard focus (VS Code's terminalFocus), in the terminal pane or an editor tab; focus is that part
  readonly terminalInput: boolean;
  readonly search: SearchMenuState;
  // source control for the selected project: its open repositories and the selected one's operation in progress (scm-host.ts)
  readonly scm: ScmMenuState;
  // the active editor tab's kind; undefined without one
  readonly editorKind: EditorTabKind | undefined;
  // the active tab is a PDF tab that takes Print: its PDF allows printing and no copy of it is being saved
  readonly pdfPrint: boolean;
  // the active tab is a PDF tab that takes Save a copy, as its toolbar's button: shown, no copy or print running, original not lost
  readonly pdfSaveCopy: boolean;
  // the text document the active editor tab edits (EditorPane.activeDocument); undefined for a tab that edits none, such as a
  // preview, a page or a terminal
  readonly editorDocument: ActiveEditorDocument | undefined;
  // the active tab as source control sees it: a code tab of a file in an open repository, or a diff tab of a working tree or
  // index change (ShellEditorTab.git, diff.git); null otherwise
  readonly editorGit: 'file' | 'workingTreeDiff' | 'indexDiff' | null;
  // the selected chat changed files (D60's set is not empty), from core's chatChanges
  readonly selectedChatHasChanges: boolean;
  // the selected chat is a design chat with a finished version (its catalog row's design.finishedVersion), which Export Design… exports
  readonly finishedDesign: boolean;
  // the selected chat's live worktree (D33); undefined for a chat without one
  readonly worktree: { readonly finish: WorktreeFinishState; readonly baseBranch?: string } | undefined;
  // the selected chat's Hand off state (D61); undefined until core sent it one
  readonly handOff: { readonly canHandOff: boolean; readonly place: 'project' | 'worktree' } | undefined;
  // New Chat in This Worktree's target: the selected chat works in its live chat worktree of a trusted project; undefined otherwise
  readonly newChatInWorktree: NewChatInWorktreeRequest | undefined;
  // the selected project is on a remote host that is connected
  readonly remoteHostConnected: boolean;
  // at least one SSH host is saved
  readonly remoteHostSaved: boolean;
  // the active editor tab is a browser page showing an https address
  readonly clientCertificateSite: boolean;
  // the selected project is a local one whose folder is missing or unavailable, with no move of it under way
  readonly locatableProject: boolean;
}

// Search's part of the context: what main's search service and editor pane hold, never what a renderer reports.
// The Search view's and the Search Editors' commands besides Find and Replace in Files, in the Edit menu's Search submenu.
const SEARCH_MENU_IDS: readonly string[] = [
  MENU_IDS.newSearchEditor,
  MENU_IDS.openSearchEditor,
  MENU_IDS.openNewSearchEditor,
  MENU_IDS.openResultsInEditor,
  MENU_IDS.focusNextSearchResult,
  MENU_IDS.focusPreviousSearchResult,
  MENU_IDS.toggleQueryDetails,
  MENU_IDS.cancelSearch,
  MENU_IDS.refreshSearch,
  MENU_IDS.clearSearchResults,
  MENU_IDS.collapseSearchResults,
  MENU_IDS.expandSearchResults,
  MENU_IDS.viewAsTree,
  MENU_IDS.viewAsList,
  MENU_IDS.clearSearchHistory,
  MENU_IDS.toggleSearchOnType,
];

export interface SearchMenuState {
  // the active editor tab is a Search Editor
  readonly editorActive: boolean;
  // the Search view has a search, has results, and its ripgrep still runs
  readonly viewHasSearch: boolean;
  readonly viewHasResults: boolean;
  readonly viewRunning: boolean;
  // the sidebar shows with its Search section open
  readonly viewVisible: boolean;
}

export interface MenuActions {
  addProject(): void;
  // Locate… on the selected project
  locateProject(): void;
  newChat(): void;
  openChat(): void;
  openChatForProject(fsPath: string): void;
  newSession(): void;
  cancelSession(): void;
  quickOpen(): void;
  // the command palette: the quickOpen overlay in commands mode
  showCommands(): void;
  // Find in Files, or Replace in Files with replace set: the sidebar's Search section
  searchInFiles(replace: boolean): void;
  // the active editor tab's Save, Save As and Close
  saveEditor(): void;
  saveEditorAs(): void;
  // Format Document on the active editor tab, without saving
  formatDocument(): void;
  closeEditor(): void;
  // 1 activates the next editor tab, -1 the previous one
  cycleEditor(delta: 1 | -1): void;
  // 1 moves the active editor tab one place right, -1 one place left
  moveEditorTab(delta: 1 | -1): void;
  toggleEditor(): void;
  // byKeyboard: Ctrl+`, which focuses a shown terminal that lacks focus (VS Code's toggle); a click shows or hides the pane
  toggleTerminal(byKeyboard: boolean): void;
  // the new-terminal quick pick
  newTerminal(): void;
  // the command target (MenuState.terminal)
  killTerminal(): void;
  restartTerminal(): void;
  killAllTerminals(): void;
  // 1 focuses the active pane of the group after the active one in the list, -1 the one before, wrapping
  focusRelativeTerminal(delta: 1 | -1): void;
  // the command target: a new pane right of it, which takes focus; or it leaves its split group for a group of its own
  splitTerminal(): void;
  unsplitTerminal(): void;
  // the multi-select pick of the terminals that join the command target's group
  joinTerminals(): void;
  // 1 focuses the next pane of the command target's group, -1 the previous one, wrapping
  focusTerminalPane(delta: 1 | -1): void;
  // the command target's pane edge moves by VS Code's step, which the shell measures
  resizeTerminalPane(direction: 'left' | 'right'): void;
  // the command target: its inline rename in the shell, or the icon or color quick pick
  renameTerminal(): void;
  changeTerminalIcon(): void;
  changeTerminalColor(): void;
  // the command target leaves the panel for an editor tab, or its editor tab for a new group at the end of the panel
  moveTerminalToEditor(): void;
  moveTerminalToPanel(): void;
  // the default profile quick pick: this computer's written to damocles.desktop.terminal.defaultProfile, a remote host's to its
  // host record
  selectDefaultTerminalProfile(): void;
  // a buffer command the shell carries out on the command target, which takes keyboard focus
  runTerminalAction(action: TerminalAction): void;
  // Edit › Paste (matchStyle: macOS Paste and Match Style): through main into a terminal with keyboard focus, else native
  paste(matchStyle: boolean): void;
  toggleSidebar(): void;
  // both preferred looks back to the built-in Damocles theme
  resetTheme(): void;
  // damocles.desktop.themes.showWallpapers off, or on again
  toggleWallpapers(): void;
  // the shown look's next wallpaper set
  nextWallpaper(): void;
  // reverses the newest theme change in the history
  undoThemeChange(): void;
  // relaunches with --damocles-safe-theme
  restartWithDamoclesTheme(): void;
  openSettings(): void;
  // 1 selects the next chat of the selected project's list, -1 the previous one
  selectRelativeChat(delta: 1 | -1): void;
  // Ctrl+Tab and Ctrl+Shift+Tab: the next or previous editor while the editor holds focus, else the next or previous chat
  relativeByKeyboard(delta: 1 | -1): void;
  // 1 moves keyboard focus to the next part (sidebar, editor, chat, the desktop popups), -1 to the previous one
  focusPart(delta: 1 | -1): void;
  togglePromptNavigator(): void;
  // a chat feature in the selected chat (runChatCommand)
  runChatCommand(command: ChatCommand): void;
  // a blank page in the selected chat, as an editor tab whose address field takes focus
  newBrowserPage(): void;
  toggleBrowserDevTools(): void;
  // the certificate local chats' Chrome sends the active page's site, for the rest of the app session
  chooseClientCertificate(): void;
  showLog(): void;
  // a new engine replaces the running or halted one, its crash count cleared
  restartEngine(): void;
  // present only in a dev or e2e run with the loopback daemon enabled
  readonly loopback?: { openFolder(): void; showLog(): void };
  readonly remote: { connectToHost(): void; disconnectHost(): void; openFolderOnHost(): void; forwardPort(): void };
  // the damocles command on PATH: present only in a packaged app on Windows (add, remove) and macOS (install, uninstall)
  readonly cliCommand?: { install(): void; uninstall(): void };
  // Settings › About
  about(): void;
  // Settings › About with the running version expanded in What's new
  releaseNotes(): void;
  checkForUpdates(): void;
  // a command the Search view or the focused Search Editor carries out
  searchViewCommand(command: SearchViewCommand): void;
  searchEditorCommand(command: SearchEditorCommand): void;
  cancelSearch(): void;
  clearSearchHistory(): void;
  toggleSearchOnType(): void;
  newSearchEditor(): void;
  // Open Search Editor: the most recent Search Editor, else a new one (VS Code's location 'reuse')
  openSearchEditor(): void;
  // Open Results in Editor: the Search view's results in a new Search Editor
  openResultsInEditor(): void;
  // a source control command on the selected project or its selected repository
  scmRun(request: ScmPaletteRequest): void;
  // a source control command on the active editor's file
  scmActiveFile(op: ScmActiveFileOp): void;
  // a commit command: the shell commits its draft for the selected repository with the variant
  scmCommit(variant: ScmCommitVariant): void;
  // Source Control: Choose Account...: the shell opens the selected repository's account chip menu
  forgeChooseAccount(): void;
  // Source Control: Show Pipeline: the shell opens the selected repository's CI job list
  forgeShowPipeline(): void;
  // Settings: Git Hosting Accounts
  forgeOpenAccounts(): void;
  // Artifacts: Open Gallery: the gallery tab of the selected chat's project
  openArtifactGallery(): void;
  // Artifacts: Import Bundle…: a .damocles-artifact file from the Open dialog into the selected chat, else a picked one
  importArtifactBundle(): void;
  // Design: Export Design…: the export dialog of the selected design chat's design
  exportDesign(): void;
  // Git: Open Commit on Server: the selected repository's HEAD on its Git hosting server
  forgeOpenCommitOnServer(): void;
  // Git: Clone from Your Repositories...: the clone picker
  cloneFromAccount(): void;
  // an editor-scoped command the shell runs on the active tab (a Monaco keybinding's palette entry)
  editorCommand(command: EditorCommand): void;
  // a zoom of the active PDF tab's view
  pdfCommand(command: Extract<PdfCommand, { kind: 'zoom' }>): void;
  // the active PDF tab's find bar, with keyboard focus in its field
  pdfFind(): void;
  // Save a copy of the active PDF tab (its Save As)
  savePdfCopy(): void;
  // Print the active PDF tab, or bring its open print dialog forward
  printPdf(): void;
  // Git: Toggle Inline Blame: flips damocles.desktop.git.blame.editorDecoration.enabled in user settings
  toggleInlineBlame(): void;
  // Chat: Review Changes: the selected chat's review tab, Whole chat
  reviewChatChanges(): void;
  handOff(to: 'worktree' | 'project'): void;
  // Chat: New Chat in This Worktree; no target: the selected chat's worktree
  newChatInWorktree(target?: NewChatInWorktreeRequest): void;
  worktreeFinish(action: WorktreeFinishAction): void;
}

type MenuClick = NonNullable<MenuItemConstructorOptions['click']>;

// The installed menu's items by id with their commands and labels, the commands it left out as hidden, and the state its
// clicks run in, kept current by updateMenuState, which rebuilds the menu from installedBuild when a label or hidden changes.
let installedCommands: readonly Command[] = [];
let installedHidden = '';
let installedItems: ReadonlyArray<readonly [string, Command, string]> = [];
let installedBuild: { readonly projects: readonly OpenFolder[]; readonly actions: MenuActions; readonly l10n: DesktopLocalizationService; readonly platform: NodeJS.Platform } | undefined;
let currentState: MenuState | undefined;

const itemLabel = (command: Command, state: MenuState, l10n: DesktopLocalizationService): string => resolveLabel(command.menuLabel ?? commandTitle(command, state), l10n);
const hiddenIds = (commands: readonly Command[], state: MenuState): string => commands.filter((command) => isHidden(command, state)).map((command) => command.id).join('\n');

/** Builds and installs the application menu from the command registry; the context-bound items start enabled for state. */
export function installApplicationMenu(
  projects: readonly OpenFolder[],
  actions: MenuActions,
  l10n: DesktopLocalizationService,
  state: MenuState,
  platform: NodeJS.Platform = process.platform,
): void {
  const mac = platform === 'darwin';
  const commands = desktopCommands(projects, actions, platform);
  installedCommands = commands;
  installedHidden = hiddenIds(commands, state);
  installedBuild = { projects, actions, l10n, platform };
  currentState = state;
  const byId = new Map(commands.map((command) => [command.id, command]));
  const items: Array<readonly [string, Command, string]> = [];
  // An item enables by its precondition; its accelerator runs it only where the key's when clause holds (keyFires).
  const runFrom = (command: Command): MenuClick => (_item, _window, event) => {
    const context = currentState ?? state;
    if (event?.triggeredByAccelerator !== true) command.run(context, 'menu');
    else if (keyFires(command, context)) command.run(context, 'accelerator');
  };
  const item = (id: string): MenuItemConstructorOptions => {
    const command = byId.get(id)!;
    const label = itemLabel(command, state, l10n);
    items.push([id, command, label]);
    return {
      id,
      label,
      ...(command.sublabel !== undefined ? { sublabel: command.sublabel } : {}),
      ...(command.accelerator !== undefined ? { accelerator: command.accelerator } : {}),
      ...(command.registerAccelerator === false ? { registerAccelerator: false } : {}),
      enabled: isEnabled(command, state),
      click: runFrom(command),
    };
  };
  // Hidden items carry the alternate accelerators; Windows and Linux honour a hidden item's accelerator, macOS only with this flag.
  const alternate = (id: string, accelerator: string, commandId: string): MenuItemConstructorOptions => {
    const command = byId.get(commandId)!;
    items.push([id, command, id]);
    return { id, label: id, accelerator, visible: false, acceleratorWorksWhenHidden: true, enabled: isEnabled(command, state), click: runFrom(command) };
  };

  const projectItems: MenuItemConstructorOptions[] = projects.length > 0
    ? projects.map((project) => item(openChatForProjectId(project.fsPath)))
    : [{ id: `${MENU_IDS.openChatForProjectMenu}:none`, label: l10n.t('No projects yet'), enabled: false }];

  // macOS keeps Settings in the app menu, Windows and Linux in File, each with the platform's Ctrl+, / Cmd+,.
  const settingsItem = item(MENU_IDS.openSettings);
  const fileMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.file',
    label: l10n.t('File'),
    submenu: [
      item(MENU_IDS.newChat),
      item(MENU_IDS.chatNewInWorktree),
      item(MENU_IDS.openChat),
      { id: MENU_IDS.openChatForProjectMenu, label: l10n.t('Open Chat in Project'), submenu: projectItems },
      item(MENU_IDS.quickOpen),
      { type: 'separator' },
      item(MENU_IDS.save),
      item(MENU_IDS.saveAs),
      item(MENU_IDS.pdfPrint),
      { type: 'separator' },
      item(MENU_IDS.addProject),
      item(MENU_IDS.locateProject),
      item(MENU_IDS.connectToHost),
      item(MENU_IDS.openFolderOnHost),
      item(MENU_IDS.disconnectHost),
      item(MENU_IDS.forwardPort),
      ...(actions.loopback ? [item(MENU_IDS.openFolderThroughLocalDaemon), item(MENU_IDS.showLocalDaemonLog)] : []),
      { type: 'separator' },
      // the Git hosting accounts the selected project uses
      item(MENU_IDS.forgeChooseAccount),
      item(MENU_IDS.forgeShowPipeline),
      item(MENU_IDS.forgeOpenAccounts),
      item(MENU_IDS.forgeCloneFromAccount),
      { type: 'separator' },
      ...(mac ? [] : [settingsItem, { type: 'separator' as const }]),
      item(MENU_IDS.closeEditor),
      ...(mac ? [] : [{ type: 'separator' as const }, { id: 'damocles.quit', role: 'quit' as const, label: l10n.t('Quit') }]),
    ],
  };
  const chatMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.chat',
    label: l10n.t('Chat'),
    submenu: [
      item(MENU_IDS.newSession),
      item(MENU_IDS.cancelSession),
      { type: 'separator' },
      ...CHAT_FEATURE_IDS.map(item),
      item(MENU_IDS.chatReviewChanges),
      item(MENU_IDS.chatHandOffToWorktree),
      item(MENU_IDS.chatHandOffToProjectFolder),
      {
        id: 'damocles.menu.worktree',
        label: l10n.t('Worktree'),
        submenu: [item(MENU_IDS.worktreeApply), item(MENU_IDS.worktreeMerge), item(MENU_IDS.worktreeUpdate), item(MENU_IDS.worktreePushBranch), { type: 'separator' }, item(MENU_IDS.worktreeDelete)],
      },
      { type: 'separator' },
      item(MENU_IDS.togglePromptNavigator),
      item(MENU_IDS.openArtifactGallery),
      item(MENU_IDS.importArtifactBundle),
      item(MENU_IDS.exportDesign),
      { type: 'separator' },
      item(MENU_IDS.showLog),
      item(MENU_IDS.restartEngine),
    ],
  };
  const viewMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.view',
    label: l10n.t('View'),
    submenu: [
      item(MENU_IDS.showCommands),
      { type: 'separator' },
      item(MENU_IDS.toggleSidebar),
      item(MENU_IDS.toggleEditor),
      item(MENU_IDS.toggleTerminal),
      item(MENU_IDS.newTerminal),
      item(MENU_IDS.killTerminal),
      item(MENU_IDS.restartTerminal),
      {
        id: 'damocles.menu.terminal',
        label: l10n.t('Terminal'),
        submenu: [
          item(MENU_IDS.newTerminalWithProfile),
          item(MENU_IDS.selectDefaultTerminalProfile),
          { type: 'separator' },
          item(MENU_IDS.renameTerminal),
          item(MENU_IDS.changeTerminalIcon),
          item(MENU_IDS.changeTerminalColor),
          { type: 'separator' },
          item(MENU_IDS.focusNextTerminal),
          item(MENU_IDS.focusPreviousTerminal),
          item(MENU_IDS.killAllTerminals),
          { type: 'separator' },
          item(MENU_IDS.splitTerminal),
          item(MENU_IDS.unsplitTerminal),
          item(MENU_IDS.joinTerminals),
          item(MENU_IDS.moveTerminalToEditor),
          item(MENU_IDS.moveTerminalToPanel),
          item(MENU_IDS.focusPreviousTerminalPane),
          item(MENU_IDS.focusNextTerminalPane),
          item(MENU_IDS.resizeTerminalPaneLeft),
          item(MENU_IDS.resizeTerminalPaneRight),
          { type: 'separator' },
          item(MENU_IDS.copyLastTerminalCommand),
          item(MENU_IDS.copyLastTerminalCommandOutput),
          item(MENU_IDS.addTerminalToChat),
          item(MENU_IDS.scrollToPreviousTerminalCommand),
          item(MENU_IDS.scrollToNextTerminalCommand),
        ],
      },
      {
        id: 'damocles.menu.sourceControl',
        label: l10n.t('Source Control'),
        submenu: GIT_MENU_GROUPS.map((group) => group.filter((id) => !isHidden(byId.get(id)!, state))).filter((group) => group.length > 0)
          .flatMap((group, index) => [...(index === 0 ? [] : [{ type: 'separator' as const }]), ...group.map(item)]),
      },
      { id: 'damocles.menu.pdf', label: l10n.t('PDF'), submenu: [item(MENU_IDS.pdfFitWidth), item(MENU_IDS.pdfZoomIn), item(MENU_IDS.pdfZoomOut)] },
      { type: 'separator' },
      // Electron registers one item per accelerator, so the chat items own Ctrl+Tab and route it by focus, as VS Code's when clauses do.
      item(MENU_IDS.nextChat),
      item(MENU_IDS.previousChat),
      alternate(`${MENU_IDS.nextChat}.pageDown`, 'CmdOrCtrl+PageDown', MENU_IDS.nextChat),
      alternate(`${MENU_IDS.previousChat}.pageUp`, 'CmdOrCtrl+PageUp', MENU_IDS.previousChat),
      ...(mac ? [alternate(`${MENU_IDS.nextChat}.ctrlTab`, 'Ctrl+Tab', MENU_IDS.nextChat), alternate(`${MENU_IDS.previousChat}.ctrlShiftTab`, 'Ctrl+Shift+Tab', MENU_IDS.previousChat)] : []),
      // Shown with Ctrl+Tab, which the chat items register and route here while the editor holds focus.
      item(MENU_IDS.nextEditor),
      item(MENU_IDS.previousEditor),
      item(MENU_IDS.moveEditorLeft),
      item(MENU_IDS.moveEditorRight),
      item(MENU_IDS.focusNextPart),
      item(MENU_IDS.focusPreviousPart),
      { type: 'separator' },
      item(MENU_IDS.newBrowserPage),
      item(MENU_IDS.toggleBrowserDevTools),
      item(MENU_IDS.chooseClientCertificate),
      { type: 'separator' },
      item(MENU_IDS.resetTheme),
      item(MENU_IDS.toggleWallpapers),
      item(MENU_IDS.nextWallpaper),
      item(MENU_IDS.undoThemeChange),
    ],
  };
  const t = (label: string): string => l10n.t(label);
  // macOS keeps them in the app menu, Windows and Linux in Help.
  const aboutItems: MenuItemConstructorOptions[] = [item(MENU_IDS.about), item(MENU_IDS.releaseNotes), item(MENU_IDS.checkForUpdates)];
  // the damocles command on PATH beside them, where its commands exist (a packaged app on Windows or macOS)
  const cliItems: MenuItemConstructorOptions[] = byId.has(MENU_IDS.installCliCommand)
    ? [{ type: 'separator' }, item(MENU_IDS.installCliCommand), item(MENU_IDS.uninstallCliCommand)]
    : [];
  const appMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.app',
    role: 'appMenu',
    submenu: [
      ...aboutItems,
      ...cliItems,
      { type: 'separator' },
      settingsItem,
      { type: 'separator' },
      { role: 'services', label: t('Services') },
      { type: 'separator' },
      { role: 'hide', label: t('Hide Damocles') },
      { role: 'hideOthers', label: t('Hide Others') },
      { role: 'unhide', label: t('Show All') },
      { type: 'separator' },
      { role: 'quit', label: t('Quit Damocles') },
    ],
  };
  // macOS needs the Edit menu for copy, paste and select all to work inside any renderer; roles supply the accelerators.
  const editMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.edit',
    role: 'editMenu',
    label: t('Edit'),
    submenu: [
      { role: 'undo', label: t('Undo') },
      { role: 'redo', label: t('Redo') },
      { type: 'separator' },
      { role: 'cut', label: t('Cut') },
      { role: 'copy', label: t('Copy') },
      // Not the paste roles: they hand the clipboard to the focused page, and a terminal pastes through main instead.
      { id: 'damocles.edit.paste', label: t('Paste'), accelerator: 'CmdOrCtrl+V', click: () => actions.paste(false) },
      ...(mac ? [{ id: 'damocles.edit.pasteAndMatchStyle', label: t('Paste and Match Style'), accelerator: 'Cmd+Alt+Shift+V', click: () => actions.paste(true) }] : []),
      { role: 'delete', label: t('Delete') },
      { type: 'separator' },
      { role: 'selectAll', label: t('Select All') },
      { type: 'separator' },
      item(MENU_IDS.formatDocument),
      item(MENU_IDS.pdfFind),
      { type: 'separator' },
      // Monaco keybindings run these in the editor; their chords are palette hints only, so the items carry no accelerator
      ...EDITOR_GIT_MENU_GROUPS[0]!.map(item),
      { id: 'damocles.menu.mergeConflict', label: t('Merge Conflict'), submenu: EDITOR_GIT_MENU_GROUPS.slice(1).flat().map(item) },
      { type: 'separator' },
      item(MENU_IDS.findInFiles),
      item(MENU_IDS.replaceInFiles),
      // Every registry command has a menu item (AD11); VS Code keeps these in the Search view's toolbar and key bindings.
      { id: 'damocles.menu.search', label: t('Search'), submenu: SEARCH_MENU_IDS.map(item) },
      { id: 'damocles.menu.searchEditor', label: t('Search Editor'), submenu: SEARCH_EDITOR_COMMAND_IDS.map(item) },
    ],
  };
  const windowMenu: MenuItemConstructorOptions = {
    id: 'damocles.menu.window',
    role: 'windowMenu',
    label: t('Window'),
    submenu: mac
      ? [{ role: 'minimize', label: t('Minimize') }, { role: 'zoom', label: t('Zoom') }, { type: 'separator' }, { role: 'front', label: t('Bring All to Front') }]
      // No close role here: its CmdOrCtrl+W would compete with Close Editor.
      : [{ role: 'minimize', label: t('Minimize') }],
  };
  const restartItems: MenuItemConstructorOptions[] = [{ type: 'separator' }, item(MENU_IDS.restartWithDamoclesTheme)];
  const helpMenu: MenuItemConstructorOptions = { id: 'damocles.menu.help', label: t('Help'), submenu: mac ? [item(MENU_IDS.restartWithDamoclesTheme)] : [...aboutItems, ...cliItems, ...restartItems] };
  const template: MenuItemConstructorOptions[] = mac
    ? [appMenu, fileMenu, editMenu, viewMenu, chatMenu, windowMenu, helpMenu]
    : [fileMenu, editMenu, viewMenu, chatMenu, windowMenu, helpMenu];
  installedItems = items;
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/** The installed skip list's accelerators, which TerminalState.passKeys carries to the shell. */
export function installedTerminalPassKeys(target: TerminalPassKeyTarget): string[] {
  return currentState ? terminalPassKeys(installedCommands, { ...currentState, terminalSplit: target.split, terminalEditor: target.editor }) : [];
}

/** Pops the application menu up at a point of the window (DIP), for the title bar logo where the menu bar is hidden. */
export function popupApplicationMenu(window: BrowserWindow, anchor: { readonly x: number; readonly y: number }): void {
  Menu.getApplicationMenu()?.popup({ window, x: anchor.x, y: anchor.y });
}

// The state each accelerator is resolved in, and the items' preconditions; keyboard focus never disables an item. Electron
// documents enabled, visible and checked as changeable on a built item but not label, so a changed title rebuilds the menu,
// as does a command hidden or shown, whose group may leave the menu with its separator.
export function updateMenuState(state: MenuState): void {
  const build = installedBuild;
  const changed = (l10n: DesktopLocalizationService): boolean =>
    installedItems.some(([id, command, label]) => id === command.id && itemLabel(command, state, l10n) !== label) || hiddenIds(installedCommands, state) !== installedHidden;
  if (build && changed(build.l10n)) {
    installApplicationMenu(build.projects, build.actions, build.l10n, state, build.platform);
    return;
  }
  currentState = state;
  const menu = Menu.getApplicationMenu();
  for (const [id, command] of installedItems) {
    const menuItem = menu?.getMenuItemById(id);
    if (menuItem) menuItem.enabled = isEnabled(command, state);
  }
}

export const window = {
  createOutputChannel: () => ({
    appendLine: () => {},
    show: () => {},
    dispose: () => {},
  }),
  showInformationMessage: () => Promise.resolve(undefined),
  showErrorMessage: () => Promise.resolve(undefined),
  // runs the task at once with a progress that reports nowhere, as a notification VS Code shows
  withProgress: <T>(_options: unknown, task: (progress: { report: (value: unknown) => void }) => Promise<T>): Promise<T> => task({ report: () => {} }),
  showWarningMessage: () => Promise.resolve(undefined),
  showTextDocument: () => Promise.resolve(undefined),
  createStatusBarItem: () => ({
    text: '',
    tooltip: '',
    command: '',
    show: () => {},
    hide: () => {},
    dispose: () => {},
  }),
  registerTreeDataProvider: () => ({ dispose: () => {} }),
  createTreeView: (id: string, options: { treeDataProvider: unknown }) => ({
    id,
    treeDataProvider: options.treeDataProvider,
    description: undefined as string | undefined,
    dispose: () => {},
  }),
  createQuickPick: () => ({
    placeholder: '',
    matchOnDescription: false,
    items: [],
    selectedItems: [],
    onDidChangeValue: () => ({ dispose: () => {} }),
    onDidAccept: () => ({ dispose: () => {} }),
    onDidHide: () => ({ dispose: () => {} }),
    show: () => {},
    dispose: () => {},
  }),
  createTextEditorDecorationType: () => ({ dispose: () => {} }),
  onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
  onDidChangeVisibleTextEditors: () => ({ dispose: () => {} }),
  onDidChangeTextEditorSelection: () => ({ dispose: () => {} }),
  showInputBox: () => Promise.resolve(undefined),
  showQuickPick: () => Promise.resolve(undefined),
  showOpenDialog: () => Promise.resolve(undefined),
  tabGroups: {
    all: [] as unknown[],
    onDidChangeTabs: () => ({ dispose: () => {} }),
    close: () => Promise.resolve(true),
  },
  visibleTextEditors: [],
  activeTextEditor: undefined,
  createWebviewPanel: (
    _viewType: string,
    title: string,
    _showOptions?: unknown,
    createOptions?: Record<string, unknown>,
  ): FakeWebviewPanel => {
    const disposeCbs: Array<() => void> = [];
    const messageCbs: Array<(msg: unknown) => void> = [];
    const viewStateCbs: Array<(e: { webviewPanel: FakeWebviewPanel }) => void> = [];
    let disposed = false;
    const panel: FakeWebviewPanel = {
      title,
      viewColumn: 1,
      visible: true,
      active: true,
      iconPath: undefined as unknown,
      webview: {
        html: '',
        cspSource: '',
        options: {},
        onDidReceiveMessage: (cb: (msg: unknown) => void) => {
          messageCbs.push(cb);
          return { dispose: () => { const i = messageCbs.indexOf(cb); if (i !== -1) messageCbs.splice(i, 1); } };
        },
        postMessage: (msg: unknown) => { panel.posted.push(msg); return Promise.resolve(true); },
        asWebviewUri: (u: unknown) => u,
      },
      onDidChangeViewState: (cb: (e: { webviewPanel: FakeWebviewPanel }) => void) => {
        viewStateCbs.push(cb);
        return { dispose: () => { const i = viewStateCbs.indexOf(cb); if (i !== -1) viewStateCbs.splice(i, 1); } };
      },
      onDidDispose: (cb: () => void) => { disposeCbs.push(cb); return { dispose: () => {} }; },
      reveal: () => {},
      dispose: () => { if (disposed) return; disposed = true; for (const cb of disposeCbs) cb(); },
      posted: [],
      createOptions: createOptions ?? null,
      fireMessage: (msg: unknown) => { for (const cb of [...messageCbs]) cb(msg); },
      setVisible: (next: boolean) => {
        panel.visible = next;
        for (const cb of [...viewStateCbs]) cb({ webviewPanel: panel });
      },
    };
    __webviewPanels.push(panel);
    return panel;
  },
};

/**
 * Controllable WebviewPanel test double. A superset of the real API: `posted` records every
 * `webview.postMessage` payload, `fireMessage` drives the retained `onDidReceiveMessage` callbacks
 * (webview → extension), and `setVisible` flips `visible` and fires the retained
 * `onDidChangeViewState` callbacks (VS Code sets the flag before emitting the event, so tests that
 * read `panel.visible` inside the handler see the new value). `createOptions` records the 4th
 * argument `createWebviewPanel` was called with (`WebviewPanelOptions & WebviewOptions`), which is
 * the only way a test can assert `localResourceRoots` / the ABSENCE of `retainContextWhenHidden` —
 * both are fixed at construction time and unreadable off a live panel.
 */
export interface FakeWebviewPanel {
  title: string;
  viewColumn: number;
  visible: boolean;
  active: boolean;
  iconPath: unknown;
  webview: {
    html: string;
    cspSource: string;
    options: object;
    onDidReceiveMessage: (cb: (msg: unknown) => void) => { dispose: () => void };
    postMessage: (msg: unknown) => Promise<boolean>;
    asWebviewUri: (u: unknown) => unknown;
  };
  onDidChangeViewState: (cb: (e: { webviewPanel: FakeWebviewPanel }) => void) => { dispose: () => void };
  onDidDispose: (cb: () => void) => { dispose: () => void };
  reveal: () => void;
  dispose: () => void;
  posted: unknown[];
  /** The options object passed as `createWebviewPanel`'s 4th argument, or null if omitted. */
  createOptions: Record<string, unknown> | null;
  fireMessage: (msg: unknown) => void;
  setVisible: (next: boolean) => void;
}

/** Every panel created via window.createWebviewPanel, newest last. Tests reset it in beforeEach. */
export const __webviewPanels: FakeWebviewPanel[] = [];

export const ViewColumn = {
  Active: -1,
  Beside: -2,
  One: 1,
  Two: 2,
  Three: 3,
  Four: 4,
  Five: 5,
  Six: 6,
  Seven: 7,
  Eight: 8,
  Nine: 9,
} as const;

type WatcherCb = (uri: { fsPath: string }) => void;

/** The `globPattern` argument `createFileSystemWatcher` accepts, matching `vscode.GlobPattern`. */
export type GlobPattern = string | RelativePattern;

/**
 * Controllable FileSystemWatcher test double: tests drive synchronous events via
 * `emitChange`/`emitCreate`/`emitDelete`. A disposable-shaped superset of the real API. Every
 * instance is recorded in `__watchers` so tests can reach the most-recently-created watcher.
 * `globPattern` holds the argument `createFileSystemWatcher` was called with, stored by reference so
 * an assertion can still tell a `RelativePattern` on a `Uri` base from one on a string base and from
 * a bare glob string. VS Code reports no events from a bare glob outside the workspace folders, so
 * that distinction is the difference between a watcher that fires and one that never does.
 */
export class FakeFileSystemWatcher {
  private changeCbs: WatcherCb[] = [];
  private createCbs: WatcherCb[] = [];
  private deleteCbs: WatcherCb[] = [];
  disposed = false;
  readonly globPattern: GlobPattern | undefined;
  constructor(globPattern?: GlobPattern) { this.globPattern = globPattern; }
  private remove(list: WatcherCb[], cb: WatcherCb) { const i = list.indexOf(cb); if (i !== -1) list.splice(i, 1); }
  onDidChange(cb: WatcherCb) { this.changeCbs.push(cb); return { dispose: () => this.remove(this.changeCbs, cb) }; }
  onDidCreate(cb: WatcherCb) { this.createCbs.push(cb); return { dispose: () => this.remove(this.createCbs, cb) }; }
  onDidDelete(cb: WatcherCb) { this.deleteCbs.push(cb); return { dispose: () => this.remove(this.deleteCbs, cb) }; }
  dispose() { this.disposed = true; this.changeCbs = []; this.createCbs = []; this.deleteCbs = []; }
  emitChange(fsPath: string) { for (const cb of this.changeCbs) cb({ fsPath }); }
  emitCreate(fsPath: string) { for (const cb of this.createCbs) cb({ fsPath }); }
  emitDelete(fsPath: string) { for (const cb of this.deleteCbs) cb({ fsPath }); }
}

/** All FakeFileSystemWatcher instances created via workspace.createFileSystemWatcher, newest last. */
export const __watchers: FakeFileSystemWatcher[] = [];

type RenameEvent = { files: ReadonlyArray<{ oldUri: { fsPath: string }; newUri: { fsPath: string } }> };
type RenameCb = (e: RenameEvent) => void;

/** Controllable onDidRenameFiles emitter: `register` mirrors the subscription, `fire` drives a rename synchronously. */
export const __renameEmitter = {
  cbs: [] as RenameCb[],
  register(cb: RenameCb) { this.cbs.push(cb); return { dispose: () => { this.cbs = this.cbs.filter((c) => c !== cb); } }; },
  fire(e: RenameEvent) { for (const cb of this.cbs) cb(e); },
  clear() { this.cbs = []; },
};

type TrustCb = () => void;

/**
 * Controllable onDidGrantWorkspaceTrust emitter: `register` retains the subscription so `fire` can
 * drive a trust grant synchronously. Nothing fires it unless a test does, so retaining the callback
 * changes no existing behavior. Tests that grant trust should call `__setTrusted(true)` first, since
 * the listeners re-read it.
 */
export const __trustEmitter = {
  cbs: [] as TrustCb[],
  register(cb: TrustCb) { this.cbs.push(cb); return { dispose: () => { this.cbs = this.cbs.filter((c) => c !== cb); } }; },
  fire() { for (const cb of [...this.cbs]) cb(); },
  clear() { this.cbs = []; },
};

type ConfigChangeEvent = { affectsConfiguration: (section: string) => boolean };
type ConfigCb = (e: ConfigChangeEvent) => void;

/**
 * Controllable onDidChangeConfiguration emitter, same shape as `__trustEmitter`. `fire` takes the
 * setting id that changed and builds the event callers destructure: `affectsConfiguration(section)`
 * answers true for that id and for every ancestor section of it, which is what VS Code reports.
 */
export const __configEmitter = {
  cbs: [] as ConfigCb[],
  register(cb: ConfigCb) { this.cbs.push(cb); return { dispose: () => { this.cbs = this.cbs.filter((c) => c !== cb); } }; },
  fire(changedSection: string) {
    const e: ConfigChangeEvent = {
      affectsConfiguration: (section) => changedSection === section || changedSection.startsWith(`${section}.`),
    };
    for (const cb of [...this.cbs]) cb(e);
  },
  clear() { this.cbs = []; },
};

let trusted = true;

/**
 * Set the value `workspace.isTrusted` reports. The real property is a readonly getter, so a test
 * cannot assign to it and neither can production code.
 */
export function __setTrusted(value: boolean): void {
  trusted = value;
}

/**
 * Layered configuration behind `workspace.getConfiguration`, keyed by full dotted id. Empty by
 * default, so `get` answers the caller's default as it always has. `update` writes the layer its
 * ConfigurationTarget names (undefined removes) and fires `__configEmitter` when the value changed.
 * The folder layer applies only to a configuration scoped to a resource, as in VS Code.
 */
export const __config = {
  defaults: new Map<string, unknown>(),
  global: new Map<string, unknown>(),
  workspace: new Map<string, unknown>(),
  workspaceFolder: new Map<string, unknown>(),
  reset() {
    for (const layer of [this.defaults, this.global, this.workspace, this.workspaceFolder]) layer.clear();
  },
};

// VS Code maps `true` to Global and `false` or no target to Workspace (no setting here is resource scoped).
function configLayer(target: unknown): Map<string, unknown> {
  if (target === ConfigurationTarget.Global || target === true) return __config.global;
  if (target === ConfigurationTarget.WorkspaceFolder) return __config.workspaceFolder;
  return __config.workspace;
}

// VS Code's types.isObject.
function isConfigObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof RegExp) && !(value instanceof Date);
}

// VS Code's ConfigurationModel.mergeContents: objects merge key by key, anything else replaces.
function mergeContents(source: Record<string, unknown>, target: Record<string, unknown>): void {
  for (const key of Object.keys(target)) {
    if (key in source && isConfigObject(source[key]) && isConfigObject(target[key])) {
      mergeContents(source[key], target[key]);
      continue;
    }
    source[key] = structuredClone(target[key]);
  }
}

function getConfiguration(section?: string, scope?: unknown) {
  const id = (key: string) => (section ? `${section}.${key}` : key);
  const layers = () => [__config.defaults, __config.global, __config.workspace, ...(scope ? [__config.workspaceFolder] : [])];
  const effective = (full: string) => {
    const merged: Record<string, unknown> = {};
    for (const layer of layers()) if (layer.has(full)) mergeContents(merged, { value: layer.get(full) });
    return merged['value'];
  };
  return {
    get: (key: string, defaultValue?: unknown) => {
      const value = effective(id(key));
      return value === undefined ? defaultValue : value;
    },
    has: (key: string) => effective(id(key)) !== undefined,
    // VS Code reports every scope property, with undefined for a scope that holds no value.
    inspect: (key: string) => {
      const full = id(key);
      return {
        key: full,
        defaultValue: __config.defaults.get(full),
        globalValue: __config.global.get(full),
        workspaceValue: __config.workspace.get(full),
        workspaceFolderValue: scope ? __config.workspaceFolder.get(full) : undefined,
      };
    },
    update: (key: string, value: unknown, target?: unknown) => {
      if (target === ConfigurationTarget.WorkspaceFolder && !scope) {
        return Promise.reject(new Error('Unable to write to Folder Settings because no resource is provided.'));
      }
      const full = id(key);
      const layer = configLayer(target);
      const before = JSON.stringify(layer.get(full));
      if (value === undefined) layer.delete(full);
      else layer.set(full, value);
      if (JSON.stringify(layer.get(full)) !== before) __configEmitter.fire(full);
      return Promise.resolve();
    },
  };
}

const workspaceMock = {
  getConfiguration,
  workspaceFolders: [],
  onDidChangeConfiguration: (cb: ConfigCb) => __configEmitter.register(cb),
  onDidGrantWorkspaceTrust: (cb: TrustCb) => __trustEmitter.register(cb),
  onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
  onDidSaveTextDocument: () => ({ dispose: () => {} }),
  onDidRenameFiles: (cb: RenameCb) => __renameEmitter.register(cb),
  createFileSystemWatcher: (globPattern: GlobPattern) => {
    const w = new FakeFileSystemWatcher(globPattern);
    __watchers.push(w);
    return w;
  },
  fs: {
    readFile: () => Promise.reject(new Error('mock: file not found')),
  },
  registerTextDocumentContentProvider: (_scheme: string, _provider: unknown) => ({ dispose: () => {} }),
  openTextDocument: (_uri?: unknown) => Promise.resolve({ getText: () => '' }),
};

Object.defineProperty(workspaceMock, 'isTrusted', {
  get: () => trusted,
  enumerable: true,
  configurable: true,
});

export const workspace = workspaceMock as typeof workspaceMock & { readonly isTrusted: boolean };

export const Uri = {
  file: (path: string) => ({ fsPath: path, path, scheme: 'file' }),
  parse: (str: string) => ({ fsPath: str, path: str, scheme: 'file' }),
  joinPath: (base: { fsPath: string }, ...segments: string[]) => {
    const joined = [base.fsPath, ...segments].join('/');
    return { fsPath: joined, path: joined, scheme: 'file' };
  },
};

export class RelativePattern {
  base: unknown;
  pattern: string;
  constructor(base: unknown, pattern: string) {
    this.base = base;
    this.pattern = pattern;
  }
}

export const EventEmitter = class {
  event = () => ({ dispose: () => {} });
  fire() {}
  dispose() {}
};

export const Disposable = {
  from: () => ({ dispose: () => {} }),
};

export class TabInputTextDiff {
  readonly original: unknown;
  readonly modified: unknown;
  constructor(original: unknown, modified: unknown) {
    this.original = original;
    this.modified = modified;
  }
}

export class TabInputWebview {
  readonly viewType: string;
  constructor(viewType: string) {
    this.viewType = viewType;
  }
}

export class CancellationTokenSource {
  private readonly cancelCbs: Array<() => void> = [];
  readonly token = {
    isCancellationRequested: false,
    onCancellationRequested: (cb: () => void) => {
      this.cancelCbs.push(cb);
      return { dispose: () => { const i = this.cancelCbs.indexOf(cb); if (i !== -1) this.cancelCbs.splice(i, 1); } };
    },
  };
  cancel(): void {
    if (this.token.isCancellationRequested) return;
    this.token.isCancellationRequested = true;
    for (const cb of [...this.cancelCbs]) cb();
  }
  dispose(): void {
    this.cancelCbs.length = 0;
  }
}

export const extensions = {
  getExtension: (_id: string) => undefined,
};

export const ConfigurationTarget = {
  Global: 1,
  Workspace: 2,
  WorkspaceFolder: 3,
} as const;

export const ExtensionKind = {
  UI: 1,
  Workspace: 2,
} as const;

export const ExtensionMode = {
  Production: 1,
  Development: 2,
  Test: 3,
} as const;

export const TreeItemCollapsibleState = {
  None: 0,
  Collapsed: 1,
  Expanded: 2,
} as const;

export class TreeItem {
  label: string | undefined;
  description: string | undefined;
  tooltip: string | undefined;
  iconPath: unknown;
  contextValue: string | undefined;
  command: unknown;
  collapsibleState: number;
  constructor(label: string | unknown, collapsibleState?: number) {
    this.label = typeof label === 'string' ? label : undefined;
    this.collapsibleState = collapsibleState ?? 0;
  }
}

export class ThemeIcon {
  id: string;
  constructor(id: string) { this.id = id; }
}

export class ThemeColor {
  id: string;
  constructor(id: string) { this.id = id; }
}

export class Range {
  start: { line: number; character: number };
  end: { line: number; character: number };
  constructor(startLine: number, startChar: number, endLine: number, endChar: number) {
    this.start = { line: startLine, character: startChar };
    this.end = { line: endLine, character: endChar };
  }
}

export class MarkdownString {
  value: string;
  constructor(value?: string) { this.value = value ?? ''; }
}

export const ProgressLocation = {
  SourceControl: 1,
  Window: 10,
  Notification: 15,
} as const;

export const StatusBarAlignment = {
  Left: 1,
  Right: 2,
} as const;

export const OverviewRulerLane = {
  Left: 1,
  Center: 2,
  Right: 4,
  Full: 7,
} as const;

export const commands = {
  registerCommand: (_id: string, _handler: (...args: unknown[]) => unknown) => ({ dispose: () => {} }),
  executeCommand: () => Promise.resolve(undefined),
};

// The display language's bundle, as VS Code loads l10n/bundle.l10n.<language>.json; undefined is its default language.
let l10nBundle: Readonly<Record<string, string>> | undefined;
export function __setL10nBundle(bundle: Readonly<Record<string, string>> | undefined): void {
  l10nBundle = bundle;
}

// VS Code's l10n.t (extHostLocalizationService.getMessage, then format2): the bundle's string for the message, else the
// message itself, with each {n} that has an argument filled in once and every other one left as written.
export const l10n = {
  t: (message: string, ...args: Array<string | number | boolean>): string => {
    const template = (l10nBundle !== undefined && Object.hasOwn(l10nBundle, message) ? l10nBundle[message] : undefined) ?? message;
    const values = args as unknown as Readonly<Record<string, string | number | boolean | undefined>>;
    return args.length === 0 ? template : template.replace(/\{([^}]+)\}/g, (match, group: string) => String(values[group] ?? match));
  },
};

/**
 * `env.openExternal` / `env.clipboard` test doubles. The browser service opens the external DevTools
 * URL through `env.openExternal` and writes copy/cut text through `env.clipboard`; without these the
 * real code paths throw on `undefined` before reaching the behavior under test. `__openedExternal`
 * records every URI so a test can assert a DevTools window was — or crucially was NOT — opened.
 */
export const __openedExternal: unknown[] = [];

export const env = {
  openExternal: (uri: unknown) => { __openedExternal.push(uri); return Promise.resolve(true); },
  clipboard: {
    writeText: () => Promise.resolve(),
    readText: () => Promise.resolve(''),
  },
  language: 'en',
};

export function __setLanguage(language: string): void {
  env.language = language;
}

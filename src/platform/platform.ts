import type { ServedFile, ServedFileAnswer } from '../shared/served-file-url';
import type { EndpointRelayCalls, ViaHostEndpointTarget } from '../shared/endpoint-relay';
import type { HostCapabilities } from '../shared/types/messages';
import type { AppInfo } from './app-info';
import type { ArtifactPagesHost } from './artifact-pages';
import type { AppPaths } from './app-paths';
import type { ClipboardService } from './clipboard-service';
import type { DesignHost } from './design-host';
import type { DesignPreviewHost } from './design-preview';
import type { DialogService } from './dialog-service';
import type { EditorService } from './editor-service';
import type { FileConfinement } from './file-confinement';
import type { FileWatcherFactory } from './file-watcher';
import type { HostLifecycle } from './host-lifecycle';
import type { KeyValueState } from './key-value-state';
import type { LocalizationService } from './localization-service';
import type { LogSinkFactory } from './log-sink';
import type { NotificationService } from './notification-service';
import type { RemoteHost } from './remote-host';
import type { SecretsStore } from './secrets-store';
import type { SettingsStore } from './settings-store';
import type { ShellService } from './shell-service';
import type { TreeWatcherFactory } from './tree-watcher';
import type { TrustService } from './trust-service';
import type { WalkSettings } from './walk-settings';
import type { PanelHost, WindowService } from './window-service';
import type { WorkspaceFolders } from './workspace-folders';

export interface Platform {
  // the affordances this host offers the webview (hostCapabilities handshake); a new host affordance is a flag here
  readonly capabilities: HostCapabilities;
  readonly settings: SettingsStore;
  // the walk's switches from the host's own search settings, never another host's keys
  readonly walkSettings: WalkSettings;
  readonly secrets: SecretsStore;
  readonly state: KeyValueState;
  readonly trust: TrustService;
  readonly workspaceFolders: WorkspaceFolders;
  readonly fileWatchers: FileWatcherFactory;
  // the link index's watches (docs/link-index.md), which leave nothing out
  readonly treeWatchers: TreeWatcherFactory;
  readonly confinement: FileConfinement;
  readonly notifications: NotificationService;
  readonly paths: AppPaths;
  readonly appInfo: AppInfo;
  readonly localization: LocalizationService;
  readonly clipboard: ClipboardService;
  readonly shell: ShellService;
  readonly dialogs: DialogService;
  readonly editor: EditorService;
  readonly window: WindowService;
  readonly lifecycle: HostLifecycle;
  readonly logSinks: LogSinkFactory;
  // set only for a daemon's core (desktop CoreInit.remote): user scope, AI sign-ins and the trash are the client's, not this host's
  readonly remote?: RemoteHost;
  // set only where a chat's own buttons open designs in the browser (VS Code); never on desktop (PD-35)
  readonly design?: DesignHost;
  // set only where a design opens in a preview tab (desktop, a daemon's core included)
  readonly designPreview?: DesignPreviewHost;
  // set only where artifact pages open in tabs (desktop, a daemon's core included); a chat elsewhere writes no artifact
  readonly artifactPages?: ArtifactPagesHost;
  // set where a chat's browser runs beside its core (desktop's local core, VS Code): the loopback servers of a chat's project and
  // design roots, for its browser tools; never on a daemon's core, whose chats' roots the client serves
  readonly browserServedFiles?: BrowserServedFiles;
  // set only on desktop's local core: a request to an endpoint of this computer's definition located on a saved host, or a
  // probe of a draft located there, which main runs on that host's core after checking the URL (endpoint.viaHost.*): a model
  // request within the definition's base, a saved definition's probe at its origin, a draft's probe as a plain http(s) URL
  readonly endpointViaHost?: EndpointRelayCalls<ViaHostEndpointTarget>;
}

export interface BrowserServedFiles {
  // the one-time URL that opens a root file of the chat, or why none is served; root: the root's path as the chat's core resolved
  // it, which desktop main reads only for a folder the chat was granted, serving project and design roots from its own list
  url(chat: PanelHost, file: ServedFile, root: string): Promise<ServedFileAnswer>;
}

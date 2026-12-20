// Shared by the panel preload and main. The names are fixed: main listens on each view's own webContents.ipc, which only
// that view's messages reach, so the renderer never needs to know which panel it is.

import type { FileIconTheme } from '../local-services/desktop-configuration';
import type { ChatConnection, HostRemoved } from '../../shared/host-connection';
import type { HostColor } from '../../shared/host-colors';
import type { HostAttention } from './shell-channels';
import type { AppOutdated, HostUpdate } from '../../shared/host-update';

export type ThemeKind = 'dark' | 'light';

export interface PanelTheme {
  readonly kind: ThemeKind;
  readonly css: string;
  // the trusted palette, scoped to [data-trusted] in the shell and chat pages and to :root in the overlay and the notifier
  readonly trustedCss: string;
  // the theme's sanitized custom CSS for the page's scope roots; the preload sets it only as textContent; undefined: none
  readonly customCss?: string;
  // damocles.desktop.reduceMotion, mirrored as the data-reduced-motion attribute of every renderer's root element
  readonly reducedMotion: boolean;
  // damocles.desktop.fileIconTheme, mirrored as the data-file-icon-theme attribute of every renderer's root element
  readonly fileIconTheme: FileIconTheme;
  // main's theme revision, mirrored as data-theme-revision; absent on the theme renderer's page, which acknowledges nothing
  readonly revision?: number;
}

// A remote chat's host as this computer's host store names it; core never names it.
export interface PanelHostLabel {
  readonly hostId: string;
  readonly name: string;
  readonly color?: HostColor;
  // this computer's name (os.hostname()), which names the user's own sign-in beside the host's environment
  readonly computer: string;
  // the host is offline or waits for the user to sign in (hostAttention), which the page's banner under its header names
  readonly attention?: HostAttention;
  // Remove Damocles server ran on the host (ShellHost.removed), which the page's banner names with its Connect
  readonly removed?: HostRemoved;
  // a pending server switch on the host, or this app being too old for it (ShellHost.update), which the update banner names
  readonly update?: HostUpdate;
  // the app's updater runs, so the update banner offers Check for updates; absent in the unpackaged app
  readonly canCheckForUpdates?: true;
  // the host has a saved record, so main may ask to allow YOLO on it; absent for loopback
  readonly canAllowYolo?: true;
  // the window's shown sidebar names this host's connection and update in its notices card, so the page shows neither banner
  readonly noticesInSidebar?: true;
  // the built-in providers whose key this computer gives the host only once its Damocles takes this computer's route of them
  readonly keysWithheld?: readonly string[];
}

// The page banner's button: Reconnect (also Reconnect now and Retry), Sign in, Show log or Edit host, and the update banner's
// Switch when they finish, Switch now and Check for updates, for the page's own host.
export type PanelHostAction = 'reconnect' | 'signIn' | 'showLog' | 'editHost' | 'switchWhenIdle' | 'switchNow' | 'checkForUpdates';
export const PANEL_HOST_ACTIONS: readonly PanelHostAction[] = ['reconnect', 'signIn', 'showLog', 'editHost', 'switchWhenIdle', 'switchNow', 'checkForUpdates'];

export type { ChatConnection as PanelConnection, HeldMessage as PanelQueuedMessage, HeldMessageAction as PanelQueueAction } from '../../shared/host-connection';

// Every saved host's name and color by host id, as this computer's host store keeps them, with what its banners say while it is away.
export type PanelHostNames = Readonly<Record<string, {
  readonly name: string;
  readonly color?: HostColor;
  readonly removed?: HostRemoved;
  readonly appOutdated?: AppOutdated;
  readonly canCheckForUpdates?: true;
}>>;

// Answer to the synchronous init request the preload sends once at load.
export interface PanelInit {
  readonly state: unknown;
  readonly theme: PanelTheme;
  // present only for a chat of a remote core
  readonly host?: PanelHostLabel;
  // a remote chat shown from its session mirror while its host is not connected: read-only
  readonly offline?: { readonly hostId: string; readonly hostName: string };
  // present only for a chat of a remote core: its connection and held messages, which PANEL_CHANNELS.connection updates
  readonly connection?: ChatConnection;
  // present for every chat: /stats and MCP rows, and the model picker's endpoint hosts, name a host by id
  readonly hostNames?: PanelHostNames;
  // present for every chat: its star, which PANEL_CHANNELS.star updates
  readonly star?: PanelStar | null;
}

// A chat's star (ShellState.starred), a new chat's by its new:<panelId> id; null: the chat cannot be starred (in no project
// main knows, or a mirrored transcript).
export interface PanelStar {
  readonly starred: boolean;
}

export interface PanelArtifactImport {
  readonly path?: string;
}

export interface PanelArtifactExport {
  readonly artifactId: string;
}

export interface PanelDesignExport {
  readonly designId: string;
}

export const PANEL_CHANNELS = {
  // renderer → main (sendSync), answered with PanelInit, or null when main refused the sender
  init: 'damocles:panel:init',
  // renderer → main, one webview message
  post: 'damocles:panel:post',
  // renderer → main, the webview state to persist
  setState: 'damocles:panel:set-state',
  // main → renderer, one host message: JSON text, or a structured clone when it holds binary
  message: 'damocles:panel:message',
  // main → renderer, PanelTheme after a theme or reduce motion change
  theme: 'damocles:panel:theme',
  // renderer → main, number: the PanelTheme revision the page applied, its fonts loaded and two frames drawn since
  themeApplied: 'damocles:panel:theme-applied',
  // main → renderer, PanelHostLabel after the chat's host was renamed, recolored, went away or came back
  host: 'damocles:panel:host',
  // renderer → main, a PanelHostAction on the page's own host; checkForUpdates, the app's own, from any chat page
  hostAction: 'damocles:panel:host-action',
  // renderer → main, invoke { hostId }: a chat page's Connect on a saved host, answered with the attempt's HostActionResult
  connectHost: 'damocles:panel:connect-host',
  // renderer → main, invoke { anchor }: the composer's locked YOLO asks to allow YOLO on the page's own host, anchor in page
  // CSS pixels, from a click or key main observed in the shown chat; answers whether the host allows YOLO now, rejects a refusal
  allowYolo: 'damocles:panel:allow-yolo',
  // renderer → main, invoke ForgePageTarget: a forge card row's page, from a click or key main observed in the shown chat;
  // answers ForgePageOpen, rejects a refusal
  openForgePage: 'damocles:panel:open-forge-page',
  // main → renderer, PanelConnection after the host's phase or the held messages changed
  connection: 'damocles:panel:connection',
  // renderer → main, a PanelQueueAction on one of the page's held messages
  queueAction: 'damocles:panel:queue-action',
  // main → renderer, PanelHostNames after a host was added, renamed, recolored, forgotten, removed or found too new; every chat
  hostNames: 'damocles:panel:host-names',
  // renderer → main, ModalLayers: a chat page's modal layers, whose scrims the shell's chat gutter continues
  modal: 'damocles:panel:modal',
  // renderer → main, PanelArtifactImport: the gallery panel's Import ({}: the Open dialog) or a bundle file dropped on the chat
  // ({path}, checked again by main); the bundle imports into the page's own chat
  artifactImport: 'damocles:panel:artifact-import',
  // renderer → main, PanelArtifactExport: a gallery panel row's Export…, for the page's own chat
  artifactExport: 'damocles:panel:artifact-export',
  // renderer → main, PanelDesignExport: a design chat header's Export design…, which core checks the page's chat may open
  designExport: 'damocles:panel:design-export',
  // main → renderer, PanelStar | null after the chat's star or its session changed
  star: 'damocles:panel:star',
  // renderer → main: the chat header's star button; main stars or unstars the page's own chat
  toggleStar: 'damocles:panel:toggle-star',
  // renderer → main, one DraftPart of the composer's draft; main keeps it and never relays it to a core
  draft: 'damocles:panel:draft',
  // renderer → main, invoke { sessionId }: the stored DraftRecord of a conversation the chat holds, or null
  readDraft: 'damocles:panel:read-draft',
  // main → renderer, DraftStatus after it changed
  draftStatus: 'damocles:panel:draft-status',
} as const;

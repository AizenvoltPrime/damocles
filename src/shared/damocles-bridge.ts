import type { ChatConnection, HeldMessageAction, HostRemoved } from './host-connection';
import type { HostColor } from './host-colors';
import type { AppOutdated, HostUpdate } from './host-update';
import type { HostActionResult } from './connect-failure';
import type { ForgePageOpen, ForgePageTarget } from './forge/tool-details';
import type { ElementAttachment } from './types/browser';
import type { UserImageBlock } from './types/content';

/** A composer image as its draft keeps it; fileName is the chip's label, display text only, and never reaches the model. */
export interface DraftImage extends UserImageBlock {
  readonly fileName?: string;
}

/**
 * One part of a chat's composer draft, posted whole on each change. sessionId: the page's send target
 * (sessionStore.sendTargetSessionId), null for a new conversation; main files the part under that conversation's draft.
 */
export type DraftPart =
  | { readonly kind: 'text'; readonly sessionId: string | null; readonly text: string }
  | { readonly kind: 'images'; readonly sessionId: string | null; readonly images: readonly DraftImage[] }
  | { readonly kind: 'elements'; readonly sessionId: string | null; readonly elements: readonly ElementAttachment[] };

/** The page-held parts of a conversation's stored draft; core-held attachments come back through core. */
export interface DraftRecord {
  readonly text: string;
  readonly images: readonly DraftImage[];
  readonly elements: readonly ElementAttachment[];
}

/** tooLarge: main refused the last change, past the draft bound, and keeps the draft it stored before. */
export interface DraftStatus {
  readonly tooLarge: boolean;
}

/** A chat page's modal layers: whether one is open, and how many scrims show at the page's edge (none under an opaque cover). */
export interface ModalLayers {
  readonly open: boolean;
  readonly scrims: number;
}
export const NO_MODAL_LAYERS: ModalLayers = Object.freeze({ open: false, scrims: 0 });
// The most scrims a report may name, far above any real overlay stack; main drops a report past it as malformed.
export const MAX_MODAL_SCRIMS = 64;

export interface BridgeHost {
  readonly hostId: string;
  readonly name: string;
  readonly color?: HostColor;
  readonly computer: string;
  readonly attention?: 'offline' | 'signIn';
  // Remove Damocles server ran on the host, by another device or as an automatic connect found it
  readonly removed?: HostRemoved;
  // a pending server switch on the host, or this app being too old for it
  readonly update?: HostUpdate;
  // the app's updater runs, so the update banner offers Check for updates; absent in the unpackaged app
  readonly canCheckForUpdates?: true;
  // the host has a saved record, so allowYolo may ask; absent for a host main never asks about
  readonly canAllowYolo?: true;
  // the window's shown sidebar names this host's connection and update in its notices card, so the page shows neither banner
  readonly noticesInSidebar?: true;
  // the built-in providers whose key this computer gives the host only once its Damocles takes this computer's route of them
  readonly keysWithheld?: readonly string[];
}

/** A saved host as this computer's host store names it, and why a Connect would not help while it is away. */
export interface BridgeHostName {
  readonly name: string;
  readonly color?: HostColor;
  // Remove Damocles server ran on the host, which is not connected
  readonly removed?: HostRemoved;
  // the host is not connected and this app is too old for it
  readonly appOutdated?: AppOutdated;
  // the app's updater runs, so an outdated host offers Check for updates; absent in the unpackaged app
  readonly canCheckForUpdates?: true;
}

/** A chat's star in its project. */
export interface BridgeStar {
  readonly starred: boolean;
}

/** `window.damoclesBridge`, exposed by the desktop panel preload through contextBridge; payloads are untyped at that boundary. */
export interface DamoclesBridge {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): () => void;
  getState(): unknown;
  setState(state: unknown): void;
  // a remote chat's host as this computer names it, from main's init; undefined for a local chat, and while main has not
  // answered the init yet, after which onHost hears it; computer is this computer's name; attention: the host is offline or
  // waits for the user to sign in
  getHost(): BridgeHost | undefined;
  onHost(listener: (host: BridgeHost) => void): () => void;
  // the banner's Reconnect (Reconnect now, Retry), Sign in, Show log or Edit host, and the update banner's two switches, on the
  // page's own host; Check for updates is the app's own updater, from any chat page
  hostAction(action: 'reconnect' | 'signIn' | 'showLog' | 'editHost' | 'switchWhenIdle' | 'switchNow' | 'checkForUpdates'): void;
  // the picker's Connect on a saved host an endpoint lives on (any chat page): resolves with how main's attempt ended
  // (connected, handed to the Connect dialog, or failed); rejects when main refused it (an id that names no saved host)
  connectHost(hostId: string): Promise<HostActionResult>;
  // the composer's locked YOLO: main asks to allow YOLO on the page's own host, hung from anchor (page CSS pixels), and
  // answers whether the host allows YOLO now; rejects when main refused the ask (no click or key it observed in the shown
  // chat, a popup open) or the ask failed
  allowYolo(anchor: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }): Promise<boolean>;
  // a forge card row's click or key: main asks this computer's core for the page's address and opens it on the server; answers
  // unknownServer when this computer holds no server with an account by that id; rejects when main refused it (no click or key
  // it observed in the shown chat, a popup open, a malformed target) or the open failed
  openForgePage(target: ForgePageTarget): Promise<ForgePageOpen>;
  // a remote chat's connection and the messages main holds for it while its host is away; undefined for a local chat
  getConnection(): ChatConnection | undefined;
  onConnection(listener: (connection: ChatConnection) => void): () => void;
  // Cancel or Discard on one held message
  queueAction(action: HeldMessageAction): void;
  // a remote chat shown read-only from its session mirror while its host is not connected; undefined otherwise
  getOffline(): { readonly hostId: string; readonly hostName: string } | undefined;
  // every saved host's name, color and away facts by host id, from main's init; undefined before the init, after which
  // onHostNames hears it, and again after a host is added, renamed, recolored, forgotten, removed or found too new for this app
  getHostNames(): Readonly<Record<string, BridgeHostName>> | undefined;
  onHostNames(listener: (hostNames: Readonly<Record<string, BridgeHostName>>) => void): () => void;
  // a chat page's modal layers changed; the shell's chat gutter, beside the page, takes no input while one is open and shows
  // one scrim for each the page paints
  setModalLayers(layers: ModalLayers): void;
  // each dropped File's path on this computer, '' for one with none (made in the page, or from a web page); main checks them
  pathsForFiles(files: ArrayLike<File>): string[];
  // the gallery panel's Import (no path: the system Open dialog) or a bundle file dropped on the chat; it imports into this chat
  importBundle(path?: string): void;
  // a gallery panel row's Export…: the export dialog, then the system Save dialog
  exportArtifact(artifactId: string): void;
  // a design chat header's Export design…: the export dialog, then the system Save dialog
  exportDesign(designId: string): void;
  // the chat's star as main publishes it: heard at once when main's init named it, then on each change; null: the chat cannot
  // be starred (no first message yet, or a mirrored transcript). Absent where the host has no stars.
  onStar?(listener: (star: BridgeStar | null) => void): () => void;
  // the chat header's star button: main stars or unstars the page's own chat
  toggleStar?(): void;
  // the composer's draft, kept by main and never sent to a core: one part per change, unthrottled. Absent where the host keeps no drafts.
  saveDraft?(part: DraftPart): void;
  // the stored draft of a conversation the page shows (its send target), null when none; main answers once the chat holds that conversation
  readDraft?(sessionId: string | null): Promise<DraftRecord | null>;
  // heard on each change of the draft's status
  onDraftStatus?(listener: (status: DraftStatus) => void): () => void;
}

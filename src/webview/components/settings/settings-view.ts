import { inject, provide, shallowRef, watch, type Component, type InjectionKey, type Ref, type ShallowRef } from 'vue';
import type { SettingsSectionId, SettingsTarget } from '@shared/settings-sections';
import type { SettingsFileScope } from '@shared/types/messages';
import type { HostColor } from '@shared/host-colors';
import type { ViewRect } from '@/utils/visible-rect';
import type { HostRowsGroup, SettingsRowMeta } from './settings-rows';

/** Rows enter staggered by this many ms each, for the first STAGGERED_ROWS rows of a page only (M4). */
export const ROW_STAGGER_MS = 25;
export const STAGGERED_ROWS = 12;

/** A row's `--sm-row-delay` for the slot it took from `SettingsPage.nextIndex`. */
export function rowStaggerDelay(index: number): string {
  return index < STAGGERED_ROWS ? `${index * ROW_STAGGER_MS}ms` : '0s';
}

/**
 * One rendered page of the modal: a section, or the search results across sections. The page is keyed on the section,
 * so its rows stay mounted while the query changes, and each query restarts the stagger for the rows it shows.
 */
export interface SettingsPage {
  /** Normalized; '' when no search is active. */
  readonly query: string;
  meta(id: string): SettingsRowMeta | undefined;
  /** Whether the row belongs on this page at all: a desktop scope tab lists only the rows of the keys it may write. */
  listed(meta: SettingsRowMeta): boolean;
  /** Taken by a row each time it is shown; a row's stagger delay comes from it. */
  nextIndex(): number;
  /** The rows on screen per section, which the search header counts and the empty state reads. */
  readonly shown: ShallowRef<ReadonlyMap<string, SettingsSectionId>>;
  show(id: string, section: SettingsSectionId): void;
  hide(id: string): void;
  /** Whether a group's heading belongs on the page: no search runs and one of its rows is on screen. */
  groupShown(ids: readonly string[]): boolean;
  /** The sub-page the section shows in place of its rows (Appearance's schedule); undefined on the section's own rows. */
  readonly subPage: string | undefined;
  /** Goes to `section`, ending a search, and shows its sub-page; undefined shows the section's rows again. */
  openSubPage(section: SettingsSectionId, subPage: string | undefined): void;
}

/** The modal's navigation as a page reads and moves it. */
export interface SettingsPageNav {
  subPage(): string | undefined;
  openSubPage(section: SettingsSectionId, subPage: string | undefined): void;
}

const PAGE: InjectionKey<SettingsPage> = Symbol('settingsPage');

// rows is read on each lookup, since a host section may arrive after the page mounted.
export function provideSettingsPage(query: () => string, rows: () => ReadonlyMap<string, SettingsRowMeta>, nav: SettingsPageNav, listed: () => ((meta: SettingsRowMeta) => boolean) | undefined = () => undefined): SettingsPage {
  let index = 0;
  // Runs before the rows' watchers and before the rows the new query mounts, which take their slots from zero.
  watch(query, () => (index = 0));
  const shown = shallowRef<ReadonlyMap<string, SettingsSectionId>>(new Map());
  const page: SettingsPage = {
    get query() {
      return query();
    },
    meta: (id) => rows().get(id),
    listed: (meta) => listed()?.(meta) ?? true,
    nextIndex: () => index++,
    shown,
    show(id, section) {
      if (shown.value.get(id) === section) return;
      shown.value = new Map(shown.value).set(id, section);
    },
    hide(id) {
      if (!shown.value.has(id)) return;
      const next = new Map(shown.value);
      next.delete(id);
      shown.value = next;
    },
    groupShown: (ids) => query() === '' && ids.some((id) => shown.value.has(id)),
    get subPage() {
      return nav.subPage();
    },
    openSubPage: nav.openSubPage,
  };
  provide(PAGE, page);
  return page;
}

export function useSettingsPage(): SettingsPage {
  const page = inject(PAGE, null);
  if (!page) throw new Error('A settings row rendered outside a settings page');
  return page;
}

/** Splits `text` around case-insensitive matches of `query`, for <mark> highlighting. */
export function highlightParts(text: string, query: string): { text: string; match: boolean }[] {
  if (query === '') return [{ text, match: false }];
  const lower = text.toLocaleLowerCase();
  const parts: { text: string; match: boolean }[] = [];
  let from = 0;
  for (let at = lower.indexOf(query); at !== -1; at = lower.indexOf(query, from)) {
    if (at > from) parts.push({ text: text.slice(from, at), match: false });
    parts.push({ text: text.slice(at, at + query.length), match: true });
    from = at + query.length;
  }
  if (from < text.length) parts.push({ text: text.slice(from), match: false });
  return parts;
}

/** The host's row components a shared group renders after its own rows (HostSettingsRows.group). */
const HOST_GROUP_ROWS: InjectionKey<(group: HostRowsGroup) => readonly Component[]> = Symbol('hostGroupRows');

export function provideHostGroupRows(rows: (group: HostRowsGroup) => readonly Component[]): void {
  provide(HOST_GROUP_ROWS, rows);
}

export function useHostGroupRows(): (group: HostRowsGroup) => readonly Component[] {
  return inject(HOST_GROUP_ROWS, () => []);
}

/** An inline notice at the top of the modal's content, such as the Language row's restart offer (M9). */
export interface SettingsBanner {
  readonly testId: string;
  readonly text: string;
  readonly actions: readonly { readonly label: string; readonly primary?: boolean; readonly run: () => void }[];
}

export interface SettingsBannerSlot {
  show(banner: SettingsBanner): void;
  dismiss(): void;
}

const BANNER: InjectionKey<SettingsBannerSlot> = Symbol('settingsBanner');

export function provideSettingsBanner(slot: SettingsBannerSlot): void {
  provide(BANNER, slot);
}

export function useSettingsBanner(): SettingsBannerSlot {
  const slot = inject(BANNER, null);
  if (!slot) throw new Error('useSettingsBanner called outside the settings modal');
  return slot;
}

/** The request that opened the modal or reached it while open; null once the user picks a section. */
const TARGET: InjectionKey<Readonly<ShallowRef<SettingsTarget | null>>> = Symbol('settingsTarget');

export function provideSettingsTarget(target: Readonly<ShallowRef<SettingsTarget | null>>): void {
  provide(TARGET, target);
}

export function useSettingsTarget(): Readonly<ShallowRef<SettingsTarget | null>> {
  const target = inject(TARGET, null);
  if (!target) throw new Error('useSettingsTarget called outside the settings modal');
  return target;
}

/** The page is busy: its content is inert under the away banner, and its settings cannot be changed meanwhile. */
const BUSY: InjectionKey<() => boolean> = Symbol('settingsBusy');

export function provideSettingsBusy(busy: () => boolean): void {
  provide(BUSY, busy);
}

/** Closes a layer opened from the page (a select's list, a panel) when the page turns busy, since a choice made there would be dropped. */
export function closeWhenSettingsBusy(open: Ref<boolean>): void {
  const busy = inject(BUSY, () => false);
  watch(busy, (isBusy) => {
    if (isBusy) open.value = false;
  });
}

/** The attached chat's host when it is a remote chat, which a model it cannot reach is named against. */
const CHAT_HOST: InjectionKey<() => string | undefined> = Symbol('settingsChatHost');

export function provideSettingsChatHost(host: () => string | undefined): void {
  provide(CHAT_HOST, host);
}

export function useSettingsChatHost(): () => string | undefined {
  return inject(CHAT_HOST, () => undefined);
}

/**
 * Asks the desktop host to allow YOLO on the attached remote chat's host, hung from anchor (the view's CSS pixels, x and y
 * at least 0); resolves whether it allows YOLO now, and rejects when the ask failed. Provided only by the desktop settings
 * overlay, whose host and Project tabs are the only settings views a host refuses YOLO in.
 */
export type AllowHostYolo = (anchor: ViewRect) => Promise<boolean>;
// undefined while the attached tab's host is one the desktop host never asks about
const ALLOW_HOST_YOLO: InjectionKey<() => AllowHostYolo | undefined> = Symbol('allowHostYolo');

export function provideAllowHostYolo(allow: () => AllowHostYolo | undefined): void {
  provide(ALLOW_HOST_YOLO, allow);
}

export function useAllowHostYolo(): () => AllowHostYolo | undefined {
  return inject(ALLOW_HOST_YOLO, () => undefined);
}

/** A host as this computer names it, and the host's own words for why a Connect would not bring it back while it is away. */
export interface SettingsHostState {
  readonly name: string;
  readonly away?: { readonly kind: 'appOutdated' | 'removed'; readonly text: string } | undefined;
}

/** A saved host by its host-store id, the attached chat's host for none; undefined for a host this computer has no record of. */
export type SettingsHostStates = (hostId: string | undefined) => SettingsHostState | undefined;

// Provided only by the desktop settings overlay, the only settings view of a remote chat.
const HOST_STATES: InjectionKey<SettingsHostStates> = Symbol('settingsHostStates');

export function provideSettingsHostStates(states: SettingsHostStates): void {
  provide(HOST_STATES, states);
}

export function useSettingsHostStates(): SettingsHostStates | undefined {
  return inject(HOST_STATES, undefined);
}

/** The host whose machine scope the modal edits (a remote chat's host tab), as this computer names it; undefined elsewhere. */
const MACHINE_HOST: InjectionKey<() => SettingsMachineHost | undefined> = Symbol('settingsMachineHost');

export interface SettingsMachineHost {
  readonly name: string;
  readonly color?: HostColor | undefined;
}

export function provideSettingsMachineHost(host: () => SettingsMachineHost | undefined): void {
  provide(MACHINE_HOST, host);
}

export function useSettingsMachineHost(): () => SettingsMachineHost | undefined {
  return inject(MACHINE_HOST, () => undefined);
}

/** What the Workspace section's list of values from settings files needs from the modal. */
export interface SettingsFiles {
  /** The damocles.* keys a row of a shown section writes; a file's value for any other key is listed. */
  readonly rowKeys: Readonly<Ref<ReadonlySet<string>>>;
  /** Opens a settings file the way the footer's Edit settings.json menu does. */
  open(scope: SettingsFileScope): void;
}

const FILES: InjectionKey<SettingsFiles> = Symbol('settingsFiles');

export function provideSettingsFiles(files: SettingsFiles): void {
  provide(FILES, files);
}

export function useSettingsFiles(): SettingsFiles {
  const files = inject(FILES, null);
  if (!files) throw new Error('useSettingsFiles called outside the settings modal');
  return files;
}

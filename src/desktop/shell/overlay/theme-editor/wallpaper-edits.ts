// The Wallpapers section's edits of a draft. Pure: each takes the draft it changes, so an import that answers late can be
// placed in the draft as it is then.
import { PANELS, type Fit, type Look, type Panel, type PanelLook, type ThemeFile, type WallpaperPanel, type WallpaperSet } from '@shared/themes/schema';
import { isHeaderPanel } from '@shared/themes/limits';
import type { LookKind } from '@shared/themes/tokens';
import { DEFAULT_PANEL_LOOK, withoutUnusedWallpapers, type WallpaperImport } from '@shared/themes/wallpapers';

/** The draft with `next` as its look of `kind`, and the wallpaper assets no look names dropped. */
export function withLook(draft: ThemeFile, kind: LookKind, next: Look): ThemeFile {
  const looks = { ...draft.looks, [kind]: next };
  const assets = withoutUnusedWallpapers(draft.assets ?? {}, looks);
  const theme: Record<string, unknown> = { ...draft, looks };
  if (Object.keys(assets).length > 0) theme['assets'] = assets;
  else delete theme['assets'];
  return theme as unknown as ThemeFile;
}

/** The look's sets replaced: without sets when it holds none, without a cycle below two. Undefined when the draft lacks the look. */
export function withSets(draft: ThemeFile, kind: LookKind, next: readonly WallpaperSet[], extraAssets: NonNullable<ThemeFile['assets']> = {}): ThemeFile | undefined {
  const current = draft.looks[kind];
  if (!current) return undefined;
  const rest: Record<string, unknown> = { ...current };
  delete rest['wallpapers'];
  if (next.length < 2) delete rest['cycle'];
  // the new assets go in before the unused ones are dropped, so one this change names is kept
  const withAssets = Object.keys(extraAssets).length > 0 ? { ...draft, assets: { ...draft.assets, ...extraAssets } } : draft;
  return withLook(withAssets, kind, (next.length > 0 ? { ...rest, wallpapers: [...next] } : rest) as unknown as Look);
}

/** The set at `index` replaced; one left with no image keeps only its name among other sets, and goes when it is the only set. */
export function withSet(draft: ThemeFile, kind: LookKind, index: number, next: WallpaperSet | undefined, extraAssets: NonNullable<ThemeFile['assets']> = {}): ThemeFile | undefined {
  const all = [...(draft.looks[kind]?.wallpapers ?? [])];
  const name = all[index]?.name;
  if (next) all[index] = next;
  else if (all.length > 1) all[index] = name !== undefined ? { name } : {};
  else all.splice(0, 1);
  return withSets(draft, kind, all, extraAssets);
}

/** Each of `panels` with the look it had (dim, blur and header dim); a panel new to the span starts at `fallback`. */
export function spanLookFor(panels: readonly Panel[], before: WallpaperSet['spanLook'], fallback: PanelLook): NonNullable<WallpaperSet['spanLook']> {
  return Object.fromEntries(panels.map((panel) => [panel, before?.[panel] ?? fallback]));
}

/** The look of a panel's own image, without the image and its fit. */
export function lookOfOwn(own: WallpaperPanel): PanelLook {
  return { dim: own.dim, blur: own.blur, ...(own.headerDim === undefined ? {} : { headerDim: own.headerDim }) };
}

/** A change of a panel's look; a header dim of undefined or 0 removes it. */
export type LookChange = Partial<Pick<PanelLook, 'dim' | 'blur'>> & { readonly headerDim?: number | undefined };

// The stored blur is what the user chose: a moving image draws it capped (blurFor), never stores the cap.
function changedLook<T extends PanelLook>(panel: Panel, look: T, change: LookChange): T {
  const { headerDim, ...rest } = change;
  const next: Record<string, unknown> = { ...(look as PanelLook), ...rest };
  if ('headerDim' in change && isHeaderPanel(panel)) next['headerDim'] = headerDim;
  if (!next['headerDim']) delete next['headerDim'];
  return next as T;
}

/** The set with `change` over `panel`'s look under the spanning image; no other panel changes. */
export function withSpanLook(set: WallpaperSet, panel: Panel, change: LookChange): WallpaperSet {
  return { ...set, spanLook: { ...set.spanLook, [panel]: changedLook(panel, set.spanLook?.[panel] ?? DEFAULT_PANEL_LOOK, change) } };
}

/** The set with `change` over the look of `panel`'s own image; unchanged when it has none. */
export function withOwnLook(set: WallpaperSet, panel: Panel, change: LookChange): WallpaperSet {
  const own = set.panels?.[panel];
  if (!own) return set;
  return { ...set, panels: { ...set.panels, [panel]: changedLook(panel, own, change) } };
}

/**
 * The set with `from`'s dim and blur under the spanning image on every spanned panel. From a header panel its header dim goes to
 * the other header panels too; the sidebar and title bar have no header.
 */
export function withLookForAll(set: WallpaperSet, from: Panel): WallpaperSet {
  if (!set.span) return set;
  const source: PanelLook = set.spanLook?.[from] ?? DEFAULT_PANEL_LOOK;
  const change: LookChange = { dim: source.dim, blur: source.blur, ...(isHeaderPanel(from) ? { headerDim: source.headerDim } : {}) };
  const copied = Object.fromEntries(set.span.panels.map((panel) => [panel, changedLook(panel, set.spanLook?.[panel] ?? DEFAULT_PANEL_LOOK, change)]));
  return { ...set, spanLook: { ...set.spanLook, ...copied } };
}

/** The set without `panel`'s own image, so its look under the spanning image shows; unchanged when it has none. */
export function withoutOwnImage(set: WallpaperSet, panel: Panel): WallpaperSet {
  if (!set.panels?.[panel]) return set;
  const panels = { ...set.panels };
  delete panels[panel];
  const rest: Record<string, unknown> = { ...set, panels };
  if (Object.keys(panels).length === 0) delete rest['panels'];
  return rest as WallpaperSet;
}

/** Where Choose image puts its image: captured before the dialog opens, since the selection can move while it is open. */
export interface ImageDestination {
  readonly kind: LookKind;
  readonly index: number;
  // the panel that takes its own image, or the panels one image spans; each keeps the look the draft holds when the image arrives
  readonly at: { readonly panel: Panel } | { readonly span: readonly Panel[] };
  readonly fit: Fit;
}

/** The draft with `image` at `to`; undefined when the look or the set it was chosen for is no longer there. */
export function placeImage(draft: ThemeFile, to: ImageDestination, image: WallpaperImport): ThemeFile | undefined {
  const sets = draft.looks[to.kind]?.wallpapers ?? [];
  if (!draft.looks[to.kind] || to.index > Math.max(0, sets.length - 1)) return undefined;
  const set = sets[to.index];
  // a set that already spans an image keeps its panels' own images; a set switched from one image per panel gives them up
  const kept = { ...(set?.name !== undefined ? { name: set.name } : {}), ...(set?.span && set.panels ? { panels: set.panels } : {}) };
  const assets = { [image.sha256]: image.asset };
  if ('span' in to.at) {
    const panels = to.at.span.length > 0 ? to.at.span : PANELS;
    const spanLook = spanLookFor(panels, set?.span ? set.spanLook : undefined, DEFAULT_PANEL_LOOK);
    return withSet(draft, to.kind, to.index, { ...kept, span: { asset: image.sha256, panels: [...panels], fit: to.fit }, spanLook }, assets);
  }
  const { panel } = to.at;
  const own = set?.panels?.[panel];
  const look = own ? lookOfOwn(own) : DEFAULT_PANEL_LOOK;
  return withSet(draft, to.kind, to.index, { ...set, panels: { ...set?.panels, [panel]: { asset: image.sha256, fit: to.fit, ...look } } }, assets);
}

/** The spanning image gone, the panels' own images kept. */
export function withoutSpan(set: WallpaperSet): WallpaperSet | undefined {
  const rest: Record<string, unknown> = { ...set };
  delete rest['span'];
  delete rest['spanLook'];
  return Object.keys(set.panels ?? {}).length > 0 ? (rest as WallpaperSet) : undefined;
}

export const DEFAULT_TARGET: { readonly fit: Fit } = { fit: 'fill' };

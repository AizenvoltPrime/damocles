import type { InjectionKey, Ref } from 'vue';
import type { ToolId } from '../../preload/shell-channels';

/** damocles.desktop.sidebar.alwaysShowHeaderActions (VS Code's workbench.view.alwaysShowHeaderActions), provided by the sidebar. */
export const ALWAYS_SHOW_SECTION_ACTIONS: InjectionKey<Readonly<Ref<boolean>>> = Symbol('always-show-section-actions');

/** Each tool's title, its pane's region name. */
export const TOOL_TITLES: Readonly<Record<ToolId, string>> = {
  files: 'files.heading',
  scm: 'scm.heading',
  graph: 'graph.heading',
  repos: 'repositories.heading',
  search: 'search.heading',
  ports: 'ports.heading',
};

/** Each tool's short label: its tab's name, a split pane's title and the dock's menus and announcements. */
export const TOOL_LABELS: Readonly<Record<ToolId, string>> = {
  files: 'files.heading',
  scm: 'dock.tab.scm',
  graph: 'graph.heading',
  repos: 'dock.tab.repos',
  search: 'search.heading',
  ports: 'ports.heading',
};

// The project rail's ground over the sidebar pane, also as --rail-ground, the color its pips' rings cut out to, and as
// --rail-mark-ground over the pane's own color made opaque, which a wallpaper clears, so a safety mark painting it hides what is
// under it. The three percents are equal (safety-colors.test.ts).
export const RAIL_GROUND = 'bg-(--d-bg)/35 [--rail-ground:color-mix(in_srgb,var(--d-bg)_35%,var(--d-pane-sidebar))] [--rail-mark-ground:rgb(from_color-mix(in_srgb,var(--d-bg)_35%,rgb(from_var(--d-pane-sidebar)_r_g_b/1))_r_g_b/1)]';

// A section header's icon button: a ghost `size="icon-sm"` Button.
export const TOOLBAR_BUTTON = 'size-5.5 rounded-md text-(--d-muted) hover:bg-(--d-border2) hover:text-(--d-text) [&_svg]:size-3.25';

// The text of a ToolPane #chip control, which folds to its icon below 13rem of header, or 20rem in a split pane, whose header
// also holds its title. ToolPane's header is container ph and group/ph, with data-split on a split pane.
export const CHIP_LABEL_FOLD = '@max-[13rem]/ph:hidden group-data-split/ph:@max-[20rem]/ph:hidden';

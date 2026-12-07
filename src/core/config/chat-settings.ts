import type { SettingInspection, SettingsFolder, SettingsStore } from "../../platform/settings-store";
import { NOTICE_DEFAULTS, NOTICE_KINDS, type NoticeKind, type NoticeSettings } from "../../shared/types/settings";

/** Each retired notice switch and the `damocles.notices.*` switches that replaced it. */
export const RETIRED_NOTICE_SETTINGS: readonly (readonly [string, readonly NoticeKind[]])[] = [
  ["damocles.showCacheMissNotices", ["cacheMisses", "cacheWarming", "compactionCosts"]],
  ["damocles.showThinkingDroppedNotices", ["reasoningDrops"]],
];

/**
 * Keys core reads for one chat with that chat's folder (D38). Each declares "scope": "resource" in package.json, which a
 * test checks along with every folder-passing read in core. Every other key is window-level and read with no folder.
 */
export const CHAT_SETTING_KEYS: ReadonlySet<string> = new Set([
  "damocles.maxBudgetUsd",
  "damocles.taskBudget",
  "damocles.autoCompact",
  "damocles.thinkingDisabled",
  "damocles.effortByModel",
  "damocles.permissionMode",
  "damocles.dangerouslySkipPermissions",
  "damocles.team.leadModel",
  "damocles.team.leadEffort",
  "damocles.team.implementorModel",
  "damocles.team.implementorEffort",
  "damocles.team.reviewerModel",
  "damocles.team.reviewerEffort",
  "damocles.subagents.maxConcurrent",
  "damocles.notices.cacheMisses",
  "damocles.notices.cacheWarming",
  "damocles.notices.compactionCosts",
  "damocles.notices.reasoningDrops",
  // package.json no longer declares them; read only by inspectSetting
  ...RETIRED_NOTICE_SETTINGS.map(([retired]) => retired),
]);

// Lowest precedence first, as the stores merge them.
const SET_LAYERS = ["userValue", "machineValue", "projectValue", "localValue"] as const satisfies readonly (keyof SettingInspection<unknown>)[];

const NOTICE_SETTING_PREFIX = "damocles.notices.";

function noticeKindOf(key: string): NoticeKind | undefined {
  const kind = key.startsWith(NOTICE_SETTING_PREFIX) ? key.slice(NOTICE_SETTING_PREFIX.length) : undefined;
  return NOTICE_KINDS.find((known) => known === kind);
}

/**
 * A key's layers for `folder`. A layer that sets no `damocles.notices.<kind>` but holds the retired switch it replaced
 * reports that switch's value, as `migrateNoticeSettings` writes it; the migration reaches only the window's folder, so
 * every other project's file is read this way, and its value, source badge and write scope all follow that layer.
 */
export function inspectSetting(settings: SettingsStore, key: string, folder: SettingsFolder | undefined): SettingInspection<unknown> {
  const kind = noticeKindOf(key);
  const inspection = settings.inspect<unknown>(key, folder);
  if (kind === undefined) return inspection;
  const retiredKey = RETIRED_NOTICE_SETTINGS.find(([, kinds]) => kinds.includes(kind))![0];
  const retired = settings.inspect<unknown>(retiredKey, folder);
  const layers: { -readonly [L in (typeof SET_LAYERS)[number]]?: unknown } = {};
  for (const layer of SET_LAYERS) {
    const value = inspection[layer] !== undefined ? inspection[layer] : typeof retired[layer] === "boolean" ? retired[layer] : undefined;
    if (value !== undefined) layers[layer] = value;
  }
  return { ...(inspection.defaultValue !== undefined ? { defaultValue: inspection.defaultValue } : {}), ...layers };
}

/** The chat's `damocles.notices.*` switches, read for its folder: the highest layer that sets one, retired switches included. */
export function readNoticeSettings(settings: SettingsStore, folder: SettingsFolder | undefined): NoticeSettings {
  return Object.fromEntries(NOTICE_KINDS.map((kind) => {
    const inspection = inspectSetting(settings, `${NOTICE_SETTING_PREFIX}${kind}`, folder);
    const value = [...SET_LAYERS].reverse().map((layer) => inspection[layer]).find((candidate) => candidate !== undefined);
    return [kind, typeof value === "boolean" ? value : NOTICE_DEFAULTS[kind]];
  })) as NoticeSettings;
}

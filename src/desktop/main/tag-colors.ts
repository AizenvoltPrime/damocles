import { defaultTagColor, isTagColor, type TagColor } from '../../shared/tag-colors';
import { CHATS_TAG_COLORS_SETTING } from '../local-services/desktop-configuration';
import type { DesktopSettingsStore } from '../local-services/settings-store';
import { MAX_TAG_COLORS } from '../preload/overlay-channels';
import { MAX_TAG_LENGTH, type ShellTagColors } from '../preload/shell-channels';

export { MAX_TAG_COLORS };

// A tag as chatTag stores it: trimmed, non-empty and within MAX_TAG_LENGTH.
const isTagName = (name: string): boolean => name.length > 0 && name.length <= MAX_TAG_LENGTH && name.trim() === name;

const validEntries = (raw: unknown): Array<[string, TagColor]> => (typeof raw !== 'object' || raw === null || Array.isArray(raw)
  ? []
  : Object.entries(raw as Record<string, unknown>).filter((entry): entry is [string, TagColor] => isTagName(entry[0]) && isTagColor(entry[1])));

// Code-unit order, so which entries a file past the limit keeps never depends on the order its keys enumerate in.
const byName = ([a]: [string, TagColor], [b]: [string, TagColor]): number => (a < b ? -1 : a > b ? 1 : 0);

/** The valid entries of damocles.desktop.chats.tagColors, the first MAX_TAG_COLORS by name; anything else in it is ignored. */
export function parseTagColors(raw: unknown): ShellTagColors {
  return Object.fromEntries(validEntries(raw).sort(byName).slice(0, MAX_TAG_COLORS));
}

/** The tags have colors for MAX_TAG_COLORS tags, so a tag with none gets none until one is set back to its default. */
export const tagColorsFull = (raw: unknown): boolean => validEntries(raw).length >= MAX_TAG_COLORS;

/**
 * The setting's next value: its valid entries with `tag` set to `color`, or without `tag` when `color` is its default.
 * undefined: `tag` has no entry and MAX_TAG_COLORS tags have one, as no entry is ever dropped to make room.
 */
export function withTagColor(raw: unknown, tag: string, color: TagColor): ShellTagColors | undefined {
  if (!isTagName(tag) || !isTagColor(color)) throw new Error('Not a tag color');
  const entries = validEntries(raw);
  const others = entries.filter(([name]) => name !== tag);
  if (color === defaultTagColor(tag)) return Object.fromEntries(others);
  if (others.length === entries.length && entries.length >= MAX_TAG_COLORS) return undefined;
  return Object.fromEntries([...others, [tag, color]]);
}

/** Saves the pick from the settings file's own value inside its write, so concurrent picks each build on the last; false: withTagColor refused it. */
export async function saveTagColor(settings: Pick<DesktopSettingsStore, 'updateWith'>, tag: string, color: TagColor): Promise<boolean> {
  let saved = true;
  await settings.updateWith(CHATS_TAG_COLORS_SETTING, (current) => {
    const next = withTagColor(current, tag, color);
    saved = next !== undefined;
    return next ?? current;
  }, 'user');
  return saved;
}

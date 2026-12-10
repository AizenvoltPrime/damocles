import { HOST_TONES, hostColorLook, isHostColor, type CustomHostColor, type HostColorLook } from './host-colors';
import { TONE_HUES } from './tone-hues';

// A chat tag's color: a palette tone, which the `d-hue-<hue>` class of its hue (TONE_HUES) in src/webview/style.css paints, or a
// custom #rrggbbaa color.
// Must match TAG_TONES in DESKTOP_CONFIGURATION's tag colors setting (desktop-configuration-pairs.test.ts).
export const TAG_TONES: readonly [...typeof HOST_TONES, 'design', 'muted'] = [...HOST_TONES, 'design', 'muted'];
export type TagTone = (typeof TAG_TONES)[number];
export type TagColor = TagTone | CustomHostColor;

export const isTagTone = (value: unknown): value is TagTone => (TAG_TONES as readonly unknown[]).includes(value);

// isHostColor's exact #rrggbbaa form is the CSS injection guard for a custom color, which lands in inline style.
export const isTagColor = (value: unknown): value is TagColor => isTagTone(value) || isHostColor(value);

/** A tone from the tag's name alone, so a tag keeps its color everywhere without being saved. */
export function defaultTagColor(name: string): TagTone {
  // FNV-1a over UTF-16 code units
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index++) hash = Math.imul(hash ^ name.charCodeAt(index), 0x01000193);
  return TAG_TONES[(hash >>> 0) % TAG_TONES.length]!;
}

/** The tag's chosen color, or its default; own keys only, so a tag named like an Object property reads as unset. */
export function tagColorOf(colors: Readonly<Record<string, TagColor>>, tag: string): TagColor {
  return Object.hasOwn(colors, tag) ? colors[tag]! : defaultTagColor(tag);
}

/** The hue class, or the custom color's channels; a tag's hue takes the theme's tuning, unlike a host's safety hue. */
export function tagColorLook(color: TagColor): HostColorLook {
  return isTagTone(color) ? { class: `d-hue-${TONE_HUES[color]}` } : hostColorLook(color);
}

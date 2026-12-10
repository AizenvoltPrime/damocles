import { describe, expect, it } from 'vitest';
import { THEMES_APPLY_MODE_SETTING as TOOLS_APPLY_MODE_SETTING } from '../../../core/pi-session/tools/theme-tools';
import { PREFERRED_LOOK_SETTINGS, SHOW_WALLPAPERS_SETTING as CORE_SHOW_WALLPAPERS_SETTING } from '../../../core/themes';
import { THEMES_STORE_SETTING as CORE_THEMES_STORE_SETTING } from '../../../core/themes/store/install';
import { THEME_APPLY_MODES } from '../../../shared/themes/agent';
import { CHARACTER_MOTIONS as SHARED_CHARACTER_MOTIONS } from '../../../shared/themes/characters';
import { TEXT_SIZE_RANGE } from '../../../shared/themes/style';
import { TOOL_GROUP_SETTINGS } from '../../../shared/types/tools';
import { TAG_TONES, isTagColor } from '../../../shared/tag-colors';
import { TONE_HUES } from '../../../shared/tone-hues';
import {
  CHARACTER_MOTION_SETTING, CHARACTER_MOTIONS, CHATS_TAG_COLORS_SETTING, CHATS_TAG_TONES, DESKTOP_CONFIGURATION, isDesktopSettingValue, SHOW_WALLPAPERS_SETTING, TEXT_SIZE_SETTING, THEMES_AGENT_TOOLS_SETTING, THEMES_APPLY_MODE_SETTING,
  THEMES_APPLY_MODES, THEMES_DARK_SETTING, THEMES_LIGHT_SETTING, THEMES_STORE_SETTING,
} from '../desktop-configuration';

// desktop-configuration.ts imports nothing, so each value it shares with core or the shared theme model is written twice.
// These hold every such pair equal.
describe('the theme settings the desktop configuration repeats', () => {
  it('names each setting as the code that reads or writes it does', () => {
    expect(PREFERRED_LOOK_SETTINGS).toEqual({ dark: THEMES_DARK_SETTING, light: THEMES_LIGHT_SETTING });
    expect(TOOLS_APPLY_MODE_SETTING).toBe(THEMES_APPLY_MODE_SETTING);
    expect(CORE_SHOW_WALLPAPERS_SETTING).toBe(SHOW_WALLPAPERS_SETTING);
    expect(CORE_THEMES_STORE_SETTING).toBe(THEMES_STORE_SETTING);
    expect(TOOL_GROUP_SETTINGS.theme).toBe(THEMES_AGENT_TOOLS_SETTING);
  });

  it('lists the same values, in the same order, for each choice', () => {
    expect([...THEMES_APPLY_MODES]).toEqual([...THEME_APPLY_MODES]);
    expect(DESKTOP_CONFIGURATION[THEMES_APPLY_MODE_SETTING]).toMatchObject({ enum: THEME_APPLY_MODES, default: THEME_APPLY_MODES[0] });
    expect([...CHARACTER_MOTIONS]).toEqual([...SHARED_CHARACTER_MOTIONS]);
    expect(DESKTOP_CONFIGURATION[CHARACTER_MOTION_SETTING]).toMatchObject({ enum: SHARED_CHARACTER_MOTIONS });
  });

  it('declares the text size with the range and default every reader clamps to', () => {
    expect(DESKTOP_CONFIGURATION[TEXT_SIZE_SETTING]).toMatchObject({ type: 'integer', minimum: TEXT_SIZE_RANGE.min, maximum: TEXT_SIZE_RANGE.max, default: TEXT_SIZE_RANGE.default });
  });
});

describe('the chat tag colors setting', () => {
  it('lists the tones the shared tag colors offer, as an application setting with no colors by default', () => {
    expect([...CHATS_TAG_TONES]).toEqual([...TAG_TONES]);
    expect(DESKTOP_CONFIGURATION[CHATS_TAG_COLORS_SETTING]).toMatchObject({
      type: 'object',
      default: {},
      scope: 'application',
      additionalProperties: { anyOf: [{ type: 'string', enum: CHATS_TAG_TONES }, { type: 'string', pattern: expect.any(String) }] },
    });
    // each stored tone is described by the hue it paints, as the tag picker's swatch names it
    const hueName = (tone: (typeof CHATS_TAG_TONES)[number]): string => `${TONE_HUES[tone].charAt(0).toUpperCase()}${TONE_HUES[tone].slice(1)}.`;
    expect(DESKTOP_CONFIGURATION[CHATS_TAG_COLORS_SETTING]!.additionalProperties!.anyOf![0]!.enumDescriptions).toEqual(CHATS_TAG_TONES.map(hueName));
  });

  it('describes the custom form isTagColor takes, zero opacity refused', () => {
    const pattern = new RegExp(DESKTOP_CONFIGURATION[CHATS_TAG_COLORS_SETTING]!.additionalProperties!.anyOf![1]!.pattern!);
    for (const value of ['#00809a99', '#00809aff', '#00809a01', '#00809a10', '#00809a00', '#00809A99', '#00809a', 'teal']) expect(pattern.test(value), value).toBe(isTagColor(value));
  });

  // The tag picker, through main, is its only writer.
  it('refuses a settings page write', () => {
    expect(isDesktopSettingValue(CHATS_TAG_COLORS_SETTING, { docs: 'info' })).toBe(false);
  });
});

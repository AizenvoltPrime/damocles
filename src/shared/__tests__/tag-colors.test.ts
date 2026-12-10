import { describe, expect, it } from 'vitest';
import { HOST_TONES } from '../host-colors';
import { TAG_TONES, defaultTagColor, isTagColor, tagColorLook, tagColorOf, type TagColor } from '../tag-colors';
import { HUES } from '../themes/tokens';
import { TONE_HUES } from '../tone-hues';

describe('tag colors', () => {
  it('offers the host tones, then design and muted', () => {
    expect(TAG_TONES).toEqual([...HOST_TONES, 'design', 'muted']);
  });

  it.each([...TAG_TONES, '#00808099', '#000000ff'])('accepts %s', (value) => {
    expect(isTagColor(value)).toBe(true);
  });

  // A custom color lands in inline style, so it takes isHostColor's exact form and refuses zero opacity.
  it.each(['#008080', '#00A0A0FF', '#ffffff00', 'faint', 'custom', 'teal', '', '#00ff00ff;background:url(x)', ' #00ff00ff', undefined, null, 1, {}])('rejects %j', (value) => {
    expect(isTagColor(value)).toBe(false);
  });

  it('gives a name the same palette tone every time, and spreads names across the palette', () => {
    const names = ['auth', 'docs', 'release', 'spike', 'notes', 'review', 'bug', 'ui', 'api', 'later', 'Ελληνικά', ''];
    for (const name of names) {
      expect(TAG_TONES).toContain(defaultTagColor(name));
      expect(defaultTagColor(name)).toBe(defaultTagColor(name));
    }
    expect(new Set(names.map(defaultTagColor)).size).toBeGreaterThan(3);
  });

  it('reads a saved color first, then the default, and only from own keys', () => {
    const colors: Record<string, TagColor> = { docs: 'success' };
    expect(tagColorOf(colors, 'docs')).toBe('success');
    expect(tagColorOf(colors, 'auth')).toBe(defaultTagColor('auth'));
    expect(tagColorOf(colors, 'constructor')).toBe(defaultTagColor('constructor'));
    expect(tagColorOf(colors, '__proto__')).toBe(defaultTagColor('__proto__'));
  });

  // The stored names predate the hue tokens; each paints the hue its swatch is named after, whatever the theme's roles are.
  it('maps each stored tone to the hue its swatch names, one to one', () => {
    expect(TONE_HUES).toEqual({ accent: 'blue', success: 'green', warning: 'amber', danger: 'red', info: 'indigo', design: 'purple', muted: 'gray' });
    expect(TAG_TONES.map((tone) => TONE_HUES[tone])).toEqual([...HUES]);
  });

  it('paints a tone with its hue class and a custom color through its channels', () => {
    expect(TAG_TONES.map((tone) => tagColorLook(tone))).toEqual(HUES.map((hue) => ({ class: `d-hue-${hue}` })));
    expect(tagColorLook('#00809a99' as TagColor)).toEqual({ class: 'd-tone-custom', style: { '--host-rgb': '0 128 154', '--host-alpha': '0.6' } });
  });
});

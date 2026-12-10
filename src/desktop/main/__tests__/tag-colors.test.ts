import { describe, expect, it } from 'vitest';
import { CHATS_TAG_COLORS_SETTING } from '../../local-services/desktop-configuration';
import { TAG_TONES, defaultTagColor, tagColorOf, type TagTone } from '../../../shared/tag-colors';
import { MAX_TAG_COLORS, parseTagColors, saveTagColor, withTagColor } from '../tag-colors';

const otherThanDefault = (tag: string): TagTone => TAG_TONES.find((tone) => tone !== defaultTagColor(tag))!;

describe('the tag colors setting', () => {
  it('keeps only valid entries, so a hand-written mistake falls back to the default color', () => {
    const colors = parseTagColors({
      docs: 'success',
      design: '#00809a99',
      typo: 'purple',
      upper: '#00809A99',
      short: '#00809a',
      clear: '#00809a00',
      ' padded': 'info',
      '': 'info',
      ['x'.repeat(51)]: 'info',
      number: 7,
    });
    expect(colors).toEqual({ docs: 'success', design: '#00809a99' });
    expect(tagColorOf(colors, 'typo')).toBe(defaultTagColor('typo'));
  });

  it.each([undefined, null, 'success', ['success'], 3])('reads %j as no colors', (raw) => {
    expect(parseTagColors(raw)).toEqual({});
  });

  it('keeps at most MAX_TAG_COLORS entries, the same ones whatever order the file lists them in', () => {
    const entries = Array.from({ length: MAX_TAG_COLORS + 5 }, (_, index): [string, string] => [`t${index}`, 'info']);
    const kept = Object.keys(parseTagColors(Object.fromEntries(entries))).sort();
    expect(kept).toHaveLength(MAX_TAG_COLORS);
    expect(Object.keys(parseTagColors(Object.fromEntries([...entries].reverse()))).sort()).toEqual(kept);
  });

  it('sets a tag\'s color over the valid entries, and a tag set back to its default color loses its entry', () => {
    const docs = otherThanDefault('docs');
    expect(withTagColor({ docs: 'success', bad: 'nope', auth: 'info' }, 'docs', docs)).toEqual({ auth: 'info', docs });
    expect(withTagColor({ docs: 'success', auth: 'info' }, 'docs', defaultTagColor('docs'))).toEqual({ auth: 'info' });
    expect(withTagColor({ auth: 'info' }, 'docs', defaultTagColor('docs'))).toEqual({ auth: 'info' });
  });

  // Integer-like names enumerate first whatever order they were written in, so no rule may depend on the key order.
  it('never drops a color to make room: a tag with none is refused once MAX_TAG_COLORS tags have one, numeric names included', () => {
    const full = Object.fromEntries(Array.from({ length: MAX_TAG_COLORS }, (_, index): [string, string] => [String(index + 1), otherThanDefault(String(index + 1))]));
    expect(withTagColor(full, '2024', otherThanDefault('2024'))).toBeUndefined();
    expect(withTagColor(full, 'docs', otherThanDefault('docs'))).toBeUndefined();
    const recolored = withTagColor(full, '7', 'muted' === defaultTagColor('7') ? 'info' : 'muted');
    expect(Object.keys(recolored ?? {})).toHaveLength(MAX_TAG_COLORS);
    const freed = withTagColor(full, '7', defaultTagColor('7'));
    expect(freed).not.toHaveProperty('7');
    expect(withTagColor(freed, '2024', otherThanDefault('2024'))).toMatchObject({ 2024: otherThanDefault('2024') });
  });

  it('keeps the valid entries past MAX_TAG_COLORS a hand edit added', () => {
    const raw = Object.fromEntries(Array.from({ length: MAX_TAG_COLORS + 5 }, (_, index): [string, string] => [`t${index}`, otherThanDefault(`t${index}`)]));
    expect(Object.keys(withTagColor(raw, 't3', defaultTagColor('t3')) ?? {})).toHaveLength(MAX_TAG_COLORS + 4);
  });

  it('saves a pick inside the settings write and answers false, writing nothing new, for a tag past the limit', async () => {
    let value: unknown = Object.fromEntries(Array.from({ length: MAX_TAG_COLORS }, (_, index): [string, string] => [`t${index}`, otherThanDefault(`t${index}`)]));
    const settings = {
      updateWith: async (key: string, next: (current: unknown) => unknown) => {
        expect(key).toBe(CHATS_TAG_COLORS_SETTING);
        value = next(value);
      },
    };
    const before = value;
    expect(await saveTagColor(settings, 'docs', otherThanDefault('docs'))).toBe(false);
    expect(value).toBe(before);
    expect(await saveTagColor(settings, 't0', defaultTagColor('t0'))).toBe(true);
    expect(await saveTagColor(settings, 'docs', otherThanDefault('docs'))).toBe(true);
    expect(value).toMatchObject({ docs: otherThanDefault('docs') });
    expect(value).not.toHaveProperty('t0');
  });

  it('refuses a malformed tag or color', () => {
    expect(() => withTagColor({}, ' docs', 'info')).toThrow('Not a tag color');
    expect(() => withTagColor({}, 'docs', 'teal' as never)).toThrow('Not a tag color');
  });
});

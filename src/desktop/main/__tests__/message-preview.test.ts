import { describe, expect, it } from 'vitest';
import { MAX_MESSAGE_PREVIEW_LINES, MAX_OVERLAY_LABEL_LENGTH, MAX_OVERLAY_TEXT_LENGTH } from '../../preload/overlay-channels';
import { fittingLines, previewCount, previewLines } from '../message-preview';

const t = (message: string, ...args: string[]): string => message.replace(/\{(\d+)\}/g, (_match, index: string) => args[Number(index)]!);
const names = (count: number): string[] => Array.from({ length: count }, (_, index) => `f${index}.ts`);

describe('a message dialog\'s preview', () => {
  it('shows every line when they fit, else 7 then "and {0} more", as many as previewCount says', () => {
    expect(previewLines(names(MAX_MESSAGE_PREVIEW_LINES), t)).toEqual(names(8));
    expect(previewLines(names(12), t)).toEqual([...names(7), 'and 5 more']);
    expect([previewCount(3), previewCount(8), previewCount(9), previewCount(12)]).toEqual([3, 8, 7, 7]);
  });

  it('cuts each line to the dialog\'s bound', () => {
    const [line] = previewLines(['n'.repeat(MAX_OVERLAY_LABEL_LENGTH + 1)], t);
    expect(line).toBe(`${'n'.repeat(MAX_OVERLAY_LABEL_LENGTH - 1)}…`);
  });
});

describe('a list of as many lines as fit', () => {
  it('keeps whole lines within the dialog\'s text bound, then says how many more there are', () => {
    expect(fittingLines(names(20), t)).toEqual(names(20));
    const lines = names(2000);
    const shown = fittingLines(lines, t);
    expect(shown).toEqual([...lines.slice(0, shown.length - 1), `and ${2000 - (shown.length - 1)} more`]);
    expect(shown.join('\n').length).toBeGreaterThan(1700);
    expect(shown.join('\n').length).toBeLessThanOrEqual(MAX_OVERLAY_TEXT_LENGTH);
  });

  it('shows the start of a first line longer than the list', () => {
    const [first, ...rest] = fittingLines(['x'.repeat(5000), 'a.ts'], t);
    expect(first).toMatch(/^x{1000,}…$/);
    expect(rest).toEqual(['and 1 more']);
  });
});

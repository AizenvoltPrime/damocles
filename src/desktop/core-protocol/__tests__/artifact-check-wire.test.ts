import { describe, expect, it } from 'vitest';
import { MAX_STATE_KEY_CHARS, MAX_STATE_KEYS, STATE_QUOTA_BYTES } from '../../../shared/artifact-page-api';
import { INVALID } from '../schema';
import { CORE_TO_MAIN, MAIN_TO_CORE } from '../messages';

const ARTIFACT = '0190a0b1-0000-7000-8000-000000000701.board';
const violation = { id: 'color-contrast', impact: 'serious', help: 'Elements must meet minimum color contrast ratio thresholds', selectors: ['p.muted'] };

describe('the page output core reads from artifacts.check', () => {
  const result = CORE_TO_MAIN.requests['artifacts.check'].result;

  it('takes console lines, serious and critical violations, a timeout and a thumbnail within the bounds', () => {
    const answer = { errors: ['Uncaught TypeError: x'], violations: [violation, { ...violation, id: 'button-name', impact: 'critical' }], timedOut: true, thumbnail: new Uint8Array([0xff, 0xd8]) };
    expect(result(answer)).toEqual(answer);
  });

  it('refuses a moderate or minor violation, a bad rule id, and anything past a bound', () => {
    const page = { errors: [], violations: [violation] };
    expect(result({ ...page, violations: [{ ...violation, impact: 'moderate' }] })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, impact: 'minor' }] })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, id: 'Color Contrast' }] })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, id: 'x'.repeat(65) }] })).toBe(INVALID);
    expect(result({ ...page, violations: Array.from({ length: 21 }, () => violation) })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, help: 'h'.repeat(201) }] })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, selectors: Array.from({ length: 6 }, () => 'a') }] })).toBe(INVALID);
    expect(result({ ...page, violations: [{ ...violation, selectors: ['a'.repeat(201)] }] })).toBe(INVALID);
    expect(result({ ...page, errors: Array.from({ length: 21 }, () => 'e') })).toBe(INVALID);
    expect(result({ ...page, errors: ['e'.repeat(501)] })).toBe(INVALID);
    expect(result({ ...page, thumbnail: new Uint8Array(64 * 1024 + 1) })).toBe(INVALID);
  });
});

describe('artifacts.render', () => {
  const render = CORE_TO_MAIN.requests['artifacts.render'];
  const request = { panelId: 'panel-1', artifactId: ARTIFACT, media: { colorScheme: 'light', reducedMotion: 'no-preference', forcedColors: 'none', contrast: 'no-preference', reducedTransparency: 'no-preference' }, maxSide: 1568, quality: 80 };

  it('asks one width of 320 to 2560 px', () => {
    expect(render.params({ ...request, width: 320 })).toEqual({ ...request, width: 320 });
    expect(render.params({ ...request, width: 319 })).toBe(INVALID);
    expect(render.params({ ...request, width: 2561 })).toBe(INVALID);
  });
});

describe('the saved state artifacts.check and artifacts.render carry', () => {
  const check = CORE_TO_MAIN.requests['artifacts.check'].params;
  const render = CORE_TO_MAIN.requests['artifacts.render'].params;
  const base = { panelId: 'panel-1', artifactId: ARTIFACT };
  const renderBase = { ...base, width: 390, media: { colorScheme: 'light', reducedMotion: 'no-preference', forcedColors: 'none', contrast: 'no-preference', reducedTransparency: 'no-preference' }, maxSide: 1568, quality: 80 };
  const both = (state: unknown): unknown[] => [check({ ...base, state }), render({ ...renderBase, state })];

  it('takes none, or [key, json] pairs up to the key count and the quota', () => {
    expect(check(base)).toEqual(base);
    expect(both([['rows', '["a"]'], ['done', 'true']])).toEqual([{ ...base, state: [['rows', '["a"]'], ['done', 'true']] }, { ...renderBase, state: [['rows', '["a"]'], ['done', 'true']] }]);
    const most = Array.from({ length: MAX_STATE_KEYS }, (_, at) => [`k${at}`, '1']);
    expect(check({ ...base, state: most })).not.toBe(INVALID);
    expect(check({ ...base, state: [['a', 'x'.repeat(STATE_QUOTA_BYTES - 1)]] })).not.toBe(INVALID);
  });

  it('refuses a snapshot past a bound, a bad key, a key twice or an entry that is not a pair', () => {
    const over = [
      Array.from({ length: MAX_STATE_KEYS + 1 }, (_, at) => [`k${at}`, '1']),
      [['a', 'x'.repeat(STATE_QUOTA_BYTES)]],
      [['a', 'x'.repeat(STATE_QUOTA_BYTES / 2)], ['b', 'x'.repeat(STATE_QUOTA_BYTES / 2)]],
      [['', '1']],
      [['k'.repeat(MAX_STATE_KEY_CHARS + 1), '1']],
      [['a\n', '1']],
      [['a', '1'], ['a', '2']],
      [['a', 1]],
      [['a', '1', 'b']],
      [['a']],
      { a: '1' },
      ['a'],
    ];
    for (const state of over) expect(both(state)).toEqual([INVALID, INVALID]);
  });
});

describe('artifacts.fixWithAgent', () => {
  const fix = MAIN_TO_CORE.requests['artifacts.fixWithAgent'];

  it('carries 1 to 20 lines of at most 500 characters, and answers sent or a LocalizedText refusal', () => {
    expect(fix.params({ panelId: 'panel-1', artifactId: ARTIFACT, lines: ['e'] })).toEqual({ panelId: 'panel-1', artifactId: ARTIFACT, lines: ['e'] });
    expect(fix.params({ panelId: 'panel-1', artifactId: ARTIFACT, lines: [] })).toBe(INVALID);
    expect(fix.params({ panelId: 'panel-1', artifactId: ARTIFACT, lines: Array.from({ length: 21 }, () => 'e') })).toBe(INVALID);
    expect(fix.params({ panelId: 'panel-1', artifactId: ARTIFACT, lines: ['e'.repeat(501)] })).toBe(INVALID);
    expect(fix.params({ panelId: 'panel-1', artifactId: '../x', lines: ['e'] })).toBe(INVALID);
    expect(fix.result({ sent: 'composer' })).toEqual({ sent: 'composer' });
    expect(fix.result({ refused: { message: 'This chat cannot open that artifact.' } })).toEqual({ refused: { message: 'This chat cannot open that artifact.' } });
    expect(fix.result({ refused: 'text' })).toBe(INVALID);
  });
});

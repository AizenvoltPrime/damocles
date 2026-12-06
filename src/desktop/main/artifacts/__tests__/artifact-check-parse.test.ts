import { describe, expect, it, vi } from 'vitest';

const logged = vi.hoisted(() => vi.fn());
vi.mock('../../../../core/logger', async (importOriginal) => ({ ...await importOriginal<object>(), log: logged }));

import { MAX_AXE_SELECTOR_CHARS, MAX_AXE_VIOLATIONS, MAX_CONSOLE_ERRORS, MAX_CONSOLE_LINE_CHARS } from '../../../../shared/artifact-check';
import { CORE_TO_MAIN } from '../../../core-protocol/messages';
import { INVALID } from '../../../core-protocol/schema';
import { artifactCheckResult, parseAxeViolations, parseConsoleLines } from '../artifact-check-parse';

const violation = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#save'], ...extra });

describe('parseAxeViolations', () => {
  it('keeps a well-formed serious or critical violation as it is', () => {
    expect(parseAxeViolations([violation(), violation({ id: 'color-contrast', impact: 'serious', selectors: ['p.muted', 'span'] })])).toEqual([
      { id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#save'] },
      { id: 'color-contrast', impact: 'serious', help: 'Buttons must have discernible text', selectors: ['p.muted', 'span'] },
    ]);
  });

  it('keeps at most 20 of too many violations', () => {
    expect(parseAxeViolations(Array.from({ length: 50 }, () => violation()))).toHaveLength(MAX_AXE_VIOLATIONS);
  });

  it('drops a violation whose rule id is not lowercase letters, digits and hyphens of 1 to 64, and fills from the rest', () => {
    const bad = ['', 'Button-Name', 'button_name', 'a'.repeat(65), 'rule id', 'x\u202e', 7, null];
    const parsed = parseAxeViolations([...bad.map((id) => violation({ id })), ...Array.from({ length: 25 }, (_, index) => violation({ id: `rule-${index}` }))])!;
    expect(parsed).toHaveLength(MAX_AXE_VIOLATIONS);
    expect(parsed[0]!.id).toBe('rule-0');
    expect(parseAxeViolations([violation({ id: 'a'.repeat(64) })])).toHaveLength(1);
  });

  it('drops moderate, minor and any other impact', () => {
    expect(parseAxeViolations(['moderate', 'minor', 'Critical', null, undefined, 1].map((impact) => violation({ impact })))).toEqual([]);
  });

  it('shows the controls of long help text and cuts it to 200 between pieces', () => {
    const [long] = parseAxeViolations([violation({ help: `Fix\u202e this\n${'h'.repeat(1000)}` })])!;
    expect(long!.help.startsWith('Fix\\u{202E} this\\u{A}hh')).toBe(true);
    expect(long!.help).toHaveLength(200);
    const [escapes] = parseAxeViolations([violation({ help: '\u0007'.repeat(100) })])!;
    // never inside an escape: 200 / 5 whole `\u{7}`s
    expect(escapes!.help).toBe('\\u{7}'.repeat(40));
  });

  it('keeps at most 5 selectors, each through visibleText and cut to 200, never refusing a long one', () => {
    const [many] = parseAxeViolations([violation({ selectors: Array.from({ length: 9 }, (_, index) => `#b${index}`) })])!;
    expect(many!.selectors).toEqual(['#b0', '#b1', '#b2', '#b3', '#b4']);
    const [long] = parseAxeViolations([violation({ selectors: [`div\u2066${'.c'.repeat(500)}`] })])!;
    expect(long!.selectors[0]!.startsWith('div\\u{2066}.c')).toBe(true);
    expect(long!.selectors[0]).toHaveLength(MAX_AXE_SELECTOR_CHARS);
  });

  it('skips non-object junk and drops a violation with a malformed help or selector list, keeping only string selectors', () => {
    expect(parseAxeViolations([null, 'button-name', 7, [], violation({ help: 42 }), violation({ selectors: '#save' }), violation({ selectors: [1, { s: 'x' }, '#ok', null] })])).toEqual([
      { id: 'button-name', impact: 'critical', help: 'Buttons must have discernible text', selectors: ['#ok'] },
    ]);
  });

  it('answers undefined for a scan whose answer is not a list', () => {
    for (const raw of [undefined, null, 'violations', { violations: [] }]) expect(parseAxeViolations(raw)).toBeUndefined();
  });
});

describe('parseConsoleLines', () => {
  it('keeps the first 20 strings, each through visibleText and cut to 500, and drops non-strings', () => {
    const lines = parseConsoleLines([7, null, 'Uncaught Error: boom\u202e', { text: 'x' }, 'y'.repeat(10_000), ...Array.from({ length: 30 }, (_, index) => `error ${index}`)]);
    expect(lines).toHaveLength(MAX_CONSOLE_ERRORS);
    expect(lines[0]).toBe('Uncaught Error: boom\\u{202E}');
    expect(lines[1]).toBe('y'.repeat(MAX_CONSOLE_LINE_CHARS));
    expect(parseConsoleLines('not a list')).toEqual([]);
  });
});

describe('artifactCheckResult', () => {
  const junk = '\u0007'.repeat(10_000);
  // a run at every bound and past it: every line, help and selector over-long, more of everything than the wire takes
  const maximal = {
    lines: Array.from({ length: 50 }, () => junk),
    violations: Array.from({ length: 50 }, (_, index) => violation({ id: `rule-${index}`, help: junk, selectors: Array.from({ length: 9 }, () => junk) })),
    frame: new Uint8Array([1]),
  };

  it("passes core's parser of artifacts.check at every bound, its thumbnail the frame's JPEG", () => {
    const thumbnail = vi.fn(() => new Uint8Array([0xff, 0xd8, 0xff]));
    const result = artifactCheckResult(maximal, thumbnail);
    expect(thumbnail).toHaveBeenCalledWith(maximal.frame);
    expect(result.errors).toHaveLength(MAX_CONSOLE_ERRORS);
    expect(result.violations).toHaveLength(MAX_AXE_VIOLATIONS);
    expect(CORE_TO_MAIN.requests['artifacts.check'].result(result)).not.toBe(INVALID);
  });

  it('answers the lines and no violations when the scan failed', () => {
    const result = artifactCheckResult({ lines: ['Uncaught Error: boom'], frame: new Uint8Array([1]) }, () => undefined);
    expect(result).toEqual({ errors: ['Uncaught Error: boom'], violations: [] });
  });

  it('answers the lines and no violations for a malformed scan answer, logging it once', () => {
    logged.mockClear();
    const result = artifactCheckResult({ lines: ['Uncaught Error: boom'], violations: { violations: [violation()] }, frame: new Uint8Array([1]) }, () => undefined);
    expect(result).toEqual({ errors: ['Uncaught Error: boom'], violations: [] });
    expect(logged).toHaveBeenCalledOnce();
    expect(CORE_TO_MAIN.requests['artifacts.check'].result(result)).not.toBe(INVALID);
  });

  it('leaves the thumbnail out when the frame makes none', () => {
    expect(artifactCheckResult(maximal, () => undefined)).not.toHaveProperty('thumbnail');
  });

  it('answers a timed-out run with its lines alone, never reading a scan or a frame', () => {
    const thumbnail = vi.fn();
    const result = artifactCheckResult({ lines: ['Uncaught RangeError: too much recursion'], timedOut: true }, thumbnail);
    expect(result).toEqual({ errors: ['Uncaught RangeError: too much recursion'], violations: [], timedOut: true });
    expect(thumbnail).not.toHaveBeenCalled();
    expect(CORE_TO_MAIN.requests['artifacts.check'].result(result)).not.toBe(INVALID);
  });
});

import { describe, expect, it } from 'vitest';

import { BUILTIN_PALETTES } from '../builtin';
import { colorMix, deltaE, formatHex, fromOklch, parseHex, toOklch } from '../color';
import {
  AVATAR_GROUNDS, backdropColor, backdropLabel, backdropTokens, checkPalette, contrast, contrastPairs, describeIssue, issueBackdrop, kindOfBackground, type ColorReader, type ContrastIssue,
} from '../contrast';
import { LOOK_KINDS, type ThemePalette, type TokenName } from '../tokens';

describe('color', () => {
  it('reads and writes #rrggbb and #rrggbbaa', () => {
    expect(parseHex('#FF0000')).toEqual([1, 0, 0, 1]);
    expect(parseHex('#00000080')![3]).toBeCloseTo(128 / 255);
    expect(parseHex('#fff')).toBeUndefined();
    expect(parseHex('red')).toBeUndefined();
    expect(formatHex([1, 0.5, 0, 1])).toBe('#ff8000');
    expect(formatHex([0, 0, 0, 0.5])).toBe('#00000080');
  });

  it.each(['#0b0f14', '#4cc2ff', '#cd333a', '#ffffff', '#000000', '#7a3fd1'])('round-trips %s through OKLCH', (hex) => {
    expect(formatHex(fromOklch(toOklch(parseHex(hex)!)))).toBe(hex);
  });

  it('keeps lightness and hue and lowers chroma to fit the gamut', () => {
    const lch = { l: 0.7, c: 0.4, h: 140 };
    const fitted = toOklch(fromOklch(lch));
    expect(fitted.l).toBeCloseTo(0.7, 2);
    expect(fitted.h).toBeCloseTo(140, 0);
    expect(fitted.c).toBeLessThan(0.4);
  });

  it('measures OKLab deltaE on the 0 to 100 scale', () => {
    expect(deltaE(parseHex('#000000')!, parseHex('#ffffff')!)).toBeCloseTo(100, 0);
    expect(deltaE(parseHex('#4cc2ff')!, parseHex('#4cc2ff')!)).toBe(0);
  });
});

describe('kindOfBackground', () => {
  it('is light above luminance 0.4, ignoring alpha', () => {
    // #a9a9a9 has luminance 0.397 and #aaaaaa 0.402
    expect(kindOfBackground('#a9a9a9')).toBe('dark');
    expect(kindOfBackground('#aaaaaa')).toBe('light');
    expect(kindOfBackground('#aaaaaa00')).toBe('light');
    expect(kindOfBackground([0xaa / 255, 0xaa / 255, 0xaa / 255, 1])).toBe('light');
  });
});

describe.each(LOOK_KINDS)('checkPalette on the %s palette', (kind) => {
  const builtin = BUILTIN_PALETTES[kind];
  const read: ColorReader = (token) => parseHex(builtin[token] ?? '');

  it('passes the built-in palette', () => {
    expect(checkPalette(builtin, kind)).toEqual([]);
  });

  // Each rule's first pair, its text set to the color it sits on, must fail as that rule.
  it.each([...new Set(contrastPairs(kind).map((pair) => pair.rule))])('reports a broken %s pair', (rule) => {
    const pair = contrastPairs(kind).find((p) => p.rule === rule)!;
    const broken: ThemePalette = { ...builtin, [pair.fg]: formatHex(backdropColor(pair.bg, read)!) };
    const issue = checkPalette(broken, kind).find((i) => i.rule === rule && i.fg === pair.fg);
    expect(issue).toBeDefined();
    expect(issue!.ratio).toBeLessThan(pair.min);
    expect(issue!.severity).toBe(rule === 'fill' || rule === 'switch-knob' ? 'warning' : 'error');
  });

  it('reports a missing, malformed or translucent text token as a format error', () => {
    const rest = Object.fromEntries(Object.entries(builtin).filter(([token]) => token !== '--d-muted'));
    const issues = checkPalette({ ...rest, '--d-faint': '#7f8b9980', '--d-text': 'white' } as ThemePalette, kind);
    expect(issues.filter((issue) => issue.rule === 'format').map((issue) => issue.fg).sort()).toEqual(['--d-faint', '--d-muted', '--d-text']);
  });

  it('checks the switch knob on its track, --d-faint-fill, and never on faint text', () => {
    const knob = (palette: ThemePalette): string[] => checkPalette(palette, kind).filter((issue) => issue.rule === 'switch-knob').map((issue) => issue.bg);
    expect(knob({ ...builtin, '--d-faint-fill': builtin['--d-on-accent']! })).toEqual(['--d-faint-fill']);
    expect(knob({ ...builtin, '--d-faint': builtin['--d-on-accent']! })).toEqual([]);
  });

  it('composites a tint over its surface as CSS does', () => {
    const tint = backdropColor({ layer: '--d-accent-fill', alpha: 0.22, over: '--d-panel' }, read)!;
    const expected = colorMix(read('--d-accent-fill', true)!, 0.22, read('--d-panel', true)!);
    expect(formatHex(tint)).toBe(formatHex(expected));
  });

  it('checks the status strip\'s label color on the hover surface its Compass and background-task pills paint', () => {
    const issues = checkPalette({ ...builtin, '--d-status-text': builtin['--d-hover']! }, kind);
    expect(issues.filter((issue) => issue.fg === '--d-status-text').map((issue) => `${issue.rule} ${issue.bg}`)).toContain('hover-text --d-hover');
  });

  it('checks the run status row\'s and thinking block\'s text on the chat background, and the thinking button\'s on its hover', () => {
    const run = checkPalette({ ...builtin, '--d-run-hint': builtin['--d-bg']!, '--d-thinking-text': builtin['--d-bg']! }, kind);
    expect(run.filter((issue) => issue.fg === '--d-run-hint' || issue.fg === '--d-thinking-text').map((issue) => `${issue.fg} ${issue.rule} ${issue.bg}`))
      .toEqual(expect.arrayContaining(['--d-run-hint text --d-bg', '--d-thinking-text text --d-bg']));
    const hovered = checkPalette({ ...builtin, '--d-thinking-label': builtin['--d-hover']!, '--d-thinking-time': builtin['--d-hover']! }, kind);
    expect(hovered.filter((issue) => issue.rule === 'hover-text').map((issue) => issue.fg).sort()).toEqual(['--d-thinking-label', '--d-thinking-time']);
  });

  it('checks what each pane and header draws on it once a look sets it, and nothing more while it shows its surface', () => {
    const muted = builtin['--d-muted']!;
    const following = checkPalette({ ...builtin, '--d-muted': builtin['--d-bg']! }, kind);
    expect(following.length).toBeGreaterThan(0);
    expect(following.filter((issue) => issue.bg.includes('--d-pane-'))).toEqual([]);
    const set = checkPalette({ ...builtin, '--d-pane-sidebar': muted, '--d-pane-editor': builtin['--s-kw']!, '--d-pane-terminal': builtin['--d-ansi-2']!, '--d-pane-chat': builtin['--d-status-cache']!, '--d-pane-chat-header': muted }, kind);
    const named = set.map((issue) => `${issue.fg} ${issue.rule} ${issue.bg}`);
    expect(named).toEqual(expect.arrayContaining([
      '--d-muted text --d-pane-sidebar', '--s-kw text --d-pane-editor', '--d-ansi-2 ansi --d-pane-terminal', '--d-status-cache text --d-pane-chat', '--d-muted text --d-pane-chat-header',
    ]));
    expect(named.filter((name) => name.endsWith(' --d-pane-titlebar'))).toEqual([]);
    // a tag's hue dot on a pane is a mark, which only warns below 3:1
    const warnings = set.filter((issue) => issue.severity === 'warning');
    expect(warnings.every((issue) => issue.rule === 'fill' && issue.fg.startsWith('--d-hue-') && issue.bg.startsWith('--d-pane-'))).toBe(true);
  });

  // plain --d-faint-text and the host chip's --d-warning-text on a plain panel are drawn only on panes and headers
  it('checks a pane\'s pair that no surface has on the surface the pane shows, once for every pane that shows it', () => {
    const named = (palette: ThemePalette): string[] => checkPalette(palette, kind).map((issue) => `${issue.fg} ${issue.rule} ${issue.bg}`);
    const faint = named({ ...builtin, '--d-faint-text': builtin['--d-bg']! });
    expect(faint.filter((name) => name.startsWith('--d-faint-text text ')).sort()).toEqual(['--d-faint-text text --d-bg', '--d-faint-text text --d-panel']);
    expect(faint.filter((name) => name.includes('--d-pane-'))).toEqual([]);
    const warning = named({ ...builtin, '--d-warning-text': builtin['--d-panel']! });
    expect(warning.filter((name) => name.startsWith('--d-warning-text text '))).toEqual(['--d-warning-text text --d-panel']);
    expect(warning.filter((name) => name.includes('--d-pane-'))).toEqual([]);
  });

  it('checks the host chip\'s and window controls\' text on an overridden title bar, their trusted backdrop', () => {
    const issues = checkPalette({ ...builtin, '--d-pane-titlebar': builtin['--d-warning-text']! }, kind);
    const named = issues.filter((issue) => issue.bg === '--d-pane-titlebar').map((issue) => `${issue.fg} ${issue.rule}`);
    expect(named).toEqual(expect.arrayContaining(['--d-warning-text text', '--d-muted text']));
  });

  it('checks a pressed minimize or maximize label on its press color over the title bar\'s', () => {
    const named = (palette: ThemePalette): string[] => checkPalette(palette, kind).filter((issue) => issue.bg.startsWith('--d-border2 over ')).map((issue) => `${issue.fg} ${issue.bg}`);
    expect(named(builtin)).toEqual([]);
    // a see-through press color lets the title bar's own color decide what the label reads on
    expect(named({ ...builtin, '--d-border2': `${builtin['--d-border2']}20`, '--d-pane-titlebar': builtin['--d-text']! })).toEqual(['--d-text --d-border2 over --d-pane-titlebar']);
    // a title bar showing its panel color is checked as the panel
    expect(named({ ...builtin, '--d-border2': `${builtin['--d-border2']}20`, '--d-panel': builtin['--d-text']!, '--d-pane-titlebar': builtin['--d-text']! })).toEqual(['--d-text --d-border2 over --d-panel']);
  });

  it('checks the pressed close button\'s label on its press color, and reports a palette without one', () => {
    const named = (palette: ThemePalette): string[] => checkPalette(palette, kind).filter((issue) => issue.fg === '--d-on-danger').map((issue) => `${issue.rule} ${issue.bg}`);
    expect(named(builtin)).toEqual([]);
    expect(named({ ...builtin, '--d-danger-press': builtin['--d-on-danger']! })).toEqual(['on-fill --d-danger-press']);
    const rest = Object.fromEntries(Object.entries(builtin).filter(([token]) => token !== '--d-danger-press')) as ThemePalette;
    expect(checkPalette(rest, kind).filter((issue) => issue.rule === 'format').map((issue) => issue.fg)).toEqual(['--d-danger-press']);
  });

  it('reports a translucent pane or header override as a format error, as a translucent card', () => {
    const issues = checkPalette({ ...builtin, '--d-pane-sidebar': `${builtin['--d-panel']}80`, '--d-pane-terminal-header': `${builtin['--d-panel']}80` }, kind);
    expect(issues.filter((issue) => issue.rule === 'format').map((issue) => issue.fg).sort()).toEqual(['--d-pane-sidebar', '--d-pane-terminal-header']);
  });

  it('names a failing project letter\'s ground, a pane showing its surface as that surface, once per ground color', () => {
    const forced: ThemePalette = { ...builtin, '--d-avatar-l': kind === 'dark' ? '0.5' : '0.7' };
    const avatar = (palette: ThemePalette): ContrastIssue[] => checkPalette(palette, kind).filter((issue) => issue.rule === 'avatar');
    const grounds = [...AVATAR_GROUNDS.map(backdropLabel), '--d-panel'];
    const named = avatar(forced).map((issue) => issue.bg);
    expect(named.length).toBeGreaterThan(1);
    expect(named.filter((bg) => !grounds.includes(bg))).toEqual([]);
    // the sidebar and title bar show --d-panel, so their letters fail there once
    expect(named).toContain('--d-panel');
    expect(named.filter((bg) => bg.startsWith('--d-pane-'))).toEqual([]);
    for (const issue of avatar(forced)) expect(issueBackdrop(issue, kind), issue.bg).toEqual(backdropTokens(AVATAR_GROUNDS.find((ground) => backdropLabel(ground) === issue.bg) ?? { token: '--d-panel' }));
    // an overridden pane is named as itself; one showing another ground's color is reported once, as the first ground
    const sidebar = avatar({ ...forced, '--d-pane-sidebar': kind === 'dark' ? '#202020' : '#f0f0f0', '--d-pane-titlebar': builtin['--d-card']! }).map((issue) => issue.bg);
    expect(sidebar).toEqual(expect.arrayContaining(['--d-pane-sidebar', '--d-pane-titlebar']));
    expect(sidebar).not.toContain('--d-card');
    expect(sidebar).not.toContain('--d-panel');
  });

  it('describes an issue with its ratio and need', () => {
    const issue = checkPalette({ ...builtin, '--d-muted': builtin['--d-bg']! }, kind).find((i) => i.fg === ('--d-muted' as TokenName))!;
    expect(describeIssue(issue)).toMatch(/^--d-muted on --d-\w+: 1\.\d\d \(needs 4\.5\)$/);
    expect(contrast(builtin['--d-muted']!, builtin['--d-bg']!)).toBeGreaterThan(4.5);
  });
});

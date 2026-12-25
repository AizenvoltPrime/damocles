import { describe, it, expect } from 'vitest';
import en from '../locales/en.json' with { type: 'json' };
import el from '../locales/el.json' with { type: 'json' };
import connectFailureEn from '@shared/locales/connect-failure.en.json' with { type: 'json' };
import connectFailureEl from '@shared/locales/connect-failure.el.json' with { type: 'json' };
import nlsEn from '../../../../package.nls.json' with { type: 'json' };
import nlsEl from '../../../../package.nls.el.json' with { type: 'json' };
import l10nEn from '../../../../l10n/bundle.l10n.json' with { type: 'json' };
import l10nEl from '../../../../l10n/bundle.l10n.el.json' with { type: 'json' };
import shellEn from '../../../desktop/shell/locales/en.json' with { type: 'json' };
import shellEl from '../../../desktop/shell/locales/el.json' with { type: 'json' };
import { BUILTIN_EXAMPLE_IDS, BUILTIN_THEME_ID, BUILTIN_THEME_IDS, BUILTIN_THEME_NAMES, SYSTEM_THEME_ID } from '@shared/themes/builtin';

/**
 * Both locale bundles checked as data rather than through a rendered component.
 *
 * A key present in one locale and missing from the other renders as its own dotted path, and a
 * translated string is only reachable through the component that happens to use it. Reading the JSON
 * covers every string, including the ones no test mounts.
 */

type Tree = { [key: string]: string | Tree };

/** Every leaf in the bundle, keyed by its dotted path, so a failure names the key. */
function flatten(bundle: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (node: Tree, prefix: string): void => {
    for (const [key, value] of Object.entries(node)) {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      if (typeof value === 'string') out.set(path, value);
      else walk(value, path);
    }
  };
  walk(bundle as Tree, '');
  return out;
}

const EN = flatten({ ...en, connectFailure: connectFailureEn });
const EL = flatten({ ...el, connectFailure: connectFailureEl });

/** package.nls.*.json holds the strings VS Code itself renders (setting titles, command names). They
 *  are a second pair of bundles with the same failure mode, so they get the same checks. */
const NLS_EN = flatten(nlsEn);
const NLS_EL = flatten(nlsEl);

/** `vscode.l10n.t` falls back to the message literal, so a key missing here shows a Greek user English
 *  rather than failing. Same checks again. */
const L10N_EN = flatten(l10nEn);
const L10N_EL = flatten(l10nEl);

describe('locale parity', () => {
  it('carries the same key set in both locales', () => {
    const missingFromEl = [...EN.keys()].filter((key) => !EL.has(key));
    const missingFromEn = [...EL.keys()].filter((key) => !EN.has(key));

    expect({ missingFromEl, missingFromEn }).toEqual({ missingFromEl: [], missingFromEn: [] });
  });

  it('keeps every interpolation placeholder identical between the two locales', () => {
    // A placeholder dropped in translation renders the sentence with the fact missing and no error.
    const placeholders = (value: string): string[] => (value.match(/\{[a-zA-Z]+\}/g) ?? []).sort();

    const mismatched = [...EN]
      .filter(([key, value]) => String(placeholders(value)) !== String(placeholders(EL.get(key) ?? '')))
      .map(([key]) => key);

    expect(mismatched).toEqual([]);
  });

  it.each([['en', EN], ['el', EL]] as const)('has no em dash anywhere in %s', (_locale, strings) => {
    const offenders = [...strings].filter(([, value]) => value.includes('\u2014')).map(([key]) => key);

    expect(offenders).toEqual([]);
  });
});

/** The desktop shell (tab strip, project list, toasts) has its own pair, with the webview's named placeholders. */
const SHELL_EN = flatten(shellEn);
const SHELL_EL = flatten(shellEl);

describe('shell locale parity', () => {
  it('carries the same key set in both locales', () => {
    const missingFromEl = [...SHELL_EN.keys()].filter((key) => !SHELL_EL.has(key));
    const missingFromEn = [...SHELL_EL.keys()].filter((key) => !SHELL_EN.has(key));

    expect({ missingFromEl, missingFromEn }).toEqual({ missingFromEl: [], missingFromEn: [] });
  });

  it('keeps every placeholder and translates every string that has words', () => {
    const placeholders = (value: string): string[] => (value.match(/{[a-zA-Z]+}/g) ?? []).sort();
    const mismatched = [...SHELL_EN].filter(([key, value]) => String(placeholders(value)) !== String(placeholders(SHELL_EL.get(key) ?? '')));
    // Only a pure placeholder pattern such as "{title}, {project}", Greek's loanwords «agent» and «token», or the byte units Greek writes as English does (KB, MB, GB), may read the same in both.
    const untranslated = [...SHELL_EN].filter(([key, value]) => SHELL_EL.get(key) === value && /[a-zA-Z]{2,}/.test(value.replace(/{[a-zA-Z]+}|\b(sub)?agents?\b|\btokens?\b|\b[KMG]B\b/gi, '')));

    expect({ mismatched, untranslated }).toEqual({ mismatched: [], untranslated: [] });
  });

  it('has no em dash in either locale', () => {
    const offenders = [...SHELL_EN, ...SHELL_EL].filter(([, value]) => value.includes('—')).map(([key]) => key);

    expect(offenders).toEqual([]);
  });
});

describe.each([
  ['package.nls', NLS_EN, NLS_EL],
  ['l10n bundle', L10N_EN, L10N_EL],
])('%s parity', (_name, english, greek) => {
  it('carries the same key set in both locales', () => {
    const missingFromEl = [...english.keys()].filter((key) => !greek.has(key));
    const missingFromEn = [...greek.keys()].filter((key) => !english.has(key));

    expect({ missingFromEl, missingFromEn }).toEqual({ missingFromEl: [], missingFromEn: [] });
  });

  it('keeps every numbered placeholder identical between the two locales', () => {
    // These bundles interpolate by position (`{0}`), so a dropped index drops the error text with it.
    const placeholders = (value: string): string[] => (value.match(/\{\d+\}/g) ?? []).sort();

    const mismatched = [...english]
      .filter(([key, value]) => String(placeholders(value)) !== String(placeholders(greek.get(key) ?? '')))
      .map(([key]) => key);

    expect(mismatched).toEqual([]);
  });

  it('has no em dash in either locale', () => {
    const offenders = [...english, ...greek].filter(([, value]) => value.includes('\u2014')).map(([key]) => key);

    expect(offenders).toEqual([]);
  });
});

describe('key order', () => {
  it.each([
    ['webview', EN, EL],
    ['shell', SHELL_EN, SHELL_EL],
    ['l10n bundle', L10N_EN, L10N_EL],
  ] as const)('lists the %s keys in the same order in both locales, so the two files pair up line by line', (_name, english, greek) => {
    const firstApart = [...english.keys()].findIndex((key, index) => [...greek.keys()][index] !== key);

    expect(firstApart === -1 ? undefined : [...english.keys()][firstApart]).toBeUndefined();
  });
});

describe('built-in theme names', () => {
  it('lists every built-in id, the packed examples included, with its English name', () => {
    expect([...BUILTIN_THEME_IDS].sort()).toEqual([BUILTIN_THEME_ID, SYSTEM_THEME_ID, ...BUILTIN_EXAMPLE_IDS].sort());
  });

  // main and core translate the English name; the chat page names each by id, in the words main's bundle uses
  it.each(BUILTIN_THEME_IDS)('names %s in every catalog that shows it', (id) => {
    const name = BUILTIN_THEME_NAMES[id];
    expect(L10N_EN.get(name)).toBe(name);
    expect(L10N_EL.get(name)?.trim()).toBeTruthy();
    expect(EN.get(`themeAgent.builtinName.${id}`)).toBe(name);
    expect(EL.get(`themeAgent.builtinName.${id}`)).toBe(L10N_EL.get(name));
  });
});

describe('tool status copy', () => {
  it('names an unrecorded outcome the same way on the card and in the overlay', () => {
    // The card and the overlay are two views of one call, one click apart, so one wording each.
    expect(EN.get('toolCall.outcomeUnrecorded')).toBeTruthy();
    expect(EL.get('toolCall.outcomeUnrecorded')).toBeTruthy();
    expect(EN.get('toolOverlay.statusUnrecorded')).toBe(EN.get('toolCall.outcomeUnrecorded'));
    expect(EL.get('toolOverlay.statusUnrecorded')).toBe(EL.get('toolCall.outcomeUnrecorded'));
  });
});

describe('MCP copy', () => {
  it('names the source ids the way the source ids are spelled', () => {
    // `claude-local` and `damocles-local` both put the tool first. A key that flipped the word order
    // for one of them made the pair read as two different concepts.
    expect(EN.has('mcp.fromClaudeLocal')).toBe(true);
    expect(EN.has('mcp.fromDamoclesLocal')).toBe(true);
    expect(EN.has('mcp.fromLocalDamocles')).toBe(false);
  });

  it('has the leak warning as a title plus an instruction, interpolating the path once', () => {
    expect(EN.get('mcp.localMcpUnignoredTitle')).toBeTruthy();
    for (const strings of [EN, EL]) {
      const body = strings.get('mcp.localMcpUnignored')!;
      expect(body.match(/\{line\}/g)).toHaveLength(1);
      // The path arrives through the interpolation, so neither locale restates it as a literal.
      expect(body).not.toContain('.damocles/mcp.local.json');
      expect(body).toContain('.gitignore');
    }
  });

  it('names what the reload button re-reads', () => {
    for (const strings of [EN, EL]) {
      expect(strings.get('mcp.reloadConfigTitle')).toContain('~/.claude.json');
    }
  });

  it('uses one Greek word for "server" across the two shadowing messages', () => {
    // Both can appear in the same dialog, three lines apart, about the same thing.
    expect(EL.get('mcp.form.errors.nameShadowedByProject')).toContain('διακομιστής');
    expect(EL.get('mcp.form.writeErrors.nameShadowed')).toContain('διακομιστής');
    expect(EL.get('mcp.form.errors.nameShadowedByProject')).not.toContain(' server ');
  });

  it('uses one Greek word for "server" across the MCP panel', () => {
    // Input placeholders and the `"mcpServers"` JSON key keep their English spelling.
    const offenders = [...EL]
      .filter(([key]) => key.startsWith('mcp.') && !key.endsWith('Placeholder'))
      .filter(([, value]) => /\bservers?\b/i.test(value.replace('"mcpServers"', '')))
      .map(([key]) => key);

    expect(offenders).toEqual([]);
  });
});

describe('Greek terms', () => {
  it('says «agent» and «subagent» in every Greek bundle, never «πράκτορας»', () => {
    const offenders = [EL, SHELL_EL, NLS_EL, L10N_EL].flatMap((strings) => [...strings].filter(([, value]) => /πράκτορ|πρακτόρ/iu.test(value)).map(([key]) => key));

    expect(offenders).toEqual([]);
  });
});

describe('account copy', () => {
  it('names the subscription plan with the word the ChatGPT strings use', () => {
    expect(EL.get('usage.account.plan')).toBe('Πλάνο');
    expect(EL.get('usage.gptUsageElsewhere')).toContain('πλάνου');
  });
});

describe('session status copy', () => {
  it('names the parked run in both locales', () => {
    expect(EN.get('status.requiresAction')).toBeTruthy();
    expect(EL.get('status.requiresAction')).toBeTruthy();
  });

  it('translates the parked label into Greek rather than shipping the English through', () => {
    // A copied English string passes the key-parity check above and still reads as English in the bar.
    const value = EL.get('status.requiresAction')!;

    expect(value).not.toBe(EN.get('status.requiresAction'));
    expect(value).toMatch(/^[\u0370-\u03ff\u1f00-\u1fff\s.,:!\u037e\u00b7]+$/);
  });
});

describe('wind-down copy', () => {
  const windDownKeys = (bundle: Map<string, string>): string[] => [...bundle.keys()].filter((key) => key.startsWith('status.windDown.'));

  it('carries only the lines the status bar and the agent cards render', () => {
    expect(windDownKeys(EN).sort()).toEqual(['extension', 'finishing', 'hook', 'projectHooks', 'run', 'userHooks'].map((key) => `status.windDown.${key}`));
  });

  it('names nothing of the engine in either locale: no pi, handler, event name or abort signal', () => {
    for (const bundle of [EN, EL]) {
      for (const key of windDownKeys(bundle)) {
        expect(bundle.get(key), key).not.toMatch(/\bpi\b|handler|χειριστ|agent_settled|before_settle|abort|ακύρωσ/i);
      }
    }
  });
});

describe('settings write copy', () => {
  it('composes Saved to with every scope into grammatical Greek', () => {
    // SettingsRow.vue interpolates scopeFile into savedTo, so the preposition and article must agree for every scope.
    const sentence = (scope: string): string => EL.get('settingsModal.savedTo')!.replace('{file}', EL.get(`settingsModal.scopeFile.${scope}`)!);

    expect(['user', 'project', 'local'].map(sentence)).toEqual([
      'Αποθηκεύτηκε στις ρυθμίσεις χρήστη',
      'Αποθηκεύτηκε στις ρυθμίσεις χώρου εργασίας',
      'Αποθηκεύτηκε στις ρυθμίσεις αυτού του φακέλου',
    ]);
  });
});

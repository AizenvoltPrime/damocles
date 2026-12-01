import { expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isSettingsSectionId, type SettingsSectionId } from '../../../shared/settings-sections';

export interface ContributedProperty {
  readonly type?: string;
  readonly enum?: readonly string[];
  readonly enumItemLabels?: readonly string[];
  readonly pattern?: string;
  readonly patternErrorMessage?: string;
  readonly description?: string;
  readonly markdownDescription?: string;
  readonly examples?: readonly string[];
  readonly default?: unknown;
  readonly scope?: string;
}

const root = new URL('../../../../', import.meta.url);
const readJson = (file: string): unknown => JSON.parse(readFileSync(fileURLToPath(new URL(file, root)), 'utf8'));
const pkg = readJson('package.json') as { contributes: { commands: { command: string }[]; configuration: { properties: Record<string, ContributedProperty> } } };
const NLS = [readJson('package.nls.json'), readJson('package.nls.el.json')] as Record<string, string>[];

export const properties = pkg.contributes.configuration.properties;

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The pattern a model setting must carry: empty, one of `values`, or `<provider>/<model>` split at the first `/` as `splitUserModelValue` splits it. */
export function modelSettingPattern(values: readonly string[]): string {
  return `^(?:${[...values.map(escapeRegExp), '[^/]+/.*\\S.*'].join('|')})?$`;
}

// VS Code's settings editor compiles a pattern without flags, the desktop JSON editor with `u`; both must agree.
function accepts(pattern: string, value: string): boolean {
  const plain = new RegExp(pattern).test(value);
  expect(new RegExp(pattern, 'u').test(value), value).toBe(plain);
  return plain;
}

const nlsText = (placeholder: string | undefined): string[] => {
  const name = /^%(.+)%$/.exec(placeholder ?? '')?.[1];
  expect(name, placeholder).toBeDefined();
  return NLS.map((nls) => {
    expect(nls[name!], name).toEqual(expect.any(String));
    return nls[name!]!;
  });
};

/** A model setting is a string checked by a pattern, so a model added in Damocles validates and the catalog stays offered. */
export function expectModelSetting(key: string, values: readonly string[], section: SettingsSectionId): void {
  const property = properties[key]!;
  expect(property.type).toBe('string');
  expect(property.enum).toBeUndefined();
  expect(property.enumItemLabels).toBeUndefined();
  expect(property.default).toBe('');
  expect(property.pattern).toBe(modelSettingPattern(values));
  expect(property.examples).toEqual(values);

  const pattern = property.pattern!;
  for (const value of ['', ...values]) expect(accepts(pattern, value), value).toBe(true);
  // a hand-written models.json provider may have any id without `/`, and the pickers offer its models
  for (const value of ['groq/llama-3.3-70b-versatile', 'openrouter/meta-llama/llama-3.1-8b:free', 'lmstudio/Qwen2.5-Coder-7B', 'my_gw.v2/x', 'MyGW/model', 'My GW/x', `${'a'.repeat(300)}/x`]) {
    expect(accepts(pattern, value), value).toBe(true);
  }
  for (const value of ['/x', 'x/', 'x/ ', 'claude-opus-4', ' claude-opus-5-5']) {
    expect(accepts(pattern, value), value).toBe(false);
  }

  nlsText(property.patternErrorMessage);
  nlsText(property.description);
  // The link runs damocles.openSettings with the section as its one argument, as VS Code decodes a command URI's query.
  const link = `](command:damocles.openSettings?${encodeURIComponent(JSON.stringify([section]))})`;
  for (const text of nlsText(property.markdownDescription)) {
    expect(text).toContain(link);
    expect(text).toContain('`<provider>/<model>`');
  }
  expect(isSettingsSectionId(section)).toBe(true);
  expect(pkg.contributes.commands.map((c) => c.command)).toContain('damocles.openSettings');
}

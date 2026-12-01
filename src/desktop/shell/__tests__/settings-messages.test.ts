import { describe, expect, it } from 'vitest';
import shellEn from '../locales/en.json' with { type: 'json' };
import shellEl from '../locales/el.json' with { type: 'json' };
import { shellI18n } from '../i18n';
import { addSettingsMessages } from '../overlay/settings/settings-messages';

type Catalog = { readonly [key: string]: string | Catalog };

function leaves(catalog: Catalog, prefix = ''): Array<[string, string]> {
  return Object.entries(catalog).flatMap(([key, value]) => (typeof value === 'string' ? [[`${prefix}${key}`, value] as [string, string]] : leaves(value, `${prefix}${key}.`)));
}

function at(catalog: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((node, key) => (typeof node === 'object' && node !== null ? (node as Record<string, unknown>)[key] : undefined), catalog);
}

// The webview namespaces the overlay merges in sit beside the shell's own messages, so a webview key never replaces one.
describe('the settings messages the overlay merges into the shell catalog', () => {
  it('keeps every shell message as the shell catalog words it, in each language', () => {
    addSettingsMessages();
    for (const [locale, own] of [['en', shellEn], ['el', shellEl]] as const) {
      shellI18n.global.locale.value = locale;
      const merged = shellI18n.global.getLocaleMessage(locale);
      const changed = leaves(own as Catalog).filter(([path, value]) => at(merged, path) !== value).map(([path]) => path);
      expect({ locale, changed }).toEqual({ locale, changed: [] });
    }
  });

  it('words every connect failure code in each language', () => {
    addSettingsMessages();
    for (const locale of ['en', 'el'] as const) {
      shellI18n.global.locale.value = locale;
      expect(shellI18n.global.te('connectFailure.hostKeyChanged', locale)).toBe(true);
      expect(shellI18n.global.te('connectFailure.serverRemoved', locale)).toBe(true);
    }
  });
});

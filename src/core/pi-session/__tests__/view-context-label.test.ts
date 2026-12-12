import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import en from '../../../webview/i18n/locales/en.json' with { type: 'json' };
import el from '../../../webview/i18n/locales/el.json' with { type: 'json' };
import { VIEW_CONTEXT_BUTTON } from '../pi-session';
import { MODEL_SECTION } from '../system-prompt';

const ROOT = path.join(__dirname, '..', '..', '..', '..');

function bundle(name: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'l10n', name), 'utf8')) as Record<string, string>;
}

// A host notice names the webview's View injected context button; the two come from separate catalogs.
describe('the View injected context label', () => {
  it.each([
    ['bundle.l10n.json', en.contextInjection.viewContext],
    ['bundle.l10n.el.json', el.contextInjection.viewContext],
  ])('%s translates the host constant to the button\'s label', (name, label) => {
    expect(bundle(name)[VIEW_CONTEXT_BUTTON]).toBe(label);
  });
});

// `/context` labels a prompt section by `context.promptSection.<name>` and shows the bare name when the key is missing.
describe('the /context label of the model section', () => {
  it.each([
    ['en.json', en.context.promptSection],
    ['el.json', el.context.promptSection],
  ])('%s labels MODEL_SECTION', (_name, labels) => {
    expect((labels as Record<string, string>)[MODEL_SECTION]).toEqual(expect.any(String));
  });
});

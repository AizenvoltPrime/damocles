// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';

const monaco = vi.hoisted(() => {
  const model = { getValue: () => '', setValue: () => undefined, dispose: () => undefined, getFullModelRange: () => ({}) };
  const editor = { onDidChangeModelContent: () => undefined, getModel: () => model, dispose: () => undefined };
  return {
    setDiagnosticsOptions: vi.fn(),
    api: { Uri: { parse: (uri: string) => uri }, editor: { getModel: () => null, createModel: () => model, create: () => editor } },
  };
});

vi.mock('@/components/editor/useMonaco', () => ({
  jsonDefaults: { diagnosticsOptions: { schemas: [] }, setDiagnosticsOptions: monaco.setDiagnosticsOptions },
  useMonaco: () => monaco.api,
  baseEditorOptions: () => ({}),
}));

const { default: ModelsJsonMonaco } = await import('../overlay/settings/ModelsJsonMonaco.vue');

describe('the models.json editor', () => {
  // Core parses models.json with allowTrailingComma and comments allowed (user-models/validate.ts), so Monaco marks neither.
  it('marks neither a comment nor a trailing comma, as core accepts both', () => {
    mount(ModelsJsonMonaco, { props: { modelValue: '{\n  // local servers\n  "providers": {},\n}\n', label: 'models.json contents' } });
    const options = monaco.setDiagnosticsOptions.mock.calls.at(-1)![0];
    expect(options).toMatchObject({ validate: true, comments: 'ignore', trailingCommas: 'ignore', schemaValidation: 'error' });
  });
});

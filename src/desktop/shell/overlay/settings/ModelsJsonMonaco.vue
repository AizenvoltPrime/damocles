<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
// pi's package exports no schemas/ entry, so its path is relative; this chunk loads only behind OverlaySettings' dynamic import.
import modelsSchema from '../../../../../node_modules/@earendil-works/pi-coding-agent/schemas/models.schema.json' with { type: 'json' };
import { baseEditorOptions, jsonDefaults, useMonaco, type Monaco } from '@/components/editor/useMonaco';
import type { ModelsJsonEditorHandle } from '@/components/settings/models/models-json-editor';

const props = defineProps<{
  modelValue: string;
  /** The editor's accessible name. */
  label: string;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: string): void;
}>();

const MODEL_URI = 'inmemory://damocles/models/models.json';
const SCHEMA_URI = 'inmemory://damocles/schemas/pi-models.json';

const monaco = useMonaco();
// Added to whatever schemas the page set: setDiagnosticsOptions replaces the whole set. Core parses models.json as JSONC with
// trailing commas (user-models/validate.ts), so neither a comment nor a trailing comma is marked.
const diagnostics = jsonDefaults.diagnosticsOptions;
jsonDefaults.setDiagnosticsOptions({
  ...diagnostics,
  validate: true,
  allowComments: true,
  comments: 'ignore',
  trailingCommas: 'ignore',
  schemaValidation: 'error',
  enableSchemaRequest: false,
  schemas: [...(diagnostics.schemas ?? []).filter((schema) => schema.uri !== SCHEMA_URI), { uri: SCHEMA_URI, fileMatch: [MODEL_URI], schema: modelsSchema }],
});

const host = ref<HTMLElement | null>(null);
let editor: ReturnType<Monaco['editor']['create']> | null = null;

onMounted(() => {
  const uri = monaco.Uri.parse(MODEL_URI);
  const model = monaco.editor.getModel(uri) ?? monaco.editor.createModel(props.modelValue, 'json', uri);
  if (model.getValue() !== props.modelValue) model.setValue(props.modelValue);
  editor = monaco.editor.create(host.value!, {
    ...baseEditorOptions(),
    readOnly: false,
    model,
    ariaLabel: props.label,
    tabSize: 2,
    scrollBeyondLastLine: false,
    fixedOverflowWidgets: true,
  });
  editor.onDidChangeModelContent(() => {
    const value = model.getValue();
    if (value !== props.modelValue) emit('update:modelValue', value);
  });
});

// Revert sets the text from outside; an edit keeps the change on the undo stack.
watch(() => props.modelValue, (value) => {
  const model = editor?.getModel();
  if (!editor || !model || model.getValue() === value) return;
  editor.executeEdits('revert', [{ range: model.getFullModelRange(), text: value }]);
});

onBeforeUnmount(() => {
  const model = editor?.getModel();
  editor?.dispose();
  model?.dispose();
  editor = null;
});

defineExpose<ModelsJsonEditorHandle>({
  reveal(line, column) {
    if (!editor) return;
    editor.setPosition({ lineNumber: line, column });
    editor.revealPositionInCenter({ lineNumber: line, column });
    editor.focus();
  },
  focus() {
    editor?.focus();
  },
});
</script>

<template>
  <div
    ref="host"
    class="size-full"
    data-testid="models-json-monaco"
  />
</template>

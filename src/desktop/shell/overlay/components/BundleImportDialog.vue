<script setup lang="ts">
import { computed, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { AppWindow, Check, CircleDot, FileX, Folder, HardDrive, History, Image, Import, Info, MessageSquare, Palette, Plug, ShieldAlert, ShieldCheck, Sparkles } from 'lucide-vue-next';
import type { OverlayAnswer, OverlayRequest } from '../../../preload/overlay-channels';
import { fileSize } from '../../editor/file-size';
import { MAX_DATE_MS } from '@shared/date-range';
import { FORGE_READ_TOOLS } from '@shared/tool-names';
import type { BundleTool } from '@shared/types/bundles';
import OverlayDialog, { type DialogButton } from './OverlayDialog.vue';

const props = defineProps<{ request: Extract<OverlayRequest, { kind: 'bundleImport' }> }>();
const emit = defineEmits<{ answer: [answer: OverlayAnswer] }>();
const { t, locale } = useI18n();
const needsId = useId();

const summary = computed(() => props.request.summary);
const artifact = computed(() => (summary.value.kind === 'artifact' ? summary.value : undefined));
const design = computed(() => (summary.value.kind === 'design' ? summary.value : undefined));

// The landing folder as the design shortens it: the chat id's first 8 characters, then the artifact's own folder.
const shortFolder = computed(() => artifact.value && `artifacts/${artifact.value.chatId.slice(0, 8)}…/${artifact.value.name}/`);
const designFolder = computed(() => design.value && `designs/${design.value.chatId.slice(0, 8)}…/${design.value.name}/`);
// The export date shows only for a time a Date holds, which an older core does not bound.
const exportedLine = (exportedAt: number, version: string): string => (exportedAt <= MAX_DATE_MS
  ? t('bundleImport.exported', { date: new Intl.DateTimeFormat(locale.value, { dateStyle: 'medium' }).format(exportedAt), version })
  : t('bundleImport.exportedUndated', { version }));
// Main checked the history runs ascending to the exported version and is never empty.
const history = computed(() => {
  const versions = design.value?.versions;
  if (!versions) return undefined;
  const from = versions[0]!.version;
  const to = versions.at(-1)!.version;
  return from === to ? t('bundleImport.historyOne', { n: to }) : t('bundleImport.historyRange', { from, to });
});

// A bundle names any tool it likes; only a forge read tool's row says it reads the chat's project.
function toolDetail(tool: BundleTool): string {
  if (tool.kind === 'model') return t('bundleImport.modelSpend', { chat: props.request.chatTitle });
  if (tool.server !== undefined) return t('bundleImport.fromServer', { server: tool.server });
  return FORGE_READ_TOOLS.has(tool.name) ? t('bundleImport.forgeRead') : t('bundleImport.tool');
}

const CANCEL = 0;
const buttons = computed((): DialogButton[] => [
  { label: t('bundleImport.cancel'), variant: 'plain', testId: 'bundle-import-cancel' },
  artifact.value
    ? { label: t('bundleImport.importInto', { chat: props.request.chatTitle }), variant: 'fill', icon: Import, testId: 'bundle-import-go' }
    : design.value
      ? { label: t('bundleImport.importDesign'), variant: 'fill', icon: Import, testId: 'bundle-import-go' }
      : { label: t('bundleImport.chooseAnother'), variant: 'fill', testId: 'bundle-import-choose-another' },
]);

const TITLES = { artifact: 'bundleImport.title', design: 'bundleImport.designTitle', newer: 'bundleImport.newerTitle', bad: 'bundleImport.badTitle' } as const;
const title = computed(() => t(TITLES[summary.value.kind]));

const message = computed(() => {
  const view = summary.value;
  if (view.kind === 'artifact') return t('bundleImport.description', { chat: props.request.chatTitle });
  if (view.kind === 'design') return t('bundleImport.designDescription');
  if (view.kind === 'bad') return view.cause;
  return view.appVersion === undefined
    ? t('bundleImport.newerBody', { format: view.schemaVersion, supported: view.supported })
    : t('bundleImport.newerBodyVersion', { version: view.appVersion, format: view.schemaVersion, supported: view.supported });
});

function onChoose(index: number): void {
  if (index === CANCEL) emit('answer', { kind: 'dismissed' });
  else emit('answer', { kind: 'bundleImport', choice: artifact.value || design.value ? 'import' : 'chooseAnother' });
}
</script>

<template>
  <OverlayDialog
    :severity="artifact ? 'artifact' : design ? 'design' : 'warning'"
    :role="artifact || design ? 'dialog' : 'alertdialog'"
    :icon="artifact || design ? Import : FileX"
    :title="title"
    :message="message"
    :buttons="buttons"
    :initial-focus="1"
    :cancel-index="CANCEL"
    :test-id="`bundle-import-${summary.kind}`"
    wide
    @choose="onChoose"
  >
    <div
      v-if="!artifact && !design"
      class="rounded-9 bg-(--d-hover) px-3 py-2.5"
    >
      <div class="mb-0.75 text-11 text-(--d-faint-text)">
        {{ t('bundleImport.file') }}
      </div>
      <div
        dir="ltr"
        data-testid="bundle-import-file"
        class="font-mono text-12 wrap-anywhere"
      >
        {{ request.file }}
      </div>
    </div>
    <template
      v-if="artifact"
      #controls
    >
      <div class="mt-2 flex flex-col gap-3">
        <div class="flex flex-wrap items-start gap-3 rounded-xl border border-(--d-border) bg-(--d-bg) p-3">
          <span
            aria-hidden="true"
            class="d-tone-info flex size-12 flex-none items-center justify-center rounded-xl bg-(--tone)/16"
          >
            <AppWindow class="size-5.5" />
          </span>
          <div class="flex min-w-0 flex-[1_1_9rem] flex-col gap-1">
            <h3
              data-testid="bundle-import-title"
              class="m-0 text-13 font-semibold wrap-anywhere"
            >
              {{ artifact.title }}
            </h3>
            <p
              data-testid="bundle-import-meta"
              class="m-0 text-11/relaxed text-(--d-muted)"
            >
              {{ t('bundleImport.versions', { n: artifact.versions }, artifact.versions) }}
              <span
                aria-hidden="true"
                class="text-(--d-faint)"
              >·</span>
              {{ fileSize(artifact.size, locale) }}
              <br>{{ exportedLine(artifact.exportedAt, artifact.appVersion) }}
            </p>
            <ul class="m-0 mt-1 flex list-none flex-col gap-1 p-0 text-11">
              <li class="flex items-center gap-1.5 text-(--d-muted)">
                <HardDrive
                  aria-hidden="true"
                  class="size-2.75 shrink-0"
                  :class="artifact.includesState && 'text-(--d-success)'"
                />
                <i18n-t
                  keypath="bundleImport.state"
                  scope="global"
                  tag="span"
                  data-testid="bundle-import-state"
                >
                  <template #value>
                    <strong class="font-medium text-(--d-text)">{{ artifact.includesState ? t('bundleImport.included') : t('bundleImport.notIncluded') }}</strong>
                  </template>
                </i18n-t>
              </li>
              <li class="flex min-w-0 items-center gap-1.5 text-(--d-muted)">
                <Folder
                  aria-hidden="true"
                  class="size-2.75 shrink-0"
                />
                <i18n-t
                  keypath="bundleImport.savedTo"
                  scope="global"
                  tag="span"
                  data-testid="bundle-import-folder"
                  class="min-w-0 truncate"
                  :title="artifact.folder"
                >
                  <template #folder>
                    <code
                      dir="ltr"
                      class="font-mono text-11 text-(--d-text)"
                    >{{ shortFolder }}</code>
                  </template>
                </i18n-t>
              </li>
              <li
                v-if="artifact.tools.length === 0"
                data-testid="bundle-import-no-tools"
                class="flex items-center gap-1.5 text-(--d-muted)"
              >
                <ShieldCheck
                  aria-hidden="true"
                  class="size-2.75 shrink-0 text-(--d-success)"
                />{{ t('bundleImport.noTools') }}
              </li>
            </ul>
          </div>
        </div>
        <section
          v-if="artifact.tools.length > 0"
          :aria-labelledby="needsId"
          data-testid="bundle-import-tools"
          class="overflow-hidden rounded-xl border border-[color-mix(in_srgb,var(--d-warning-fill)_30%,var(--d-border))]"
        >
          <div class="flex items-start gap-2 bg-(--d-warning-fill)/8 px-3 py-2">
            <ShieldAlert
              aria-hidden="true"
              class="mt-0.5 size-3.5 shrink-0 text-(--d-warning-text)"
            />
            <div>
              <h3
                :id="needsId"
                class="m-0 text-12 font-semibold text-(--d-warning-text)"
              >
                {{ t('bundleImport.needsApproval') }}
              </h3>
              <p class="m-0 text-11 text-(--d-muted)">
                {{ t('bundleImport.needsApprovalBody') }}
              </p>
            </div>
          </div>
          <ul class="m-0 max-h-60 list-none overflow-y-auto p-0">
            <li
              v-for="(tool, index) in artifact.tools"
              :key="index"
              data-testid="bundle-import-tool"
              class="flex items-start gap-2.5 border-t border-(--d-border) px-3 py-2 text-12"
            >
              <span
                aria-hidden="true"
                class="d-tone-warning mt-px flex size-5 shrink-0 items-center justify-center rounded-6 bg-(--tone)/16"
              >
                <Sparkles
                  v-if="tool.kind === 'model'"
                  class="size-2.75"
                />
                <CircleDot
                  v-else-if="tool.server === undefined && FORGE_READ_TOOLS.has(tool.name)"
                  class="size-2.75"
                />
                <Plug
                  v-else
                  class="size-2.75"
                />
              </span>
              <span class="flex min-w-0 flex-col gap-0.5">
                <span
                  v-if="tool.kind === 'model'"
                  class="font-medium"
                >{{ t('bundleImport.modelCalls') }}</span>
                <i18n-t
                  v-else-if="tool.server !== undefined"
                  keypath="bundleImport.mcpTool"
                  scope="global"
                  tag="span"
                  class="font-medium"
                >
                  <template #tool>
                    <code
                      dir="ltr"
                      class="rounded-sm bg-(--d-hover) px-1 font-mono text-11 font-normal wrap-anywhere"
                    >{{ tool.name }}</code>
                  </template>
                </i18n-t>
                <code
                  v-else
                  dir="ltr"
                  class="self-start rounded-sm bg-(--d-hover) px-1 font-mono text-11 wrap-anywhere"
                >{{ tool.name }}</code>
                <span class="text-11 text-(--d-faint-text)">{{ toolDetail(tool) }}</span>
              </span>
            </li>
          </ul>
        </section>
      </div>
    </template>
    <template
      v-else-if="design"
      #controls
    >
      <!-- Its own v-if narrows design for the template's type check, which a slot's v-else-if does not. -->
      <div
        v-if="design"
        class="mt-2 flex flex-col gap-3"
      >
        <div class="flex flex-wrap items-start gap-3 rounded-xl border border-(--d-border) bg-(--d-bg) p-3">
          <span
            aria-hidden="true"
            class="d-tone-design flex size-12 flex-none items-center justify-center rounded-xl bg-(--tone)/16"
          >
            <Palette class="size-5.5" />
          </span>
          <div class="flex min-w-0 flex-[1_1_9rem] flex-col gap-1">
            <h3
              data-testid="bundle-import-title"
              class="m-0 text-13 font-semibold wrap-anywhere"
            >
              {{ design.title }}
            </h3>
            <p
              data-testid="bundle-import-meta"
              class="m-0 text-11/relaxed text-(--d-muted)"
            >
              <span>{{ t('bundleImport.versions', { n: design.versions.length }, design.versions.length) }}</span>
              <span
                aria-hidden="true"
                class="text-(--d-faint)"
              > · </span>
              <span data-testid="bundle-import-decisions">{{ t('bundleImport.decisions', { n: design.decisions }, design.decisions) }}</span>
              <span
                aria-hidden="true"
                class="text-(--d-faint)"
              > · </span>
              <span>{{ t('bundleImport.screens', { n: design.screens }, design.screens) }}</span>
              <span
                aria-hidden="true"
                class="text-(--d-faint)"
              > · </span>
              <span>{{ fileSize(design.size, locale) }}</span>
              <br><span data-testid="bundle-import-exported">{{ exportedLine(design.exportedAt, design.appVersion) }}</span>
            </p>
            <ul class="m-0 mt-1 flex list-none flex-col gap-1 p-0 text-11">
              <li class="flex items-center gap-1.5 text-(--d-muted)">
                <Check
                  v-if="design.includesReferences"
                  aria-hidden="true"
                  class="size-2.75 shrink-0 text-(--d-success)"
                />
                <Image
                  v-else
                  aria-hidden="true"
                  class="size-2.75 shrink-0"
                />
                <i18n-t
                  keypath="bundleImport.references"
                  scope="global"
                  tag="span"
                  data-testid="bundle-import-references"
                >
                  <template #value>
                    <strong class="font-medium text-(--d-text)">{{ design.includesReferences ? t('bundleImport.included') : t('bundleImport.notIncluded') }}</strong>
                  </template>
                </i18n-t>
              </li>
              <li class="flex items-center gap-1.5 text-(--d-muted)">
                <History
                  aria-hidden="true"
                  class="size-2.75 shrink-0"
                />
                <i18n-t
                  keypath="bundleImport.history"
                  scope="global"
                  tag="span"
                  data-testid="bundle-import-history"
                >
                  <template #value>
                    <strong class="font-medium text-(--d-text)">{{ history }}</strong>
                  </template>
                </i18n-t>
              </li>
              <li class="flex min-w-0 items-center gap-1.5 text-(--d-muted)">
                <Folder
                  aria-hidden="true"
                  class="size-2.75 shrink-0"
                />
                <i18n-t
                  keypath="bundleImport.savedTo"
                  scope="global"
                  tag="span"
                  data-testid="bundle-import-folder"
                  class="min-w-0 truncate"
                  :title="design.folder"
                >
                  <template #folder>
                    <code
                      dir="ltr"
                      class="font-mono text-11 text-(--d-text)"
                    >{{ designFolder }}</code>
                  </template>
                </i18n-t>
              </li>
            </ul>
          </div>
        </div>
        <div class="flex flex-col gap-1.5">
          <p class="m-0 flex items-start gap-2 rounded-9 bg-(--d-design-fill)/9 px-3 py-2 text-11/relaxed text-(--d-muted)">
            <Info
              aria-hidden="true"
              class="mt-0.5 size-3 shrink-0 text-(--d-design-text)"
            />
            <span data-testid="bundle-import-creates">{{ t('bundleImport.createsUnder', { chat: request.chatTitle }) }}</span>
          </p>
          <!-- Where the new design chat lands in the sidebar, drawn for the eye only. -->
          <div
            aria-hidden="true"
            class="rounded-xl border border-(--d-border) bg-(--d-panel) p-1 text-12"
          >
            <div class="flex h-7 min-w-0 items-center gap-2 px-2">
              <MessageSquare class="size-3.25 shrink-0 text-(--d-faint)" />
              <span class="truncate">{{ request.chatTitle }}</span>
            </div>
            <div class="ms-4 flex h-7 min-w-0 items-center gap-2 rounded-lg bg-(--d-design-fill)/10 px-2">
              <span class="d-tone-design grid size-4.5 shrink-0 place-items-center rounded-5 bg-(--tone)/16">
                <Palette class="size-3" />
              </span>
              <span class="min-w-0 flex-1 truncate">{{ design.title }}</span>
              <span class="d-tone-design shrink-0 rounded-full bg-(--tone)/14 px-1.5 text-10 font-medium">{{ t('bundleImport.new') }}</span>
            </div>
          </div>
        </div>
      </div>
    </template>
  </OverlayDialog>
</template>

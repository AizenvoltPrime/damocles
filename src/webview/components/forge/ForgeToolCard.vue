<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChevronRight } from 'lucide-vue-next';
import { RovingFocusGroup, RovingFocusItem } from 'reka-ui';
import type { ToolCall } from '@shared/types/session';
import type { ForgeChangeRow, ForgeIssueRow, ForgeJobRow, ForgePageTarget, ForgePipelineRow, ForgeToolDetails } from '@shared/forge/tool-details';
import { visibleLines } from '@shared/visible-text';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { useUIStore } from '@/stores/useUIStore';
import { modelInputOf } from '@/utils/hook-input';
import ToolCardFrame from '../ToolCardFrame.vue';
import { ciDuration, ciLook, ciStateWord, LEVEL_TONE, spanClass, spanStyle, type CiLook } from './ci-look';
import { forgeToolIcon } from './forge-icon';

// A forge tool's result as rows the user opens on the server. Every string from the server is shown as text, never markup,
// and a row sends only a ForgePageTarget: core builds the address.
const props = defineProps<{ toolCall: ToolCall; details: ForgeToolDetails }>();

const { t, locale } = useI18n();
const translate = (key: string, values?: Record<string, unknown>): string => (values ? t(key, values) : t(key));
const uiStore = useUIStore();
const ids = useId();
// Only the desktop bridge opens a row's page; without it (VS Code) a row is plain text.
const bridge = window.damoclesBridge;

type Tone = 'success' | 'danger' | 'merged' | 'faint';
const TONE_CLASS: Record<Tone, string> = {
  success: 'text-(--d-success-text)',
  danger: 'text-(--d-danger-text)',
  merged: 'text-(--d-hue-purple-text)',
  faint: 'text-(--d-faint-text)',
};
const STATE_TONE: Record<ForgeChangeRow['state'], Tone> = { open: 'success', closed: 'danger', merged: 'merged', other: 'faint' };

interface ItemRow {
  readonly kind: 'item';
  readonly number: string;
  readonly title: string;
  readonly state?: ForgeChangeRow['state'] | undefined;
  readonly draft: boolean;
  readonly author?: string | undefined;
  readonly name: string;
  readonly page: ForgePageTarget;
}

/** A pipeline or job: its state as an icon and a word, never colour alone. */
interface CiRow {
  readonly kind: 'ci';
  readonly number?: string | undefined;
  readonly title?: string | undefined;
  readonly state?: { readonly look: CiLook; readonly word: string; readonly value: string } | undefined;
  /** A pipeline's branch, a job's stage. */
  readonly detail?: string | undefined;
  readonly sha?: string | undefined;
  readonly duration?: string | undefined;
  readonly name: string;
  readonly page: ForgePageTarget;
}

type Row = ItemRow | CiRow;

const target = computed(() => props.details.target);
const where = computed(() => t('forge.card.target', { repo: target.value.repoPath, server: target.value.serverId }));
// GitHub cancels a job's whole workflow run.
const cancelsRun = computed(() => props.details.tool === 'ForgeJobAction' && props.details.action === 'cancel' && target.value.kind === 'github');

function numberOf(page: ForgePageTarget['page'], id: number): string {
  return `${page === 'mergeRequest' && target.value.kind === 'gitlab' ? '!' : '#'}${id}`;
}

function rowName(page: ForgePageTarget['page'], number: string): string {
  const key = page === 'issue' ? 'openIssue' : target.value.kind === 'gitlab' ? 'openMergeRequest' : 'openPullRequest';
  return t(`forge.card.${key}`, { number, server: target.value.serverId });
}

function pageOf(page: ForgePageTarget['page'], id: number, pipelineId?: number): ForgePageTarget {
  return { serverId: target.value.serverId, repoPath: target.value.repoPath, page, id, ...(pipelineId !== undefined ? { pipelineId } : {}) };
}

function changeRow(change: ForgeChangeRow): ItemRow {
  const number = numberOf('mergeRequest', change.number);
  return {
    kind: 'item', number, title: change.title, state: change.state, draft: change.draft, author: change.author,
    name: rowName('mergeRequest', number), page: pageOf('mergeRequest', change.number),
  };
}

function issueRow(issue: ForgeIssueRow): ItemRow {
  const number = numberOf('issue', issue.number);
  return {
    kind: 'item', number, title: issue.title, state: issue.state, draft: false, author: issue.author,
    name: rowName('issue', number), page: pageOf('issue', issue.number),
  };
}

const stateOf = (state: ForgeJobRow['state']): CiRow['state'] => ({ look: ciLook(state), word: ciStateWord(state, t), value: state });
const durationOf = (seconds: number | undefined): string | undefined => (seconds === undefined ? undefined : ciDuration(seconds, translate));

function pipelineRow(pipeline: ForgePipelineRow): CiRow {
  const number = `#${pipeline.number ?? pipeline.id}`;
  return {
    kind: 'ci', number, title: pipeline.name, state: stateOf(pipeline.state), detail: pipeline.ref, sha: pipeline.sha,
    duration: durationOf(pipeline.durationSeconds),
    name: t(target.value.kind === 'gitlab' ? 'forge.card.openPipeline' : 'forge.card.openWorkflowRun', { number, server: target.value.serverId }),
    page: pageOf('pipeline', pipeline.id),
  };
}

// The name covers both outcomes: main opens the job's log tab when its repository is open here, else the server's page.
function jobRow(job: ForgeJobRow, pipelineId: number | undefined): CiRow {
  return {
    kind: 'ci', title: job.name, state: stateOf(job.state), detail: job.stage, duration: durationOf(job.durationSeconds),
    name: t('forge.card.openJob', { name: job.name }), page: pageOf('job', job.id, pipelineId),
  };
}

const rows = computed((): Row[] => {
  const details = props.details;
  switch (details.tool) {
    case 'ForgeMergeRequest':
    case 'ForgeOpenMergeRequest':
      return [changeRow(details.change)];
    case 'ForgeMergeRequests':
      return details.changes.map(changeRow);
    case 'ForgeIssue':
      return [issueRow(details.issue)];
    case 'ForgeIssues':
      return details.issues.map(issueRow);
    case 'ForgeComment': {
      const number = numberOf(details.on, details.number);
      return [{
        kind: 'item', number, title: t('forge.card.commentPosted'), draft: false,
        name: rowName(details.on, number), page: pageOf(details.on, details.number),
      }];
    }
    case 'ForgePipelines':
      return details.pipelines.map(pipelineRow);
    case 'ForgeJobs':
      return details.jobs.map((job) => jobRow(job, details.pipelineId));
    case 'ForgeJobLog':
      return [jobRow(details.job, details.job.pipelineId)];
    case 'ForgeJobAction': {
      if (details.job) return [jobRow(details.job, details.job.pipelineId)];
      return [{ kind: 'ci', title: t('forge.card.jobId', { id: details.jobId }), name: t('forge.card.openJob', { name: `#${details.jobId}` }), page: pageOf('job', details.jobId) }];
    }
  }
  return [];
});

const arg = computed(() => {
  const details = props.details;
  switch (details.tool) {
    case 'ForgeMergeRequests':
    case 'ForgeIssues':
      return t('forge.card.list', { state: t(`forge.card.filter.${details.state}`), target: where.value });
    case 'ForgePipelines': {
      const what = details.ref === undefined ? t('forge.card.summary.pipelines') : t('forge.card.summary.pipelinesOn', { branch: details.ref });
      return t('forge.card.list', { state: what, target: where.value });
    }
    case 'ForgeJobs':
      return t('forge.card.item', { number: t('forge.card.summary.pipeline', { id: details.pipelineId }), target: where.value });
    case 'ForgeJobLog': {
      const what = details.section === undefined
        ? t('forge.card.summary.job', { id: details.job.id })
        : t('forge.card.summary.jobSection', { id: details.job.id, section: details.section });
      return t('forge.card.item', { number: what, target: where.value });
    }
    case 'ForgeJobAction':
      return t('forge.card.item', { number: t(`forge.card.summary.${cancelsRun.value ? 'cancelRun' : `${details.action}Job`}`, { id: details.jobId }), target: where.value });
  }
  const first = rows.value[0];
  return t('forge.card.item', { number: first?.kind === 'item' ? first.number : '', target: where.value });
});

const icon = computed(() => forgeToolIcon(props.details.tool, props.details.tool === 'ForgeJobAction' ? props.details.action : undefined));

const emptyText = computed(() => {
  const details = props.details;
  if (details.tool === 'ForgeIssues') return t('forge.card.noIssues');
  if (details.tool === 'ForgePipelines') return t(target.value.kind === 'gitlab' ? 'forge.card.noPipelines' : 'forge.card.noWorkflowRuns');
  if (details.tool === 'ForgeJobs') return t('forge.card.noJobs');
  return t(target.value.kind === 'gitlab' ? 'forge.card.noMergeRequests' : 'forge.card.noPullRequests');
});

const branches = computed(() => {
  const details = props.details;
  if (details.tool !== 'ForgeMergeRequest' && details.tool !== 'ForgeOpenMergeRequest') return undefined;
  const { sourceBranch, targetBranch } = details.change;
  return sourceBranch !== undefined && targetBranch !== undefined ? t('forge.card.branches', { source: sourceBranch, target: targetBranch }) : undefined;
});

const labels = computed(() => (props.details.tool === 'ForgeIssue' ? props.details.issue.labels ?? [] : []));

const truncated = computed(() => props.details.tool === 'ForgeJobs' && props.details.truncated);

const action = computed(() => {
  const details = props.details;
  if (details.tool !== 'ForgeJobAction') return undefined;
  return {
    text: t(`forge.card.action.${cancelsRun.value ? 'cancelRun' : details.action}`, { id: details.jobId }),
    pending: details.rerunPending === true ? t('forge.card.action.rerunPending', { server: target.value.serverId }) : undefined,
  };
});

const log = computed(() => {
  const details = props.details;
  if (details.tool !== 'ForgeJobLog') return undefined;
  const count = (value: number): string => value.toLocaleString(locale.value);
  const { shown, total } = details;
  const lines = total === 0
    ? t('forge.card.log.noLines')
    : shown < total
      ? t('forge.card.log.lines', { shown: count(shown), total: count(total) })
      : t('forge.card.log.allLines', { total: count(total) }, total);
  const sections = details.section !== undefined
    ? { keypath: 'forge.card.log.linesInSection', names: [details.section] }
    : details.sections.length > 0 ? { keypath: 'forge.card.log.linesInSections', names: details.sections } : undefined;
  return {
    lines,
    sections,
    unpublished: details.unpublished === true ? t('forge.card.log.unpublished', { server: target.value.serverId }) : undefined,
    partial: details.partial === true ? t('forge.card.log.partial') : undefined,
    fewer: details.rows.length > 0 && details.rows.length < shown ? t('forge.card.log.rowsShown', { rows: count(details.rows.length) }) : undefined,
    label: t('forge.card.log.rowsLabel', { job: details.job.name }),
    rows: details.rows.map((row) => ({ ...row, tone: row.level === undefined ? 'text-(--d-text)' : LEVEL_TONE[row.level] })),
  };
});
const logOpen = ref(false);

// The text the server got, as core posted it: a comment's body or a new merge request's description.
const posted = computed(() => {
  const details = props.details;
  if ((details.tool !== 'ForgeComment' && details.tool !== 'ForgeOpenMergeRequest') || details.body === undefined) return undefined;
  return { label: t(details.tool === 'ForgeComment' ? 'forge.card.postedComment' : 'forge.card.postedDescription'), text: visibleLines(details.body) };
});

const unknownServer = ref(false);
const openFailed = ref(false);

/** A row's binding: a button that opens its page through the bridge, or nothing for plain text. */
function rowBinding(row: Row, index: number): Record<string, unknown> {
  if (!bridge) return {};
  return {
    as: Button,
    type: 'button',
    variant: 'ghost',
    'aria-label': row.name,
    // a job row's name already says the job's name
    'aria-describedby': `${ids}-row-${index}${row.page.page === 'job' ? '-facts' : ''}`,
    onClick: (event: MouseEvent) => {
      event.stopPropagation();
      void open(row.page);
    },
  };
}

async function open(page: ForgePageTarget): Promise<void> {
  try {
    unknownServer.value = (await bridge!.openForgePage(page)) === 'unknownServer';
    openFailed.value = false;
  } catch (error) {
    // main refused the click, or the open failed in core or main; either way nothing opened, and main logged why
    unknownServer.value = false;
    openFailed.value = true;
    console.warn('[forge card] openForgePage failed:', error);
  }
}
</script>

<template>
  <ToolCardFrame
    :tool="toolCall.name"
    :icon="icon"
    :name="toolCall.name"
    :arg="arg"
    :status="toolCall.status"
    expandable
    :duration-ms="toolCall.durationMs"
    status-note
    :abandon-reason="toolCall.abandonReason"
    :model-input="modelInputOf(toolCall)"
    :data-tool-call-id="toolCall.id"
    data-testid="forge-tool-card"
    @expand="uiStore.expandTool(toolCall.id, 'session')"
  >
    <div class="border-t border-(--d-border) px-1.5 py-1">
      <p
        v-if="action"
        class="px-1.5 py-1 text-xs text-(--d-text)"
        data-testid="forge-tool-action"
      >
        {{ action.text }}
      </p>
      <!-- One tab stop for the list (roving tabindex): a jobs list has up to 200 rows. -->
      <component
        :is="bridge ? RovingFocusGroup : 'ul'"
        v-if="rows.length > 0"
        v-bind="bridge ? { as: 'ul', orientation: 'vertical' } : {}"
        class="max-h-75 overflow-y-auto"
        data-testid="forge-tool-rows"
      >
        <li
          v-for="(row, index) in rows"
          :key="index"
        >
          <!-- The scrolling list clips a ring drawn outside the row. -->
          <component
            :is="bridge ? RovingFocusItem : 'div'"
            v-bind="rowBinding(row, index)"
            :class="bridge
              ? 'h-auto w-full min-w-0 justify-start gap-2 rounded-md px-1.5 py-1 text-start text-xs font-normal text-(--d-text) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-inset focus-visible:ring-offset-0 [&_svg]:size-3.5'
              : 'flex w-full min-w-0 items-center gap-2 px-1.5 py-1 text-xs text-(--d-text)'"
            data-testid="forge-tool-row"
          >
            <template v-if="row.kind === 'item'">
              <span class="flex-none font-mono text-11 text-(--d-muted)">{{ row.number }}</span>
              <span
                :id="`${ids}-row-${index}`"
                class="flex min-w-0 flex-1 items-center gap-2"
              >
                <bdi
                  class="min-w-0 flex-1 truncate"
                  data-testid="forge-tool-row-title"
                >{{ row.title }}</bdi>
                <span
                  v-if="row.draft"
                  class="flex-none rounded-full bg-(--d-hover) px-1.5 text-10.5 text-(--d-muted)"
                >{{ t('forge.card.draft') }}</span>
                <span
                  v-if="row.state"
                  class="flex-none text-10.5 font-medium"
                  :class="TONE_CLASS[STATE_TONE[row.state]]"
                  :data-state="row.state"
                >{{ t(`forge.card.state.${row.state}`) }}</span>
                <span
                  v-if="row.author"
                  class="max-w-[30%] flex-none truncate text-10.5 text-(--d-faint-text)"
                >{{ t('forge.card.by', { author: row.author }) }}</span>
              </span>
            </template>
            <template v-else>
              <!-- A card is the state when the tool ran, so a running state does not spin. -->
              <component
                :is="row.state.look.icon"
                v-if="row.state"
                aria-hidden="true"
                class="flex-none"
                :class="row.state.look.tone"
                :data-icon="row.state.value"
                data-testid="forge-tool-row-icon"
              />
              <span
                v-if="row.number"
                class="flex-none font-mono text-11 text-(--d-muted)"
              >{{ row.number }}</span>
              <span
                :id="`${ids}-row-${index}`"
                class="flex min-w-0 flex-1 items-center gap-2"
              >
                <bdi
                  v-if="row.title"
                  class="min-w-0 flex-1 truncate"
                  data-testid="forge-tool-row-title"
                >{{ row.title }}</bdi>
                <span
                  :id="`${ids}-row-${index}-facts`"
                  class="contents"
                >
                  <bdi
                    v-if="row.detail"
                    class="min-w-0 truncate font-mono text-11 text-(--d-muted)"
                    :class="row.title ? 'max-w-[40%] flex-none' : 'flex-1'"
                    data-testid="forge-tool-row-detail"
                  >{{ row.detail }}</bdi>
                  <span
                    v-if="!row.title && !row.detail"
                    class="flex-1"
                  />
                  <span
                    v-if="row.sha"
                    class="flex-none font-mono text-10.5 text-(--d-faint-text)"
                    data-testid="forge-tool-row-sha"
                  >{{ row.sha }}</span>
                  <span
                    v-if="row.duration"
                    class="flex-none font-mono text-10.5 text-(--d-faint-text)"
                    data-testid="forge-tool-row-duration"
                  >{{ row.duration }}</span>
                  <span
                    v-if="row.state"
                    class="flex-none text-10.5 font-medium"
                    :class="row.state.look.tone"
                    :data-state="row.state.value"
                  >{{ row.state.word }}</span>
                </span>
              </span>
            </template>
          </component>
        </li>
      </component>
      <p
        v-else
        class="px-1.5 py-1 text-xs text-(--d-muted)"
        data-testid="forge-tool-empty"
      >
        {{ emptyText }}
      </p>
      <p
        v-if="truncated"
        class="px-1.5 pb-1 text-xs text-(--d-muted)"
        data-testid="forge-tool-truncated"
      >
        {{ t('forge.card.jobsTruncated', { server: target.serverId }) }}
      </p>
      <p
        v-if="action?.pending"
        class="px-1.5 pb-1 text-xs text-(--d-muted)"
        data-testid="forge-tool-rerun-pending"
      >
        {{ action.pending }}
      </p>
      <div
        v-if="log"
        class="px-1.5 pb-1 text-xs"
        data-testid="forge-tool-log"
      >
        <i18n-t
          v-if="log.sections"
          :keypath="log.sections.keypath"
          tag="p"
          scope="global"
          class="truncate text-(--d-muted)"
          data-testid="forge-tool-log-summary"
        >
          <template #lines>
            {{ log.lines }}
          </template>
          <template #names>
            <template
              v-for="(name, at) in log.sections.names"
              :key="at"
            >
              {{ at > 0 ? ', ' : '' }}<bdi data-testid="forge-tool-log-section">{{ name }}</bdi>
            </template>
          </template>
        </i18n-t>
        <p
          v-else
          class="truncate text-(--d-muted)"
          data-testid="forge-tool-log-summary"
        >
          {{ log.lines }}
        </p>
        <p
          v-if="log.unpublished"
          class="text-(--d-muted)"
          data-testid="forge-tool-log-unpublished"
        >
          {{ log.unpublished }}
        </p>
        <p
          v-if="log.partial"
          class="text-(--d-muted)"
          data-testid="forge-tool-log-partial"
        >
          {{ log.partial }}
        </p>
        <p
          v-if="log.fewer"
          class="text-(--d-muted)"
        >
          {{ log.fewer }}
        </p>
        <Collapsible
          v-if="log.rows.length > 0"
          v-model:open="logOpen"
        >
          <CollapsibleTrigger as-child>
            <Button
              type="button"
              variant="ghost"
              class="-ms-1 h-auto gap-1 px-1 py-0.5 text-xs font-normal text-(--d-muted) hover:text-(--d-text) [&_svg]:size-3"
              data-testid="forge-tool-log-toggle"
              @click.stop
            >
              <ChevronRight
                aria-hidden="true"
                class="transition-transform duration-200 ease-out"
                :class="logOpen && 'rotate-90'"
              />
              {{ t(logOpen ? 'forge.card.log.hide' : 'forge.card.log.show') }}
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <!-- Focusable so the keyboard scrolls it; a click selects text instead of opening the overlay. -->
            <div
              role="region"
              :aria-label="log.label"
              tabindex="0"
              class="mt-0.5 max-h-75 overflow-auto rounded-md bg-(--d-code) py-1 font-mono text-11 focus-visible:shadow-[inset_0_0_0_1px_var(--d-accent-fill)] focus-visible:outline-hidden"
              data-testid="forge-tool-log-rows"
              @click.stop
            >
              <div
                v-for="(row, index) in log.rows"
                :key="index"
                class="min-w-max px-2 whitespace-pre"
                :class="row.tone"
                :data-level="row.level"
                data-testid="forge-tool-log-row"
              >
                <span
                  v-if="row.level"
                  class="me-1.5 font-semibold"
                >{{ t(`forge.card.log.level.${row.level}`) }}</span><span
                  v-for="(span, at) in row.spans"
                  :key="at"
                  :class="spanClass(span)"
                  :style="spanStyle(span)"
                >{{ span.text }}</span>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
      <p
        v-if="branches"
        class="truncate px-1.5 pb-1 font-mono text-11 text-(--d-muted)"
        data-testid="forge-tool-branches"
      >
        {{ branches }}
      </p>
      <ul
        v-if="labels.length > 0"
        class="flex flex-wrap gap-1 px-1.5 pb-1"
        data-testid="forge-tool-labels"
      >
        <li
          v-for="(label, index) in labels"
          :key="index"
          class="rounded-full bg-(--d-hover) px-1.5 text-10.5 text-(--d-muted)"
        >
          <bdi>{{ label }}</bdi>
        </li>
      </ul>
      <div
        v-if="posted"
        class="px-1.5 pb-1.5 text-xs"
        data-testid="forge-tool-posted"
      >
        <p class="mb-0.5 text-10.5 tracking-[.06em] text-(--d-faint-text) uppercase">
          {{ posted.label }}
        </p>
        <p class="line-clamp-6 whitespace-pre-wrap wrap-anywhere text-(--d-text)">
          <span>{{ posted.text }}</span>
        </p>
      </div>
      <!-- The live region is always there, so a screen reader hears the notice when it appears. -->
      <div role="status">
        <p
          v-if="unknownServer"
          class="px-1.5 pb-1 text-xs text-(--d-warning-text)"
          data-testid="forge-tool-unknown-server"
        >
          {{ t('forge.card.unknownServer', { server: target.serverId }) }}
        </p>
        <p
          v-else-if="openFailed"
          class="px-1.5 pb-1 text-xs text-(--d-warning-text)"
          data-testid="forge-tool-open-failed"
        >
          {{ t('forge.card.openFailed', { server: target.serverId }) }}
        </p>
      </div>
    </div>
  </ToolCardFrame>
</template>

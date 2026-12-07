<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, ChevronRight, CircleAlert, Clock, Info } from 'lucide-vue-next';
import type { ArtifactCheckNote } from '@shared/artifact-check';
import { visibleText } from '@shared/visible-text';
import { Button } from '@/components/ui/button';

// The end-of-turn check of the run's artifact pages, drawn from the note's data alone; page text is shown as text, never as HTML.
// arriving: the row arrived live, so it slides in once and never again when the virtual list remounts it.
const props = defineProps<{ note: ArtifactCheckNote; arriving?: boolean }>();
const { t } = useI18n();
const ids = useId();

interface Problem { readonly key: string; readonly page: string; readonly text: string; readonly selectors?: string; readonly error: boolean }

const failing = computed(() => props.note.pages.filter((page) => page.errors.length > 0 || page.violations.length > 0));
const problems = computed<Problem[]>(() => failing.value.flatMap((page) => [
  ...page.errors.map((line, index): Problem => ({ key: `${page.artifactId}:e${index}`, page: visibleText(page.title), text: visibleText(line), error: true })),
  ...page.violations.map((violation, index): Problem => ({
    key: `${page.artifactId}:v${index}`,
    page: visibleText(page.title),
    text: `${visibleText(violation.id)} · ${visibleText(violation.help)}`,
    ...(violation.selectors.length > 0 ? { selectors: violation.selectors.map(visibleText).join(', ') } : {}),
    error: false,
  })),
]));
const errorCount = computed(() => failing.value.reduce((sum, page) => sum + page.errors.length, 0));
const problemCount = computed(() => failing.value.reduce((sum, page) => sum + page.violations.length, 0));

const summary = computed(() => {
  const errors = t('artifacts.check.errors', { n: errorCount.value }, errorCount.value);
  const accessibility = t('artifacts.check.problems', { n: problemCount.value }, problemCount.value);
  const what = errorCount.value === 0 ? accessibility : problemCount.value === 0 ? errors : t('artifacts.check.errorsAndProblems', { errors, problems: accessibility });
  return t('artifacts.check.sentBack', { what });
});

// A page that timed out is a finding too, whatever it logged before: it gets its own line beside any errors it threw.
const pageLines = computed(() => props.note.pages.filter((page) => page.timedOut || (page.errors.length === 0 && page.violations.length === 0)));

const firstOpen = ref(false);
const restOpen = ref(false);
// Several failing pages name the page in front of each line, since the lines alone do not say which page threw them.
const named = computed(() => failing.value.length > 1);

const NOTE = 'overflow-hidden rounded-9 border text-12';
const ROW = 'flex min-h-7.5 items-center gap-2 py-1 ps-2.5 pe-1.5';
const LINES = 'm-0 border-t border-[color-mix(in_srgb,var(--d-danger-fill)_20%,transparent)] bg-(--d-code) px-3 py-2 font-mono text-11/relaxed wrap-anywhere whitespace-pre-wrap text-(--d-muted)';
const TOGGLE = 'd-press h-6 flex-none gap-1 rounded-7 px-2 text-12 font-normal text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 aria-expanded:bg-(--d-hover) aria-expanded:text-(--d-text) [&_svg]:size-3.5';
</script>

<template>
  <!-- The root is the transcript scope root, so the check's hook sits on the column inside it. -->
  <div
    data-testid="artifact-check"
    data-theme-scope="transcript"
  >
    <div
      class="flex flex-col gap-1.5"
      data-block="artifact-check"
    >
      <div
        v-if="note.skipped"
        role="status"
        data-testid="artifact-check-skipped"
        :class="[NOTE, ROW, 'border-(--d-border) bg-(--d-bg) text-(--d-muted)', arriving && 'd-row-arrive']"
      >
        <Info
          aria-hidden="true"
          class="size-3.5 flex-none text-(--d-faint-text)"
        />
        <span class="min-w-0 flex-1">{{ t('artifacts.check.skipped') }}</span>
      </div>
      <template v-else>
        <div
          v-if="problems.length > 0"
          role="status"
          data-testid="artifact-check-failed"
          :class="[NOTE, 'border-[color-mix(in_srgb,var(--d-danger-fill)_28%,transparent)] bg-[color-mix(in_srgb,var(--d-danger-fill)_7%,var(--d-bg))]', arriving && 'd-row-arrive']"
        >
          <div :class="ROW">
            <CircleAlert
              aria-hidden="true"
              class="size-3.5 flex-none text-(--d-danger-text)"
            />
            <span
              class="min-w-0 flex-1"
              data-testid="artifact-check-summary"
            >{{ summary }} <span class="whitespace-nowrap text-(--d-faint-text)">{{ t('artifacts.check.round', { round: note.round, rounds: note.rounds }) }}</span></span>
            <Button
              type="button"
              variant="ghost"
              data-testid="artifact-check-first"
              :class="TOGGLE"
              :aria-expanded="firstOpen"
              :aria-controls="`${ids}-lines`"
              @click="firstOpen = !firstOpen"
            >
              <ChevronRight
                aria-hidden="true"
                class="transition-transform duration-200 ease-out"
                :class="firstOpen && 'rotate-90 rtl:-rotate-90'"
              />{{ errorCount > 0 ? t('artifacts.check.firstError') : t('artifacts.check.firstProblem') }}
            </Button>
          </div>
          <Transition name="t-strip">
            <div
              v-show="firstOpen"
              :id="`${ids}-lines`"
              data-testid="artifact-check-lines"
            >
              <pre
                dir="ltr"
                :class="LINES"
              ><span
                v-if="named"
                class="block text-(--d-faint-text)"
              >{{ problems[0]!.page }}</span><span :class="problems[0]!.error ? 'text-(--d-danger-text)' : 'text-(--d-text)'">{{ problems[0]!.text }}</span><span
                v-if="problems[0]!.selectors"
                class="block"
              >  {{ problems[0]!.selectors }}</span></pre>
              <template v-if="problems.length > 1">
                <Transition name="t-strip">
                  <pre
                    v-show="restOpen"
                    :id="`${ids}-rest`"
                    dir="ltr"
                    data-testid="artifact-check-rest"
                    :class="LINES"
                  ><span
                    v-for="problem in problems.slice(1)"
                    :key="problem.key"
                    class="block"
                  ><span
                    v-if="named"
                    class="text-(--d-faint-text)"
                  >{{ problem.page }} · </span><span :class="problem.error ? 'text-(--d-danger-text)' : 'text-(--d-text)'">{{ problem.text }}</span><span
                    v-if="problem.selectors"
                    class="block"
                  >  {{ problem.selectors }}</span></span></pre>
                </Transition>
                <div class="border-t border-[color-mix(in_srgb,var(--d-danger-fill)_20%,transparent)] px-1.5 py-1">
                  <Button
                    type="button"
                    variant="ghost"
                    data-testid="artifact-check-more"
                    :class="TOGGLE"
                    :aria-expanded="restOpen"
                    :aria-controls="`${ids}-rest`"
                    @click="restOpen = !restOpen"
                  >
                    {{ restOpen ? t('artifacts.check.less') : t('artifacts.check.more', { n: problems.length - 1 }, problems.length - 1) }}
                  </Button>
                </div>
              </template>
            </div>
          </Transition>
        </div>
        <div
          v-for="page in pageLines"
          :key="page.artifactId"
          role="status"
          :data-testid="page.timedOut ? 'artifact-check-timed-out' : 'artifact-check-clean'"
          :class="[NOTE, ROW, page.timedOut
            ? 'border-[color-mix(in_srgb,var(--d-warning-fill)_28%,transparent)] bg-[color-mix(in_srgb,var(--d-warning-fill)_7%,var(--d-bg))] text-(--d-muted)'
            : 'border-[color-mix(in_srgb,var(--d-success-fill)_22%,transparent)] bg-[color-mix(in_srgb,var(--d-success-fill)_6%,var(--d-bg))] text-(--d-muted)', arriving && 'd-row-arrive']"
        >
          <Clock
            v-if="page.timedOut"
            aria-hidden="true"
            class="size-3.5 flex-none text-(--d-warning-text)"
          />
          <Check
            v-else
            aria-hidden="true"
            :class="['size-3.5 flex-none text-(--d-success-text)', arriving && 'd-scale-in']"
          />
          <span
            v-if="page.timedOut"
            class="min-w-0 flex-1"
          >{{ t('artifacts.check.timedOut', { title: visibleText(page.title) }) }} <span class="whitespace-nowrap text-(--d-faint-text)">{{ t('artifacts.check.round', { round: note.round, rounds: note.rounds }) }}</span></span>
          <span
            v-else
            class="min-w-0 flex-1"
          >{{ t('artifacts.check.clean', { title: visibleText(page.title) }) }}</span>
        </div>
      </template>
    </div>
  </div>
</template>

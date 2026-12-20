<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { CircleAlert, Eye, EyeOff, Lock } from 'lucide-vue-next';
import { MAX_PDF_PASSWORD_CHARS } from '@shared/file-viewer-api';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { prefersReducedMotion } from '@/utils/reducedMotion';
import type { DamoclesShellApi } from '../../preload/shell-channels';

// A protected PDF's password, typed here in the shell and never in the view: main hands it to that tab's view alone. The
// field empties after every try, and the password is kept and logged nowhere, shown only in its own field.
const props = defineProps<{ api: Pick<DamoclesShellApi, 'viewerAction'>; tabId: string; name: string; wrong: boolean }>();
const { t } = useI18n();

const field = ref<HTMLInputElement | null>(null);
const card = ref<HTMLFormElement | null>(null);
const reveal = ref(false);
// From a try until the view tells its outcome: wrong-password again, or the PDF shows and the card goes.
const checking = ref(false);
// The error shows from a wrong try until the next key typed.
const typed = ref(false);
const showsError = computed(() => props.wrong && !typed.value && !checking.value);
const ids = { title: useId(), text: useId(), field: useId(), error: useId() };

async function submit(): Promise<void> {
  const input = field.value;
  if (!input || checking.value) return;
  const password = input.value;
  input.value = '';
  checking.value = true;
  try {
    await props.api.viewerAction({ tabId: props.tabId, action: { kind: 'password', password } });
  } catch {
    // The error could hold what was sent, so only that it failed is logged; main toasts the failure.
    console.error('[pdf viewer] main refused the password');
    checking.value = false;
  }
}

function shake(): void {
  const element = card.value;
  if (!element || prefersReducedMotion()) return;
  element.classList.remove('d-shake');
  void element.offsetWidth;
  element.classList.add('d-shake');
}

// A wrong try takes focus back to the field, which its error describes, so the error is spoken. The view asks again while it
// checks each try, so every wrong try turns `wrong` on.
watch(() => props.wrong, async (wrong) => {
  if (!wrong) return;
  checking.value = false;
  typed.value = false;
  shake();
  await nextTick();
  field.value?.blur();
  field.value?.focus();
});

onMounted(() => field.value?.focus({ preventScroll: true }));
</script>

<template>
  <div class="absolute inset-0 flex items-center justify-center overflow-auto p-5">
    <form
      ref="card"
      novalidate
      data-testid="pdf-password-card"
      :aria-labelledby="ids.title"
      :aria-describedby="ids.text"
      class="flex w-full max-w-88 flex-col gap-3.5 rounded-14 border border-(--d-border2) bg-(--d-card) p-5 shadow-(--d-shadow) d-fade-in"
      @submit.prevent="submit"
    >
      <div class="flex items-start gap-3">
        <span class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--d-warning-fill)_18%,transparent)] text-(--d-warning-text)">
          <Lock
            aria-hidden="true"
            class="size-4"
          />
        </span>
        <div class="min-w-0">
          <p
            :id="ids.title"
            class="pt-0.5 text-13.5/snug font-semibold wrap-anywhere text-(--d-text)"
          >
            {{ t('editor.pdf.passwordTitle', { name }) }}
          </p>
          <p
            :id="ids.text"
            class="mt-1 text-12 text-(--d-muted)"
          >
            {{ t('editor.pdf.passwordText') }}
          </p>
        </div>
      </div>
      <div class="flex flex-col gap-1.5">
        <label
          :for="ids.field"
          class="text-12 font-medium text-(--d-text)"
        >{{ t('editor.pdf.password') }}</label>
        <div
          :data-invalid="showsError || undefined"
          :class="cn(
            'flex h-8 items-center gap-0.5 rounded-7 border border-(--d-border2) bg-(--d-input) pe-0.75 outline outline-transparent transition-[border-color,box-shadow] duration-150 focus-within:border-(--d-accent-fill) focus-within:shadow-[0_0_0_3px_var(--d-accent-soft)]',
            showsError && 'border-(--d-danger-fill) shadow-[0_0_0_3px_color-mix(in_srgb,var(--d-danger-fill)_16%,transparent)]',
          )"
        >
          <input
            :id="ids.field"
            ref="field"
            data-testid="pdf-password-input"
            :type="reveal ? 'text' : 'password'"
            autocomplete="off"
            spellcheck="false"
            :maxlength="MAX_PDF_PASSWORD_CHARS"
            :aria-invalid="showsError || undefined"
            :aria-describedby="showsError ? ids.error : undefined"
            class="h-full min-w-0 flex-1 border-0 bg-transparent px-2.5 text-12.5 text-(--d-text) focus-visible:outline-hidden"
            @input="typed = true"
          >
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="pdf-password-reveal"
            :aria-pressed="reveal"
            :aria-label="t('editor.pdf.showPassword')"
            :title="t('editor.pdf.showPassword')"
            class="size-6 shrink-0 rounded-md text-(--d-muted) hover:bg-(--d-hover) hover:text-(--d-text) focus-visible:ring-1 focus-visible:ring-(--d-accent-fill) focus-visible:ring-offset-0 [&_svg]:size-3.5"
            @click="reveal = !reveal"
          >
            <EyeOff
              v-if="reveal"
              aria-hidden="true"
            />
            <Eye
              v-else
              aria-hidden="true"
            />
          </Button>
        </div>
        <p
          v-if="showsError"
          :id="ids.error"
          data-testid="pdf-password-error"
          class="flex items-start gap-1.5 text-11.5 text-(--d-danger-text)"
        >
          <CircleAlert
            aria-hidden="true"
            class="mt-0.5 size-3.25 shrink-0"
          />{{ t('editor.pdf.wrongPassword') }}
        </p>
      </div>
      <div class="flex justify-end">
        <Button
          type="submit"
          size="sm"
          data-testid="pdf-password-open"
          class="d-press h-7 rounded-7 px-3.5 text-12"
          :aria-disabled="checking || undefined"
          :aria-busy="checking || undefined"
        >
          {{ t('editor.pdf.open') }}
        </Button>
      </div>
    </form>
  </div>
</template>

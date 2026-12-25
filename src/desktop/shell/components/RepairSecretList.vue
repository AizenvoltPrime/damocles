<script setup lang="ts">
import { computed, type Component } from 'vue';
import { useI18n } from 'vue-i18n';

// A repair's lists of sign-ins and keys, each with its next step on a second line: what read deleted or could not, or what write left in
// the old folder. path: an SSH key's path, in the mono face after its name. The last line counts those past MAX_LISTED, each of which the
// repair's log names. The list, not the section, takes the attributes.
defineOptions({ inheritAttrs: false });
const props = defineProps<{ headingId: string; heading: string; items: ReadonlyArray<{ readonly key: string; readonly icon: Component; readonly name: string; readonly path?: string | undefined; readonly next: string }> }>();
const { t } = useI18n();

// what a person reads of one list
const MAX_LISTED = 60;
const listed = computed(() => props.items.slice(0, MAX_LISTED));
const unlisted = computed(() => props.items.length - listed.value.length);
</script>

<template>
  <section class="flex flex-col gap-1.5">
    <h3
      :id="headingId"
      class="text-12 font-semibold"
    >
      {{ heading }}
    </h3>
    <ul
      v-bind="$attrs"
      :aria-labelledby="headingId"
      class="flex max-h-72 flex-col overflow-y-auto overscroll-contain rounded-8 border border-(--d-border) px-2.5 py-0.5"
    >
      <li
        v-for="item in listed"
        :key="item.key"
        class="grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2.5 py-2 text-12 not-first:border-t not-first:border-(--d-border)"
      >
        <component
          :is="item.icon"
          aria-hidden="true"
          class="mt-0.5 size-3.5 text-(--d-muted)"
        />
        <span class="flex min-w-0 flex-col gap-0.5">
          <span
            data-item-part
            class="font-medium wrap-anywhere"
          >{{ item.path ? `${item.name} ` : item.name }}<span
            v-if="item.path"
            dir="ltr"
            class="font-mono text-11 font-normal"
          >{{ item.path }}</span></span>
          <span
            data-item-part
            class="text-(--d-muted)"
          >{{ item.next }}</span>
        </span>
      </li>
      <li
        v-if="unlisted > 0"
        class="py-2 text-12 text-(--d-muted) not-first:border-t not-first:border-(--d-border)"
      >
        {{ t('remote.marked.more', { count: unlisted }) }}
      </li>
    </ul>
  </section>
</template>

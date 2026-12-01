<script setup lang="ts">
import type { TabsListProps } from "reka-ui"
import type { HTMLAttributes } from "vue"
import { reactiveOmit } from "@vueuse/core"
import { TabsList } from "reka-ui"
import { cn } from "@/lib/utils"
import { definedProps } from "@/lib/definedProps"

// Vue casts an absent Boolean prop to false, which would override reka's own default of looping.
const props = withDefaults(defineProps<TabsListProps & { class?: HTMLAttributes["class"] }>(), { loop: true })

const delegatedProps = reactiveOmit(props, "class")
</script>

<template>
  <TabsList
    v-bind="definedProps(delegatedProps)"
    :class="cn('inline-flex h-9 w-fit items-center justify-center rounded-lg bg-muted p-0.75 text-muted-foreground', props.class)"
  >
    <slot />
  </TabsList>
</template>

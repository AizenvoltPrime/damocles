<script setup lang="ts">
import { computed } from 'vue';
import { Globe } from 'lucide-vue-next';
import type { EndpointPreset } from '@shared/user-models';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { hasProviderLogo } from '@/components/icons/provider-logos';

// The logo comes from the preset, else from the pi provider id; "Other address" and an unknown id show the generic globe.
const props = defineProps<{ preset?: EndpointPreset | undefined; provider: string }>();

const logo = computed(() => {
  if (props.preset === 'other') return undefined;
  const key = props.preset ?? props.provider;
  return hasProviderLogo(key) ? key : undefined;
});
</script>

<template>
  <ProviderLogo
    v-if="logo"
    :provider="logo"
  />
  <Globe
    v-else
    aria-hidden="true"
    data-testid="endpoint-logo-generic"
  />
</template>

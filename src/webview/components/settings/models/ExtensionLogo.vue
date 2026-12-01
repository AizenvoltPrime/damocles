<script setup lang="ts">
import { Puzzle } from 'lucide-vue-next';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import { hasProviderLogo } from '@/components/icons/provider-logos';

// An extension provider whose id names a vendor with a logo shows it; any other shows the puzzle piece.
defineProps<{ provider: string }>();
</script>

<template>
  <ProviderLogo
    v-if="hasProviderLogo(provider)"
    :provider="provider"
  />
  <Puzzle
    v-else
    class="text-(--d-design-text)"
    aria-hidden="true"
    data-testid="extension-logo-generic"
  />
</template>

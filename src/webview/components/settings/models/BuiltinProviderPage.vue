<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { ChevronDown, LoaderCircle } from 'lucide-vue-next';
import type { LocalizedText } from '@shared/localized-text';
import type { SettingsAccountId } from '@shared/settings-sections';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import ProviderLogo from '@/components/icons/ProviderLogo.vue';
import ClaudeAuthPanel from '@/components/ClaudeAuthPanel.vue';
import OpenAIAuthPanel from '@/components/OpenAIAuthPanel.vue';
import CustomProviderAuthPanel from '@/components/CustomProviderAuthPanel.vue';
import SubPageShell from './SubPageShell.vue';
import ProvidersSkeleton from './ProvidersSkeleton.vue';
import RoutedChip from './RoutedChip.vue';
import BuiltinExtraList from './BuiltinExtraList.vue';
import BuiltinChangedList from './BuiltinChangedList.vue';
import BuiltinRoute from './BuiltinRoute.vue';
import BuiltinExtraForm from './BuiltinExtraForm.vue';
import BuiltinOverrideForm from './BuiltinOverrideForm.vue';
import ProviderModelsList from './ProviderModelsList.vue';
import { useBuiltinChange } from './builtin-change';
import { useSettingsMachineHost } from '../settings-view';
import { useSettingsLeaveScope } from '../leave-guard';

const props = defineProps<{
  account: SettingsAccountId;
  name: string;
  /** unknown: core has not published the account's status yet; the status shows nothing. */
  state: 'ok' | 'off' | 'busy' | 'unknown';
  status: string;
  /** Opens with "Sign-in and key" shown: a request named this account, or it has no credential yet. */
  open: boolean;
}>();

const emit = defineEmits<{
  (e: 'back'): void;
  (e: 'openFile'): void;
}>();

const { t } = useI18n();
const shown = ref(props.open);
// An unknown status decides nothing: the first known one sets the open state, unless the user toggled it before.
let decided = props.open || props.state !== 'unknown';
watch(() => props.state, (state) => {
  if (decided || state === 'unknown') return;
  decided = true;
  shown.value = props.open;
});
function toggleAuth(open: boolean): void {
  decided = true;
  shown.value = open;
}
const authLabelId = useId();
const authToggleId = useId();
// A host tab edits the host's own models.json; sign-ins and keys stay on the User tab.
const machineHost = useSettingsMachineHost();
const onHostTab = computed(() => machineHost() !== undefined);
const { userModels } = storeToRefs(useSettingsStore());
// Core lists only the accounts whose models.json entries it writes (extras, changes, a route).
const builtin = computed(() => userModels.value?.builtins.find((entry) => entry.account === props.account));
const change = useBuiltinChange(() => props.account);
const leavePage = useSettingsLeaveScope();

// The add, edit and change forms are pages nested in this one, so no link names them; back returns focus to the control
// that opened them. The page itself stays alive under a form (KeepAlive), keeping its unsaved ticks and typed address.
type View = { kind: 'main' } | { kind: 'extra'; modelId: string | undefined } | { kind: 'override'; modelId: string };
const view = ref<View>({ kind: 'main' });
let opener: string | null = null;
const savedExtra = ref<LocalizedText | undefined>(undefined);

function openView(next: View, from: string): void {
  opener = from;
  savedExtra.value = undefined;
  view.value = next;
}

async function backToMain(): Promise<void> {
  view.value = { kind: 'main' };
  await nextTick();
  if (opener !== null) document.querySelector<HTMLElement>(`[data-opener="${CSS.escape(opener)}"]`)?.focus();
}

const editedExtra = computed(() => {
  const shownView = view.value;
  return shownView.kind === 'extra' && shownView.modelId !== undefined ? builtin.value?.extras.find((extra) => extra.id === shownView.modelId) : undefined;
});

function openOverride(modelId: string | undefined): void {
  const first = builtin.value?.listed[0]?.id;
  const target = modelId ?? first;
  if (target === undefined) return;
  openView({ kind: 'override', modelId: target }, modelId === undefined ? 'builtin-change-listed' : `builtin-override:${modelId}`);
}

function onExtraSaved(saved: LocalizedText | undefined): void {
  opener = 'builtin-add-extra';
  void backToMain().then(() => (savedExtra.value = saved));
}
</script>

<template>
  <KeepAlive include="SubPageShell">
    <BuiltinExtraForm
      v-if="view.kind === 'extra' && builtin"
      :account="account"
      :provider-name="name"
      :change="change"
      :extra="editedExtra"
      :previous-id="view.modelId"
      :flat-fee="builtin.flatFee === true"
      @back="backToMain"
      @saved="onExtraSaved"
    />
    <BuiltinOverrideForm
      v-else-if="view.kind === 'override' && builtin"
      :provider-name="name"
      :change="change"
      :listed="builtin.listed"
      :overrides="builtin.overrides"
      :model-id="view.modelId"
      @back="backToMain"
      @saved="backToMain"
    />
    <SubPageShell
      v-else
      :title="name"
      @back="leavePage(() => emit('back'))"
    >
      <template #badge>
        <!-- pops as a route appears on this page; a page that opens routed shows the chip still -->
        <Transition name="t-badge">
          <RoutedChip
            v-if="builtin?.route"
            :host-port="builtin.route.hostPort"
            :url="builtin.route.baseUrl"
          />
        </Transition>
      </template>
      <template #logo>
        <span class="flex size-9 flex-none items-center justify-center rounded-10 border border-(--d-border) bg-(--d-panel) *:size-5">
          <ProviderLogo :provider="account" />
        </span>
      </template>
      <template
        v-if="!onHostTab"
        #aside
      >
        <span
          class="sm-account-status"
          :data-state="state"
          role="status"
          data-testid="builtin-provider-status"
        >
          <span
            v-if="state !== 'unknown'"
            class="sm-account-dot"
            aria-hidden="true"
          />
          {{ status }}
          <LoaderCircle
            v-if="state === 'busy'"
            class="size-3 d-spinning [--spin-duration:.8s]"
            aria-hidden="true"
          />
        </span>
      </template>
      <Collapsible
        v-if="!onHostTab"
        :open="shown"
        as="section"
        class="mt-3 rounded-10 border border-(--d-border) bg-(--d-panel) px-3.5 py-3"
        :aria-labelledby="authLabelId"
        :data-testid="`builtin-auth-${account}`"
        @update:open="toggleAuth"
      >
        <div class="flex items-center justify-between gap-3">
          <span
            :id="authLabelId"
            class="sm-field-label"
          >{{ t('settingsModal.models.builtin.signInAndKey') }}</span>
          <!-- named by the panel's label and its own word, so it says what it shows or hides -->
          <CollapsibleTrigger
            class="sm-button"
            :aria-labelledby="`${authLabelId} ${authToggleId}`"
            data-testid="builtin-auth-toggle"
          >
            <ChevronDown
              class="size-3 transition-transform duration-200"
              :class="shown && 'rotate-180'"
              aria-hidden="true"
            /><span :id="authToggleId">{{ shown ? t('settingsModal.models.builtin.hide') : t('settingsModal.models.builtin.show') }}</span>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent class="d-collapsible-height">
          <div
            :id="`settings-account-${account}`"
            class="mt-3 border-t border-(--d-border) pt-3"
          >
            <ClaudeAuthPanel v-if="account === 'anthropic'" />
            <OpenAIAuthPanel v-else-if="account === 'openai'" />
            <CustomProviderAuthPanel
              v-else
              :provider="account"
            />
            <slot />
          </div>
        </CollapsibleContent>
      </Collapsible>
      <ProvidersSkeleton
        v-if="userModels === null"
        :provider="name"
      />
      <template v-else-if="builtin">
        <ProviderModelsList
          v-if="builtin.shownModels"
          :provider="builtin.provider"
          :provider-name="name"
        />
        <BuiltinExtraList
          v-if="builtin.supports.extras"
          :account="account"
          :extras="builtin.extras"
          :flat-fee="builtin.flatFee === true"
          :change="change"
          :saved="savedExtra"
          @add="openView({ kind: 'extra', modelId: undefined }, 'builtin-add-extra')"
          @edit="(modelId) => openView({ kind: 'extra', modelId }, `builtin-extra:${modelId}`)"
          @removed="savedExtra = undefined"
        />
        <BuiltinChangedList
          v-if="builtin.supports.overrides"
          :account="account"
          :listed="builtin.listed"
          :overrides="builtin.overrides"
          :change="change"
          @change="openOverride"
        />
        <BuiltinRoute
          v-if="builtin.supports.route"
          :provider-name="name"
          :route="builtin.route"
          :api-addresses="builtin.apiAddresses"
          :credential="builtin.credential"
          :change="change"
          @open-file="emit('openFile')"
        />
      </template>
    </SubPageShell>
  </KeepAlive>
</template>

<script setup lang="ts">
import { computed, useTemplateRef, type Component, type ComponentPublicInstance } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  AppWindow,
  ArrowLeftRight,
  Brain,
  ChartLine,
  ChartPie,
  Ellipsis,
  FileDiff,
  FileText,
  Gauge,
  Globe,
  Link,
  MessageCircleQuestion,
  Plug,
  RotateCcw,
  Sparkles,
  SquareTerminal,
  Wrench,
} from 'lucide-vue-next';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MENU_CONTENT, MENU_HINT, MENU_ITEM } from './menuStyles';
import type { HeaderAction } from './headerActions';
import type { ChatPlace } from '@shared/types/messages';
import { remPx } from '@/composables/useRemPx';

const props = defineProps<{
  /** The header is 720px or wider, so it shows Memory consolidation itself. */
  wide: boolean;
  /** The header is 560px or wider, so it shows the plan, memory, browser, MCP and tools controls and the terminal toggle itself. */
  roomy: boolean;
  mcpConnected: number;
  toolsEnabled: number;
  /** MCP and Tools open only while no turn runs, as their header buttons do. */
  panelsDisabled: boolean;
  hasAside: boolean;
  /** The host lays out a terminal pane, whose header toggle folds in below 560px. */
  terminal: boolean;
  terminalShortcut?: string | undefined;
  /** The chat's changes (D60), folded in below 560px with the other tool controls; null when the host shows no counter. */
  changes: { readonly added: number; readonly removed: number; readonly files: number } | null;
  /** D61's Hand off, folded in as the move it offers when the header is too narrow for its button; null otherwise. */
  handOff?: { readonly place: ChatPlace; readonly canHandOff: boolean } | null;
  /** The Artifacts button's count, folded in when the header is too narrow for the button; null otherwise. */
  artifacts?: string | null;
}>();

const emit = defineEmits<{ action: [action: HeaderAction]; handOff: [to: ChatPlace]; artifacts: [] }>();
const { t } = useI18n();
const triggerRef = useTemplateRef<ComponentPublicInstance>('trigger');
defineExpose({ trigger: computed(() => (triggerRef.value?.$el as HTMLElement | undefined) ?? null) });

// The menu gives focus back to its trigger a tick after it closes, which would land outside the panel and close it, so the
// Artifacts panel opens only once the menu has closed, in place of that focus return.
let artifactsChosen = false;
function onCloseAutoFocus(event: Event): void {
  if (!artifactsChosen) return;
  artifactsChosen = false;
  event.preventDefault();
  emit('artifacts');
}

interface MoreItem {
  action: HeaderAction;
  icon: Component;
  label: string;
  hint?: string;
  disabled?: boolean;
}

const folded = computed<MoreItem[]>(() => [
  ...(props.wide ? [] : [{ action: 'consolidation' as const, icon: Sparkles, label: t('chatHeader.consolidation') }]),
  ...(props.roomy
    ? []
    : [
        { action: 'viewPlan' as const, icon: FileText, label: t('chatHeader.viewPlan') },
        { action: 'bindPlan' as const, icon: Link, label: t('chatHeader.bindPlan') },
        { action: 'memory' as const, icon: Brain, label: t('chatHeader.memory'), hint: '/memories' },
        { action: 'browser' as const, icon: Globe, label: t('chatHeader.openBrowser') },
        { action: 'mcp' as const, icon: Plug, label: t('chatHeader.mcpCount', { n: props.mcpConnected }), disabled: props.panelsDisabled },
        { action: 'tools' as const, icon: Wrench, label: t('chatHeader.toolsCount', { n: props.toolsEnabled }), disabled: props.panelsDisabled },
        ...(props.terminal ? [{ action: 'terminal' as const, icon: SquareTerminal, label: t('chatHeader.toggleTerminal'), ...(props.terminalShortcut ? { hint: props.terminalShortcut } : {}) }] : []),
        ...(props.changes ? [{ action: 'reviewChanges' as const, icon: FileDiff, label: t('chatHeader.reviewChangesItem'), hint: `+${props.changes.added} −${props.changes.removed}` }] : []),
      ]),
]);

const always = computed<MoreItem[]>(() => [
  { action: 'rewind', icon: RotateCcw, label: t('chatHeader.rewind'), hint: 'Esc Esc' },
  props.hasAside
    ? { action: 'viewAside', icon: MessageCircleQuestion, label: t('chatHeader.viewAside') }
    : { action: 'sideQuestion', icon: MessageCircleQuestion, label: t('chatHeader.sideQuestion') },
  { action: 'context', icon: ChartPie, label: t('chatHeader.contextUsage'), hint: '/context' },
  { action: 'usage', icon: Gauge, label: t('chatHeader.subscriptionUsage'), hint: '/usage' },
  { action: 'stats', icon: ChartLine, label: t('chatHeader.usageStatistics'), hint: '/stats' },
]);
</script>

<template>
  <DropdownMenu>
    <DropdownMenuTrigger
      ref="trigger"
      class="d-tool-btn w-7.5 px-0"
      :title="t('chatHeader.more')"
      :aria-label="t('chatHeader.more')"
      data-testid="chat-header-more"
      data-part="action"
    >
      <Ellipsis
        class="size-4"
        aria-hidden="true"
      />
    </DropdownMenuTrigger>
    <DropdownMenuContent
      align="end"
      :side-offset="remPx(0.375)"
      :class="['w-59', MENU_CONTENT]"
      data-testid="chat-header-more-menu"
      @close-auto-focus="onCloseAutoFocus"
    >
      <template v-if="folded.length > 0">
        <DropdownMenuItem
          v-for="item in folded"
          :key="item.action"
          :class="MENU_ITEM"
          :disabled="item.disabled === true"
          :data-action="item.action"
          @select="emit('action', item.action)"
        >
          <component
            :is="item.icon"
            aria-hidden="true"
          />
          <span class="truncate">{{ item.label }}</span>
          <span
            v-if="item.hint"
            :class="MENU_HINT"
          >{{ item.hint }}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          v-if="artifacts"
          :class="MENU_ITEM"
          aria-haspopup="dialog"
          :aria-label="t('artifacts.gallery.button', { count: artifacts })"
          data-action="artifacts"
          @select="artifactsChosen = true"
        >
          <AppWindow aria-hidden="true" />
          <span class="truncate">{{ t('artifacts.gallery.heading') }}</span>
          <span :class="MENU_HINT">{{ artifacts }}</span>
        </DropdownMenuItem>
        <!-- A disabled item takes no pointer events, so its reason is text in the item, not a tooltip. Only its label and icon
             dim, so the reason keeps its token's contrast (palette-contrast.test.ts). -->
        <DropdownMenuItem
          v-if="handOff"
          :class="[MENU_ITEM, !handOff.canHandOff && 'items-start data-disabled:opacity-100 [&>svg]:mt-0.5 [&>svg]:opacity-50']"
          :disabled="!handOff.canHandOff"
          data-action="handOff"
          @select="emit('handOff', handOff.place === 'worktree' ? 'project' : 'worktree')"
        >
          <ArrowLeftRight aria-hidden="true" />
          <span class="flex min-w-0 flex-col">
            <span
              class="truncate"
              :class="!handOff.canHandOff && 'opacity-50'"
            >{{ handOff.place === 'worktree' ? t('worktree.moveToProject') : t('worktree.moveToWorktree') }}</span>
            <span
              v-if="!handOff.canHandOff"
              class="text-11 text-pretty text-(--d-muted)"
              data-testid="hand-off-disabled-reason"
            >{{ t('worktree.handOffDisabled') }}</span>
          </span>
        </DropdownMenuItem>
        <DropdownMenuSeparator class="mx-1 my-1.25 bg-(--d-border)" />
      </template>
      <DropdownMenuItem
        v-for="item in always"
        :key="item.action"
        :class="MENU_ITEM"
        :data-action="item.action"
        @select="emit('action', item.action)"
      >
        <component
          :is="item.icon"
          aria-hidden="true"
        />
        <span class="truncate">{{ item.label }}</span>
        <span
          v-if="item.hint"
          :class="MENU_HINT"
        >{{ item.hint }}</span>
      </DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

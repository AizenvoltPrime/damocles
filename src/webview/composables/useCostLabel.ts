import { computed } from 'vue';
import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { totalUnpriced } from '@shared/usage-accounting';
import { formatCost } from './useTeamFormatting';
import { listedModelOf } from './useModelIdentity';

/** The estimate tooltip of each provider billed by account whose charge is an estimate (`estimatedCharge`); any other reads `team.costEstimateTokensTooltip`. */
const TOKEN_BILLED_TOOLTIPS: ReadonlyMap<string, string> = new Map([['github-copilot', 'team.costEstimateGitHubTokensTooltip']]);

/**
 * Team costs come from pi's API rate table whatever the session authenticates with, so on a flat
 * subscription the figure is an equivalent rather than a charge, and on a provider that prices its tokens at its own
 * rates (`estimatedCharge`) an estimate of the charge. Unknown billing renders as a charge,
 * because understating a real cost is the worse error.
 */
export function useCostLabel() {
  const { t, locale } = useI18n();
  const { accountInfo, availableModels } = storeToRefs(useSettingsStore());

  /** The pi provider of a model id or label: a listed model's `piProvider`, else the prefix of a `<provider>/<id>` value. */
  const providerOf = (model: string | null | undefined): string | undefined => {
    if (!model) return undefined;
    const listed = listedModelOf(model, availableModels.value);
    if (listed) return listed.piProvider;
    const slash = model.indexOf('/');
    return slash > 0 ? model.slice(0, slash) : undefined;
  };

  const panelDollarBilled = computed(() => accountInfo.value?.dollarBilled ?? true);
  const panelEstimatedCharge = computed(() => accountInfo.value?.estimatedCharge === true);
  // A team role can run a model the panel does not, so an agent's own flags win where they are supplied.
  const billing = (agentDollarBilled?: boolean, agentEstimatedCharge?: boolean): { billed: boolean; estimated: boolean } =>
    agentDollarBilled === undefined
      ? { billed: panelDollarBilled.value, estimated: panelEstimatedCharge.value }
      : { billed: agentDollarBilled, estimated: agentEstimatedCharge === true };

  const costLabel = (cost: number, agentDollarBilled?: boolean, agentEstimatedCharge?: boolean): string => {
    const amount = formatCost(cost, locale.value);
    const { billed, estimated } = billing(agentDollarBilled, agentEstimatedCharge);
    return billed && !estimated ? amount : t('team.costEstimate', { cost: amount });
  };
  /** `provider` is the pi provider whose account billed the charge; the panel's own model's when the panel's flags answer. */
  const costTitle = (agentDollarBilled?: boolean, agentEstimatedCharge?: boolean, provider?: string): string | undefined => {
    const { billed, estimated } = billing(agentDollarBilled, agentEstimatedCharge);
    if (!billed) return t('team.costEstimateTooltip');
    if (!estimated) return undefined;
    const charged = agentDollarBilled === undefined ? providerOf(accountInfo.value?.model) : provider;
    return t((charged !== undefined ? TOKEN_BILLED_TOOLTIPS.get(charged) : undefined) ?? 'team.costEstimateTokensTooltip');
  };

  /** A summed cost with its token count: tokens billed at no recorded price read as unpriced, never as $0. */
  const spendLabel = (cost: number, tokens: number, agentDollarBilled?: boolean, agentEstimatedCharge?: boolean): string =>
    totalUnpriced(cost, tokens) ? t('common.unpriced') : costLabel(cost, agentDollarBilled, agentEstimatedCharge);
  const spendTitle = (cost: number, tokens: number, agentDollarBilled?: boolean, agentEstimatedCharge?: boolean): string | undefined =>
    totalUnpriced(cost, tokens) ? t('common.unpricedTooltip') : costTitle(agentDollarBilled, agentEstimatedCharge);

  /**
   * The billing flag for a sum over agents. One billed agent makes part of the total a real charge, so
   * the whole figure reads as one. Agents that spent nothing say nothing about the total, and a total
   * built from none of them returns undefined so the panel value answers instead.
   */
  const teamDollarBilled = (agents: ReadonlyArray<{ costUsd: number; dollarBilled: boolean }>): boolean | undefined => {
    const spenders = agents.filter(a => a.costUsd > 0);
    return spenders.length === 0 ? undefined : spenders.some(a => a.dollarBilled);
  };
  /** Beside `teamDollarBilled`: one charge an agent's provider prices at its own rates makes the total an estimate. */
  const teamEstimatedCharge = (agents: ReadonlyArray<{ costUsd: number; dollarBilled: boolean; estimatedCharge?: boolean }>): boolean | undefined => {
    const spenders = agents.filter(a => a.costUsd > 0);
    return spenders.length === 0 ? undefined : spenders.some(a => a.dollarBilled && a.estimatedCharge === true);
  };
  /** Beside `teamEstimatedCharge`: the one provider of every estimated charge in the total, undefined when they mix or none is known. */
  const teamEstimatedProvider = (agents: ReadonlyArray<{ costUsd: number; dollarBilled: boolean; estimatedCharge?: boolean; model?: string }>): string | undefined => {
    const providers = new Set(agents.filter(a => a.costUsd > 0 && a.dollarBilled && a.estimatedCharge === true).map(a => providerOf(a.model)));
    return providers.size === 1 ? [...providers][0] : undefined;
  };

  return { costLabel, costTitle, spendLabel, spendTitle, teamDollarBilled, teamEstimatedCharge, teamEstimatedProvider, providerOf, panelDollarBilled, panelEstimatedCharge };
}

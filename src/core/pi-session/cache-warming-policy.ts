import type { CacheWarmingDecisionEventResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { providerBillingByAccount } from './provider-defs';

/**
 * docs/compaction.md "Prompt cache warming". Undefined leaves pi's own action; `ctx.model` is the model pi warms, the session's
 * selected one (`sdk.js:213-224`).
 */
export async function cacheWarmingDecision(
  ctx: Pick<ExtensionContext, 'model'>,
  accountBilledByTokens: ((provider: string) => Promise<boolean>) | undefined,
): Promise<CacheWarmingDecisionEventResult | undefined> {
  const provider = ctx.model?.provider;
  if (provider === undefined || !providerBillingByAccount(provider)) return undefined;
  return accountBilledByTokens !== undefined && (await accountBilledByTokens(provider)) ? undefined : { action: 'stop' };
}

/** A nested session's warming handler, stopped by the spawning chat's budget stop as the chat's own is; pi awaits it (`runner.js:857-876`). */
export function registerCacheWarmingByBilling(pi: ExtensionAPI, accountBilledByTokens: (provider: string) => Promise<boolean>, budgetStopRequested: () => boolean): void {
  pi.on('cache_warming_decision', (_event, ctx) => (budgetStopRequested() ? { action: 'stop' } : cacheWarmingDecision(ctx, accountBilledByTokens)));
}

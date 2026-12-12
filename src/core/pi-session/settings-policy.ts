import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { installedPlatform } from '../platform-host';
import { classifySubscriptionSource } from './subscription';

type PolicySettings = Pick<SettingsManager, 'getSteeringMode' | 'getFollowUpMode' | 'getGlobalSettings' | 'getProjectSettings'>;
type ScopeSettings = ReturnType<SettingsManager['getGlobalSettings']>;

const withoutSubscriptionPlugin = (settings: ScopeSettings): ScopeSettings =>
  settings.packages
    ? { ...settings, packages: settings.packages.filter((pkg) => classifySubscriptionSource(typeof pkg === 'string' ? pkg : pkg.source) === 'unrelated') }
    : settings;

/**
 * The pi settings Damocles fixes whatever a settings file says, a trusted project's `.pi/settings.json` included. pi
 * reads each only through these getters, so the values also survive pi re-reading its settings.
 * - Every steer pending at a tool boundary, and every follow-up pending when a run would stop, reaches the model in one
 *   request. pi reads both modes at session build (sdk.js:283-284 in pi-coding-agent 1.10.0) and in `AgentSession.reload()`
 *   (`syncQueueModesFromSettings`, agent-session.js:2338-2341, :3175). See "Every pending steer reaches the model at
 *   the next boundary" in docs/invariants.md.
 * - On a daemon's core pi sees no subscription plugin package, so it neither loads nor clones the host's copy, whose
 *   `anthropic` registration would shape every client's requests; that core bills through its bundled copy
 *   (`allowance-transport.ts`). pi's package manager reads packages only through these two getters.
 */
export function withSettingsPolicy<T extends PolicySettings>(manager: T): T {
  manager.getSteeringMode = () => 'all';
  manager.getFollowUpMode = () => 'all';
  if (installedPlatform()?.remote) {
    const { getGlobalSettings, getProjectSettings } = manager;
    manager.getGlobalSettings = () => withoutSubscriptionPlugin(getGlobalSettings.call(manager));
    manager.getProjectSettings = () => withoutSubscriptionPlugin(getProjectSettings.call(manager));
  }
  return manager;
}

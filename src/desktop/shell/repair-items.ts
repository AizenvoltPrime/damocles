import type { Component } from 'vue';
import { FileKey, Globe, KeyRound, LogIn, Plug } from 'lucide-vue-next';
import { apiKeyConsole, isGitHubSignIn, providerName, signInsFirst, type ExposedSecret } from '@shared/exposed-secrets';

type Translate = (key: string, values?: Record<string, unknown>) => string;

export interface RepairSecretItem {
  readonly key: string;
  readonly icon: Component;
  readonly name: string;
  readonly path?: string | undefined;
  readonly next: string;
}

const ICONS = { sshKey: KeyRound, apiKey: KeyRound, signIn: LogIn, piAuth: LogIn, mcp: Plug, browserProfile: Globe, configTokens: FileKey } as const;

/** The sign-ins and keys among the entries, and the config files, which no repair deletes, so they stand in a list of their own. */
export function secretsAndConfigs(secrets: readonly ExposedSecret[]): { readonly secrets: readonly ExposedSecret[]; readonly configs: readonly ExposedSecret[] } {
  return { secrets: secrets.filter((item) => item.secret !== 'configTokens'), configs: secrets.filter((item) => item.secret === 'configTokens') };
}

/**
 * One item per secret-holding entry with its next step, in signInsFirst's order; the MCP authorizations are one item. next: the steps after read deleted
 * them, or the revocations of what write's old folder still holds; folder: how the path of an SSH key or config file starts;
 * hostName: whose Damocles app the SSH keys' step names; sshKeyNext replaces that step.
 */
export function repairSecretItems(secrets: readonly ExposedSecret[], next: 'next' | 'revokeNext', folder: string, hostName: string, t: Translate, sshKeyNext?: string): RepairSecretItem[] {
  const seenMcp = secrets.findIndex((item) => item.secret === 'mcp');
  return signInsFirst(secrets.filter((item, index) => item.secret !== 'mcp' || index === seenMcp)).map((item) => {
    const provider = item.provider === undefined ? '' : providerName(item.provider);
    const profile = item.secret === 'browserProfile' && item.entry.startsWith('browser-profiles/') ? item.entry.slice('browser-profiles/'.length) : undefined;
    return {
      key: `${item.secret}:${item.entry}:${item.provider ?? ''}`,
      icon: ICONS[item.secret],
      path: item.secret === 'sshKey' || item.secret === 'configTokens' ? `${folder}/${item.entry}` : undefined,
      name: item.secret === 'sshKey' ? t('remote.repair.item.sshKey') : profile !== undefined ? t('remote.repair.item.browserProfileFor', { profile }) : t(`remote.repair.item.${item.secret}`, { provider }),
      next: item.secret === 'sshKey' && sshKeyNext !== undefined ? sshKeyNext : t(`remote.repair.${next}.${stepOf(item, next)}`, { provider, name: hostName, console: apiKeyConsole(item.provider) ?? '' }),
    };
  });
}

function stepOf({ secret, provider }: ExposedSecret, next: 'next' | 'revokeNext'): string {
  if (secret === 'apiKey' && apiKeyConsole(provider) !== undefined) return 'apiKeyConsole';
  return secret === 'signIn' && next === 'revokeNext' && isGitHubSignIn(provider) ? 'signInGitHub' : secret;
}

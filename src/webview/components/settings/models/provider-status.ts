import { storeToRefs } from 'pinia';
import { useI18n } from 'vue-i18n';
import { useLocalizedText } from '@/composables/useLocalizedText';
import { useSettingsStore, type KeyProviderStatus } from '@/stores/useSettingsStore';

export interface CredentialStatusView {
  state: 'ok' | 'off' | 'busy';
  text: string;
}

/** Whether a provider is set up: pi runs it on a key from the environment or its own config too. */
export function credentialSetUp(status: KeyProviderStatus): boolean {
  return status.configured || status.signedIn || status.external !== null;
}

/**
 * A key or sign-in provider's row status from core's `providerAuthStatusChanged`: an account provider's or one of pi's other
 * providers'. Undefined for a provider core has not reported yet.
 */
export function useCredentialStatus(): (provider: string) => CredentialStatusView | undefined {
  const { t } = useI18n();
  const { rt } = useLocalizedText();
  const { keyProviderStatus, providerSignInState } = storeToRefs(useSettingsStore());

  // core's own line when it sent one ("Uses GROQ_API_KEY from this computer")
  function externalStatus(status: KeyProviderStatus): string {
    if (status.externalText !== undefined) return rt(status.externalText);
    switch (status.external) {
      case 'environment': return t('settingsModal.account.keyFromEnvironment');
      case 'piConfig': return t('settingsModal.account.keyFromPiConfig');
      case 'ambient': return t('settingsModal.account.keyFromComputer');
      case null: return t('settingsModal.account.notSetUp');
    }
  }

  // Names the credential core says is active; without `active` it lists what exists and never picks between a sign-in and a key.
  function statusText(status: KeyProviderStatus): string {
    switch (status.active) {
      case 'signIn': return t('settingsModal.account.signedIn');
      case 'apiKey': return t('settingsModal.account.keySaved');
      case 'external': return externalStatus(status);
      case 'none': return t('settingsModal.account.notSetUp');
    }
    if (status.signedIn && status.configured) return t('settingsModal.account.signedInAndKeySaved');
    if (status.signedIn) return t('settingsModal.account.signedIn');
    if (status.configured) return t('settingsModal.account.keySaved');
    return externalStatus(status);
  }

  return (provider) => {
    const status = keyProviderStatus.value[provider];
    if (status === undefined) return undefined;
    if ((providerSignInState.value[provider]?.phase ?? 'idle') !== 'idle') return { state: 'busy', text: t('settingsModal.account.signingIn') };
    return { state: credentialSetUp(status) ? 'ok' : 'off', text: statusText(status) };
  };
}

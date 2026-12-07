import type { ModelInfo } from '@shared/types/settings';
import { listedModelLabel, MODEL_VENDOR_NAMES, modelLabel, modelVendor } from '@shared/model-vendor';
import { useSettingsStore } from '@/stores/useSettingsStore';
import { hasProviderLogo, modelFamilyLogo } from '@/components/icons/provider-logos';

/**
 * The logo a model shows: a catalog model its vendor's; a model the user added its family's when its pi id names one, else its
 * endpoint's (the preset, then the pi provider id); undefined where none exists. "Other address" endpoints have none.
 */
export function modelLogo(info: ModelInfo): string | undefined {
  const origin = info.origin;
  if (origin === undefined) {
    const vendor = modelVendor(info);
    return hasProviderLogo(vendor) ? vendor : undefined;
  }
  const family = modelFamilyLogo(info.value.slice(info.value.indexOf('/') + 1));
  if (family !== undefined) return family;
  return endpointLogo(origin);
}

/** The logo of the endpoint a user model's origin names, for a group heading. */
export function endpointLogo(origin: NonNullable<ModelInfo['origin']>): string | undefined {
  if (origin.preset === 'other') return undefined;
  const key = origin.preset ?? origin.provider;
  return hasProviderLogo(key) ? key : undefined;
}

export interface ModelGroupHeading {
  key: string;
  name: string;
  /** The ProviderLogo key of the heading; undefined shows the generic icon, or the puzzle for a pi package's provider. */
  logo: string | undefined;
  extension?: true;
}

/**
 * The group a model lists under: a catalog model its vendor's, a model the user added its own provider's, as core's origin
 * names it. The key is the provider's id whatever the origin's kind, so a built-in provider's extras (a host's Add to <host>
 * models among them) share its catalog models' one heading.
 */
export function modelGroupOf(model: ModelInfo): ModelGroupHeading {
  const origin = model.origin;
  if (origin === undefined) {
    const vendor = modelVendor(model);
    return { key: `provider:${vendor}`, name: MODEL_VENDOR_NAMES[vendor], logo: vendor };
  }
  return { key: `provider:${origin.provider}`, name: origin.providerName, logo: endpointLogo(origin), ...(origin.kind === 'extension' ? { extension: true as const } : {}) };
}

export interface ModelIdentity {
  name: string;
  /** The provider whose logo ProviderLogo shows, or undefined for a model this panel does not list or a vendor without one. */
  logoProvider: string | undefined;
}

/**
 * Resolves a model id or label to its listed name and vendor logo; an unlisted model, and a label several listed models
 * share, keeps its text and has no logo.
 */
export function useModelIdentity(): (model: string | null | undefined) => ModelIdentity | null {
  const settings = useSettingsStore();
  return (model) => {
    if (!model) return null;
    const listed = settings.availableModels;
    const info = listedModelOf(model, listed);
    if (!info) return { name: model, logoProvider: undefined };
    return { name: info.origin === undefined ? info.displayName : listedModelLabel(info, listed), logoProvider: modelLogo(info) };
  };
}

/** The listed model a model id or label names; undefined for an unlisted one and a label several listed models share. */
export function listedModelOf(model: string, listed: readonly ModelInfo[]): ModelInfo | undefined {
  const byLabel = listed.filter((candidate) => modelLabel(candidate) === model || listedModelLabel(candidate, listed) === model);
  return listed.find((candidate) => candidate.value === model) ?? (byLabel.length === 1 ? byLabel[0] : undefined);
}
